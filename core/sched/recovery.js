import { AdapterError } from '../adapter/adapter.js';
import { nextBarBeat } from '../adapter/meter-grid.js';
import { PRINT_HISTORY } from '../show/print.js';
import { EPSILON_BEATS } from './constants.js';

export class RecoveryController {
  constructor({ adapter, scheduler, bindings, compiled, hud }) {
    this.adapter = adapter;
    this.scheduler = scheduler;
    this.bindings = bindings;
    this.compiled = compiled;
    this.hud = hud;
    this.pendingRerecord = null;
  }

  allTracks() {
    const tracks = new Set();
    for (const assignments of Object.values(this.bindings.loops)) {
      for (const assignment of Object.values(assignments)) tracks.add(assignment.track);
    }
    for (const scratch of Object.values(this.bindings.scratch)) {
      const candidates = Array.isArray(scratch) ? scratch : [scratch];
      for (const candidate of candidates) if (candidate) tracks.add(candidate.track);
    }
    for (const asset of Object.values(this.bindings.assets ?? {})) tracks.add(asset.track);
    for (const lane of [
      ...(this.bindings.rig?.loopLanes ?? []),
      ...(this.bindings.rig?.assetLanes ?? []),
    ]) tracks.add(lane.track);
    // PFR housekeeping (2026-09-09): the Show-Print lane records the whole
    // song, and Panic left it launched - its playing slot survived Panic and
    // a rollback on the harness Set (start-idle probe, three boots). Panic
    // silences every lane the show touches, the print included.
    if (this.bindings.rig?.showPrint?.track) tracks.add(this.bindings.rig.showPrint.track);
    return [...tracks];
  }

  // Series CY3: what Panic's Set-wide stop reads back — per track the slots
  // the plan owns, never a flat 32. A Loop lane's capture, variant, re-record
  // and stop rows for the current Song; an Asset lane's content window and
  // stop slot; the print lane's take window. Tracks in allTracks() order.
  panicStopRequests() {
    const slots = new Map(this.allTracks().map((track) => [track, new Set()]));
    const add = (track, ...rows) => {
      const set = slots.get(track);
      if (!set) return;
      for (const row of rows.flat()) if (Number.isInteger(row) && row >= 0) set.add(row);
    };
    for (const assignments of Object.values(this.bindings.loops)) {
      for (const assignment of Object.values(assignments)) {
        add(assignment.track, assignment.slot, assignment.stopSlot);
        for (const variant of Object.values(assignment.variants ?? {})) add(assignment.track, variant.slot);
      }
    }
    for (const scratch of Object.values(this.bindings.scratch)) {
      for (const candidate of (Array.isArray(scratch) ? scratch : [scratch])) {
        if (candidate) add(candidate.track, candidate.slot, candidate.stopSlot);
      }
    }
    for (const asset of Object.values(this.bindings.assets ?? {})) add(asset.track, asset.slot, asset.stopSlot);
    for (const lane of this.bindings.rig?.loopLanes ?? []) {
      const bank = this.bindings.bank?.lanes?.[lane.id];
      add(lane.track, lane.stopSlot, bank?.captureSlots ?? [], bank?.variantSlots ?? [], bank?.rerecordSlots ?? []);
    }
    const assetWindow = Array.from({ length: this.bindings.rig?.assetContentSlots ?? 0 }, (_, row) => row);
    for (const lane of this.bindings.rig?.assetLanes ?? []) add(lane.track, assetWindow, lane.stopSlot);
    const print = this.bindings.rig?.showPrint?.track;
    if (print) add(print, Array.from({ length: PRINT_HISTORY }, (_, row) => row));
    return [...slots].map(([track, rows]) => ({ track, slots: [...rows].sort((left, right) => left - right) }));
  }

  async cancelCurrentRecording() {
    let cancelled = false;
    const pending = this.pendingRerecord;
    if (pending?.phase === 'swapping') return false;
    if (pending) {
      // Claim cancellation before the first adapter await so a transport tick
      // cannot concurrently promote the replacement and rotate the bindings.
      this.pendingRerecord = null;
      await this.adapter.stopTrackNow(pending.newTrack);
      await this.adapter.arm(pending.newTrack, false);
      const scratchSlot = await this.adapter.getSlot(pending.newTrack, pending.slot);
      if (scratchSlot.hasClip) await this.adapter.deleteClip(pending.newTrack, pending.slot);
      const prior = await this.adapter.getSlot(pending.oldTrack, pending.oldSlot);
      if (prior.hasClip && !prior.isPlaying) {
        await this.adapter.fireSlot(pending.oldTrack, pending.oldSlot, { quantization: 'bar' });
      }
      this.hud.emit('recordingCancelled', {
        source: pending.source,
        loop: pending.loop,
        track: pending.newTrack,
        rerecord: true,
      });
      return true;
    }
    for (const [source, assignments] of Object.entries(this.bindings.loops)) {
      for (const assignment of Object.values(assignments)) {
        const slot = await this.adapter.getSlot(assignment.track, assignment.slot);
        const track = await this.adapter.inspectTrack(assignment.track);
        if (!slot.isRecording && !(slot.isTriggered && track.armed)) continue;
        await this.adapter.stopTrackNow(assignment.track);
        await this.adapter.arm(assignment.track, false);
        const stoppedSlot = await this.adapter.getSlot(assignment.track, assignment.slot);
        if (stoppedSlot.hasClip) await this.adapter.deleteClip(assignment.track, assignment.slot);
        this.hud.emit('recordingCancelled', { source, track: assignment.track });
        cancelled = true;
      }
    }
    return cancelled;
  }

