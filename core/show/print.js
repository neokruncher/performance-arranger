import { AdapterError } from '../adapter/adapter.js';

export const SHOW_PRINT_TRACK = 'ARR-Print';

// E5 (the maintainer's call at the rig, 2026-09-15): keep the last N prints
// automatically. Seventeen clips had accumulated after a session of testing
// and nothing ever deleted one — `resetSong` clears only the Song's capture
// and re-record slots, and Panic only silences this lane. He was offered an
// editor control and leaving it manual, and was told this silently destroys
// takes; he chose it anyway, because the print is an archive of a run, not a
// take the Song depends on.
//
// N is a WINDOW, not a high-water mark: a print always lands inside slots
// 0..N-1, and the oldest is deleted to make room. That answers the entry's
// second question — whether deleting a print must also shrink the scene count
// `ensureSceneCount` grew — with neither of the two answers offered: no scene
// has to be reclaimed, because the lane never takes one past N.
//
// Eight is one screen of scenes. Argue with it here.
export const PRINT_HISTORY = 8;

// A print's age, from the ISO timestamp its own name carries
// (`<song> take <n> <ISO>`). A clip whose naming lost its race — which is what
// `settleName` below exists to prevent — has Live's default name and no
// timestamp, and is treated as the oldest: it is the one nobody can identify,
// so it is the one to lose.
function printRecordedAt(name) {
  const stamp = /\d{4}-\d{2}-\d{2}T[\d:.]+Z$/u.exec(String(name ?? ''))?.[0];
  const parsed = stamp ? Date.parse(stamp) : Number.NaN;
  return Number.isFinite(parsed) ? parsed : -Infinity;
}