  async reRecordLast() {
    if (this.pendingRerecord) {
      throw new AdapterError('rerecord.active', 'a re-record is already in progress');
    }
    const previous = this.scheduler.lastRecord;
    if (!previous) {
      throw new AdapterError(
        'rerecord.missing',
        'no completed or active recording is available to re-record',
      );
    }
    const existing = this.bindings.scratch[previous.source];
    const candidates = (Array.isArray(existing) ? existing : [existing]).filter(Boolean);
    const sameLaneRequired = this.bindings.mode === 'fixed';
    let scratch;
    for (const candidate of candidates) {
      if (sameLaneRequired && candidate.track !== previous.track) continue;
      let busy = false;
      if (!sameLaneRequired) {
        const assignments = Object.values(this.bindings.loops[previous.source] ?? {})
          .filter(({ track }) => track === candidate.track);
        for (const assignment of assignments) {
          const slot = await this.adapter.getSlot(assignment.track, assignment.slot);
          if (slot.isPlaying || slot.isRecording || slot.isTriggered) busy = true;
        }
      }
      const candidateSlot = Number.isInteger(candidate.slot) ? candidate.slot : previous.slot;
      const reserved = await this.adapter.getSlot(candidate.track, candidateSlot);
      if (!busy && !reserved.hasClip && !reserved.isTriggered) {
        scratch = { ...candidate, slot: candidateSlot };
        break;
      }
    }
    if (!scratch) {
      throw new AdapterError(
        'rerecord.lane_unavailable',
        `the reserved same-lane re-record slot is unavailable for ${previous.source}`,
        { source: previous.source, candidates: candidates.map(({ laneId, track }) => ({ laneId, track })) },
      );
    }
    const transport = await this.adapter.getTransport();
    const startBeat = nextBarBeat(transport);
    const lengthBeats = previous.durationBars * this.scheduler.barBeats;
    const replacementSlot = Number.isInteger(scratch.slot) ? scratch.slot : previous.slot;
    const oldAssignment = { ...this.bindings.loops[previous.source][previous.loop] };
    let launchState;
    try {
      await this.adapter.arm(scratch.track, true);
      launchState = await this.adapter.fireSlot(scratch.track, replacementSlot, {
        recordLengthBeats: lengthBeats,
        quantization: 'bar',
      });
    } catch (error) {
      await this.adapter.arm(scratch.track, false).catch(() => undefined);
      const prior = await this.adapter.getSlot(oldAssignment.track, oldAssignment.slot)
        .catch(() => ({ hasClip: false }));
      if (prior.hasClip && !prior.isPlaying) {
        await this.adapter.fireSlot(oldAssignment.track, oldAssignment.slot, { quantization: 'bar' })
          .catch(() => undefined);
      }
      throw error;
    }
    this.pendingRerecord = {
      source: previous.source,
      loop: previous.loop,
      slot: replacementSlot,
      oldSlot: previous.slot,
      oldTrack: oldAssignment.track,
      newTrack: scratch.track,
      oldAssignment,
      newAssignment: { ...oldAssignment, ...scratch, slot: replacementSlot },
      completionBeat: startBeat + lengthBeats,
      phase: 'recording',
      launchState,
    };
    this.hud.emit('rerecordQueued', { source: previous.source, loop: previous.loop, startBeat });
    return { ...this.pendingRerecord };
  }