function delay(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

export class ShowPrintController {
  constructor({
    adapter,
    clock = () => new Date(),
    track = SHOW_PRINT_TRACK,
    prepared = false,
  } = {}) {
    this.adapter = adapter;
    this.clock = clock;
    this.track = track;
    this.takes = new Map();
    this.nextSlot = 0;
    this.ready = prepared;
  }

  // Live's fixed-length record flips a finished clip into looping PLAYBACK
  // the moment its length elapses (the maintainer's F8R smoke: the whole song — lead-in
  // silence, ring-out and all — replayed over the master bus at the end).
  // A print is an archive, never a voice: the track stays muted, which also
  // keeps Resampling from ever feeding itself. Enforced on every show start
  // so a Set prepared by an older build is healed without re-authoring.
  async enforceInaudible() {
    const configured = await this.adapter.configureTrack(this.track, { muted: true });
    const muted = configured?.muted ?? (await this.adapter.inspectTrack(this.track)).muted;
    if (muted !== true) {
      throw new AdapterError('show_print.mute', 'ARR-Print track did not mute', {
        track: this.track,
        readback: muted,
      });
    }
    return { ...configured, muted: true };
  }

  async provision() {
    if (this.ready) {
      const prepared = await this.adapter.inspectTrack(this.track);
      if (prepared.inputRouting !== 'Resampling') {
        throw new AdapterError('show_print.routing', 'ARR-Print track is not routed from Resampling');
      }
      return { ...prepared, ...await this.enforceInaudible() };
    }
    const existing = (await this.adapter.findTracks()).some((track) => track.name === this.track);
    if (!existing) {
      if (typeof this.adapter.createResamplingTrack !== 'function') {
        throw new AdapterError('show_print.unsupported', 'adapter cannot provision a Resampling track');
      }
      await this.adapter.createResamplingTrack(this.track);
    }
    const track = await this.adapter.inspectTrack(this.track);
    if (track.inputRouting !== 'Resampling') {
      throw new AdapterError('show_print.routing', 'ARR-Print track is not routed from Resampling');
    }
    this.ready = true;
    return { ...track, ...await this.enforceInaudible() };
  }

  // C11 F4: never fire an occupied slot — Live PLAYS an existing clip
  // instead of recording, which replayed an old take under a later run.
  //
  // E5: the search is bounded by `PRINT_HISTORY`. Inside the window the first
  // free slot wins, exactly as before; with the window full the oldest print
  // is deleted and its slot reused, so the lane self-limits with no performer
  // action and the Set's scene count stops growing. A slot that is recording,
  // triggered or playing is never the victim — the last of those is what a
  // listen-back at Complete leaves behind.
  async nextFreeSlot() {
    const occupied = [];
    for (let slot = 0; slot < PRINT_HISTORY; slot += 1) {
      if (typeof this.adapter.ensureSceneCount === 'function') {
        await this.adapter.ensureSceneCount(slot + 1);
      }
      const state = await this.adapter.getSlot(this.track, slot);
      if (!state.hasClip && !state.isRecording && !state.isTriggered) return slot;
      if (state.hasClip && !state.isRecording && !state.isTriggered && !state.isPlaying) {
        occupied.push({ slot, recordedAt: printRecordedAt(state.name) });
      }
    }
    if (!occupied.length) {
      throw new AdapterError('show_print.slots_full', 'ARR-Print has no free slot for a new take', {
        track: this.track,
        window: PRINT_HISTORY,
      });
    }
    // Oldest by its own timestamp, and by slot where two share one.
    occupied.sort((a, b) => a.recordedAt - b.recordedAt || a.slot - b.slot);
    const [oldest] = occupied;
    await this.adapter.deleteClip(this.track, oldest.slot);
    return oldest.slot;
  }

  async reserve(compiled) {
    if (!this.ready) await this.provision();
    const take = (this.takes.get(compiled.song.id) ?? 0) + 1;
    this.takes.set(compiled.song.id, take);
    const slot = await this.nextFreeSlot();
    this.nextSlot = slot + 1;
    const barBeats = compiled.song.timeSig.num * 4 / compiled.song.timeSig.den;
    const lengthBeats = compiled.song.totalBars * barBeats;
    const timestamp = this.clock().toISOString();
    const name = `${compiled.song.name} take ${take} ${timestamp}`;

    await this.adapter.arm(this.track, true);
    const readback = await this.adapter.fireSlot(this.track, slot, {
      recordLengthBeats: lengthBeats,
      quantization: 'bar',
    });
    if (typeof this.adapter.setClipName !== 'function') {
      throw new AdapterError('show_print.naming', 'adapter cannot name a ARR-Print clip');
    }
    let named = name;
    let pendingName = false;
    try {
      named = await this.adapter.setClipName(this.track, slot, name);
    } catch (error) {
      if (error?.code !== 'clip.missing') throw error;
      pendingName = true;
    }
    return {
      track: this.track,
      slot,
      take,
      name: named,
      lengthBeats,
      readback,
      pendingName,
    };
  }

  // E4 (maintainer at the rig, 2026-09-15: "after stop i want it to stop"): the end
  // of the show IS the place to stop this track. The F9R note on `finalize`
  // below is about a SONG-TRANSITION boundary, where an incoming Song is
  // waiting behind the same serial pipe and a lost read-back race costs the
  // transition a timeout. At Complete there is no incoming Song to be late
  // for, so the stop is free of that risk; a mid-set song change still leaves
  // the track alone.
  async stop() {
    return this.adapter.stopTrackNow(this.track);
  }

  // E4: the print is an archive, and the performer wants to study it. `listen`
  // unmutes the track and relaunches the take's clip from the top (the
  // transport is still running at Complete — `transition.finish` does not stop
  // it — so a bar-quantized fire lands on the next bar). `silence` puts it
  // back, and `enforceInaudible` on every show start remains the backstop for
  // a listen that was never stopped.
  async listen(reservation) {
    if (!reservation) {
      throw new AdapterError('show_print.no_take', 'There is no recorded take to play back');
    }
    await this.adapter.configureTrack(this.track, { muted: false });
    const readback = await this.adapter.fireSlot(reservation.track, reservation.slot, {
      quantization: 'bar',
    });
    return { ...reservation, readback };
  }

  // E5 (maintainer at the rig, 2026-09-15): roughly half of seventeen prints were
  // named `ARR-Print 7` rather than `<song> take <n> <timestamp>`, from two
  // independent failures. `reserve` fires the slot and names it immediately,
  // but the fire is bar-quantized, so the clip usually does not exist yet and
  // the name is deferred (`clip.missing` -> `pendingName`) — and the deferred
  // name was applied only by `finalize`, reached only from `finishShow` and a
  // song advance. A run ended any other way — Stop, Panic, Restart Song,
  // Restart Set, closing the Set — left Live's default name on it.
  //
  // Naming the slot BEFORE firing it is not available: `setClipName` on an
  // empty slot is exactly the `clip.missing` this works around. So the pending
  // name is retried on every terminal path instead, on a short leash: a
  // Panic must not wait ten seconds for a clip that may never appear.
  async settleName(reservation, { timeoutMs = 2_000 } = {}) {
    if (!reservation?.pendingName) return reservation;
    try {
      return await this.finalize(reservation, { timeoutMs });
    } catch {
      return reservation;
    }
  }

  async silence(reservation) {
    if (reservation) await this.adapter.stopTrackNow(reservation.track);
    return this.enforceInaudible();
  }

  // NOTE (F9R gate, real Live, 2026-09-01): finalize deliberately does NOT
  // stop this track. Live's fixed-length record relaunches the finished clip
  // into playback on its own, so a stop issued here loses the race — the
  // ten-song gate saw playing_slot_index return to 0 and the stop read-back
  // time out, at a song-transition boundary. The take is muted, so it is
  // inaudible either way; the leftover looping clip is CPU hygiene only, and
  // is not worth a timeout on the transition path. E4 stops it at the END of
  // the show (`stop` above), which is not that boundary.
  async finalize(reservation, { timeoutMs = 10_000 } = {}) {
    if (!reservation?.pendingName) return reservation;
    const deadline = Date.now() + timeoutMs;
    let slot;
    while (Date.now() < deadline) {
      slot = await this.adapter.getSlot(reservation.track, reservation.slot);
      if (slot.hasClip) {
        const name = await this.adapter.setClipName(
          reservation.track,
          reservation.slot,
          reservation.name,
        );
        return { ...reservation, name, pendingName: false };
      }
      await delay(25);
    }
    throw new AdapterError('show_print.clip_timeout', 'ARR-Print clip did not appear before timeout', {
      track: reservation.track,
      slot: reservation.slot,
      lastReadback: slot,
    });
  }
}