  async update(transport) {
    const pending = this.pendingRerecord;
    if (!pending || transport.beats + EPSILON_BEATS < pending.completionBeat) return false;
    const replacement = await this.adapter.getSlot(pending.newTrack, pending.slot);
    if (this.pendingRerecord !== pending) return false;
    if (!replacement.isPlaying) {
      if (replacement.isRecording || replacement.isTriggered) return false;
      this.pendingRerecord = null;
      if (replacement.hasClip) await this.adapter.deleteClip(pending.newTrack, pending.slot);
      await this.adapter.arm(pending.newTrack, false);
      const prior = await this.adapter.getSlot(pending.oldTrack, pending.oldSlot);
      if (prior.hasClip && !prior.isPlaying) {
        await this.adapter.fireSlot(pending.oldTrack, pending.oldSlot, { quantization: 'bar' });
      }
      this.hud.emit('rerecordFailed', { source: pending.source, loop: pending.loop }, transport.beats);
      return false;
    }
    // From this synchronous claim onward the validated replacement wins. A
    // cancel arriving after completion reports false instead of racing the
    // destructive half of the swap.
    pending.phase = 'swapping';
    if (pending.oldTrack !== pending.newTrack) await this.adapter.stopTrackNow(pending.oldTrack);
    const retired = await this.adapter.getSlot(pending.oldTrack, pending.oldSlot);
    if (retired.hasClip) await this.adapter.deleteClip(pending.oldTrack, pending.oldSlot);
    await this.adapter.arm(pending.newTrack, false);
    this.bindings.loops[pending.source][pending.loop] = { ...pending.newAssignment };
    if (Array.isArray(this.bindings.scratch[pending.source])) {
      const index = this.bindings.scratch[pending.source].findIndex((candidate) => (
        candidate.track === pending.newTrack && candidate.slot === pending.slot
      ));
      this.bindings.scratch[pending.source][index] = { ...pending.oldAssignment };
    } else {
      this.bindings.scratch[pending.source] = { ...pending.oldAssignment };
    }
    this.hud.emit('rerecordSwapped', { source: pending.source, loop: pending.loop }, transport.beats);
    this.pendingRerecord = null;
    // Series TV, decision 6: the new take's variants are built again.
    this.onRerecordSwapped?.(pending.source, pending.loop);
    return true;
  }

  // T5 (2026-09-10): on 2026-09-09 an Asset played on after Panic, which
  // stopped and disarmed its lanes one bridge round trip at a time — five
  // seconds under a stalled bridge. The scheduler is cancelled before the
  // first write, then one immediate stop and one bulk disarm where the
  // adapter has them. Series CY3 (2026-09-22): the stop is ONE Set-wide
  // unquantized stop_all_clips, read back on the plan's slots only
  // (panicStopRequests); on the maintainer's rig the per-track stopTracksNow it
  // replaces took 179 ms p50. The panic event carries the stop's wall time,
  // so the journal says how long silence took.
  async panic() {
    this.scheduler.cancelAll();
    this.pendingRerecord = null;
    // Series OD: an overdub window must not outlive the Show — the switch
    // goes off before anything else, read back by the adapter. Review I2
    // (2026-10-01): a refused off (Live defers it while a fresh clip records)
    // must not abort the Panic; the Set-wide stop runs regardless and the off
    // is tried once more after it, when nothing can defer it.
    const clearSwitch = async () => {
      if (typeof this.adapter.setSessionRecord !== 'function') return false;
      try {
        await this.adapter.setSessionRecord(false);
        return true;
      } catch (error) {
        this.hud.emit('error', { code: error?.code ?? 'session_record.readback', message: error?.message ?? 'session record did not switch off' }, 0);
        return false;
      }
    };
    let sessionRecordCleared = await clearSwitch();
    const requests = this.panicStopRequests();
    const tracks = requests.map(({ track }) => track);
    const bulk = typeof this.adapter.stopAllClipsNow === 'function'
      && typeof this.adapter.armTracks === 'function';
    const stopStartedAt = Date.now();
    if (bulk) {
      const stops = await this.adapter.stopAllClipsNow(requests);
      if (
        !Array.isArray(stops)
        || stops.length !== tracks.length
        || stops.some(({ track, stopped }, index) => track !== tracks[index] || stopped !== true)
      ) {
        throw new AdapterError('panic.stop_readback', 'a Panic lane did not read back stopped', {
          tracks,
          stops,
        });
      }
      const arms = await this.adapter.armTracks(tracks, false);
      if (
        !Array.isArray(arms)
        || arms.length !== tracks.length
        || arms.some(({ track, armed }, index) => track !== tracks[index] || armed !== false)
      ) {
        throw new AdapterError('panic.arm_readback', 'a Panic lane did not read back disarmed', { tracks, arms });
      }
    } else {
      for (const track of tracks) {
        await this.adapter.stopTrackNow(track);
        await this.adapter.arm(track, false);
      }
    }
    const stopMs = Date.now() - stopStartedAt;
    if (!sessionRecordCleared) sessionRecordCleared = await clearSwitch();
    const transport = await this.adapter.getTransport();
    this.hud.emit('panic', { tracks: tracks.length, stopMs, bulk, sessionRecordCleared }, transport.beats);
    return { transportPlaying: transport.isPlaying, tracksStopped: true, stopMs };
  }
}
