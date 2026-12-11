// Take traces (the maintainer's rig walk, 2026-09-19). Three runs in a row looked
// right on the runtime's own timeline while a piano clip recorded itself
// beside the bass take; the answer was a bridge read-back nobody printed and
// a record trigger Live kept between runs. This tracer writes what Live is
// doing, on Live's clock, to the same journal as the HUD events — never to
// the HUD, never in front of a launch:
//
// - `laneState`: every capture lane's slot (clip, triggered, recording,
//   playing) and every ARR- track's arm / launch indexes, read a quarter beat
//   after each bar line and around every transport operation, with the
//   Set-level flags and the bridge's still-held records beside them.
// - `gateMeter`: for a short window after a capture gate opens, the Source
//   track's MIDI input meter, audio output meter and the switches between
//   them, so "the bass was late" reads as which of the three it was.
// - `adapterCall`: one line per bridge call, with the beat it was sent and
//   the beat its reply arrived. The runtime's own "queued" line carries only
//   the reply beat, which is why a 6 s hold reads as 16.3 in one place and
//   4.3 in another.
//
// Every read is best-effort: a failure is a line with an `error` field, and
// nothing here throws into the runtime.
//
// Two modes (Series CY1 review, 2026-09-22, decision 8: the meter measures
// production). `adapterCall` lines are always on while the journal is, about
// 220 bytes per bridge call, so `tools/journal-cycles.mjs` reads any session.
// The reads of Live — `laneState` on each bar and around each operation,
// and `gateMeter` — run only with `laneReads: true`, which the runtime sets
// from ARRANGER_TAKE_TRACES=on.

export const TRACE_BAR_OFFSET_BEATS = 0.25;
export const METER_SAMPLE_MS = 100;
export const METER_WINDOW_MAX_MS = 6_000;
// Series CY1 (2026-09-22, the Techno set journals): a rewind is a drop of a
// whole beat or more. plugsync steps back 0.0013 beat every ~0.48 beat on one Mac
// (799 times in 65 min), and a 1e-6 check read each step as a Restart and
// re-read every lane ~13 times a second: 6,839 bar reads for 274 bar
// crossings. The cause of the step is unproved (a float rounding in the
// patcher is the guess); this does not depend on it.
export const REWIND_BEATS = 1;

// Reads the tracer makes itself, or that run on a poll: not worth a line each.
const QUIET_METHODS = new Set([
  'getTransport', 'getTrackMeters', 'getLaunchDiagnostics', 'getDeferredHolds', 'getDiagnostics',
]);
const SUMMARY_KEYS = ['track', 'slot', 'enabled', 'targetBeat', 'recordLengthBeats', 'muted', 'quantization', 'deferToBarWindow'];

export function summarizeArgs(args) {
  const one = (value, depth) => {
    if (value === null || ['string', 'number', 'boolean'].includes(typeof value)) return value;
    if (Array.isArray(value)) {
      return depth > 1 ? `[${value.length}]` : value.slice(0, 8).map((item) => one(item, depth + 1));
    }
    if (typeof value === 'object') {
      const picked = {};
      for (const key of SUMMARY_KEYS) if (value[key] !== undefined) picked[key] = one(value[key], depth + 1);
      return picked;
    }
    return String(value);
  };
  return (Array.isArray(args) ? args : []).map((arg) => one(arg, 0));
}

export function createTakeTracer({
  record,
  adapter,
  lanes = () => [],
  sourceTrack = () => null,
  // The tracks every gate window also meters: the Song Bus and the Master,
  // so a Source that sounds on its own meter and not in the room is told
  // apart from one that never sounded.
  downstreamTracks = () => [],
  barBeats = () => 4,
  currentBeat = () => 0,
  // False: bridge calls only, nothing read from Live (traces off).
  laneReads = true,
  now = () => Date.now(),
  setTimer = setTimeout,
  clearTimer = clearTimeout,
} = {}) {
  if (typeof record !== 'function') throw new TypeError('take tracer requires a record function');
  let lastBar = null;
  let lastBeat = null;
  // The bar length, read on a new bar or after a rewind, never every tick:
  // the runtime's answer costs a Song lookup (CY1).
  let cachedBarBeats = null;
  let laneRead = null;
  let meter = null;
  const laneBySource = new Map();

  const emit = (type, beat, payload) => {
    try {
      record({ type, ...(Number.isFinite(beat) ? { beat } : {}), ...payload });
    } catch {}
  };
  const attempt = async (fn) => {
    try {
      return await fn();
    } catch (error) {
      return { error: error?.message ?? String(error), code: error?.code ?? null };
    }
  };

  const readLanes = async (reason, beat) => {
    let targets = [];
    try {
      targets = lanes() ?? [];
    } catch (error) {
      targets = [];
      emit('laneState', beat, { reason, error: `lanes: ${error?.message ?? error}` });
      return;
    }
    const startedAtMs = now();
    const [diagnostics, slots] = await Promise.all([
      typeof adapter?.getLaunchDiagnostics === 'function'
        ? attempt(() => adapter.getLaunchDiagnostics())
        : null,
      targets.length && typeof adapter?.getSlots === 'function'
        ? attempt(() => adapter.getSlots(targets.map(({ track, slot }) => ({ track, slot }))))
        : [],
    ]);
    const slotRows = Array.isArray(slots)
      ? targets.map((target, index) => {
        const slot = slots[index] ?? {};
        return {
          track: target.track,
          slot: target.slot,
          ...(target.laneId ? { laneId: target.laneId } : {}),
          hasClip: slot.hasClip ?? null,
          name: slot.name ?? null,
          isTriggered: slot.isTriggered ?? null,
          isRecording: slot.isRecording ?? null,
          isPlaying: slot.isPlaying ?? null,
          lengthBeats: slot.lengthBeats ?? null,
        };
      })
      : slots;
    // Rig walk 2026-09-19, second pass: which lane got which notes, and
    // where they sit, read from the clip itself. Only for slots holding a
    // clip, and never more than a few per read.
    if (Array.isArray(slotRows) && typeof adapter?.getClipNotes === 'function') {
      const withClips = slotRows.filter((row) => row.hasClip === true).slice(0, 6);
      const notes = await Promise.all(withClips.map((row) => attempt(() => adapter.getClipNotes(row.track, row.slot, { limit: 16 }))));
      for (const [index, row] of withClips.entries()) {
        const read = notes[index];
        row.notes = read?.error
          ? { error: read.error }
          : { count: read?.count ?? null, first: read?.first ?? null, last: read?.last ?? null, sample: read?.notes ?? [] };
      }
    }
    const tracks = Array.isArray(diagnostics?.tracks)
      ? diagnostics.tracks.map(({ name, arm, playingSlotIndex, firedSlotIndex }) => ({
        track: name, armed: arm, playingSlotIndex, firedSlotIndex,
      }))
      : diagnostics;
    const set = diagnostics && !diagnostics.error && typeof diagnostics === 'object'
      ? {
        isPlaying: diagnostics.isPlaying ?? null,
        songTime: diagnostics.currentSongTime ?? null,
        sessionRecord: diagnostics.sessionRecord ?? null,
        recordMode: diagnostics.recordMode ?? null,
        countInDuration: diagnostics.countInDuration ?? null,
        clipTriggerQuantization: diagnostics.clipTriggerQuantization ?? null,
        selectedTrack: diagnostics.selectedTrack ?? null,
      }
      : diagnostics;
    emit('laneState', beat, {
      reason,
      readMs: now() - startedAtMs,
      set,
      holds: Array.isArray(diagnostics?.deferredHolds) ? diagnostics.deferredHolds : [],
      slots: slotRows,
      tracks,
    });
  };

  const snapshot = (reason, beat = currentBeat()) => {
    if (!laneReads) return Promise.resolve();
    const work = readLanes(reason, beat);
    return work;
  };

  const tick = (beat) => {
    if (!laneReads || !Number.isFinite(beat)) return;
    // A rewind (Restart, Reset) starts the bar count over; jitter does not.
    if (lastBeat !== null && beat <= lastBeat - REWIND_BEATS) {
      lastBar = null;
      cachedBarBeats = null;
    }
    lastBeat = beat;
    const fresh = !(cachedBarBeats > 0);
    if (fresh) cachedBarBeats = barBeats();
    if (!(cachedBarBeats > 0)) return;
    let barIndex = Math.floor((beat - TRACE_BAR_OFFSET_BEATS) / cachedBarBeats);
    // Only a later bar reads: jitter straddling the quarter-beat offset must
    // not read the bar before it again (a rewind has already cleared lastBar).
    if (barIndex < 0 || (lastBar !== null && barIndex <= lastBar)) return;
    if (!fresh) {
      // A new bar: the Song may have changed its time signature under us.
      cachedBarBeats = barBeats();
      if (!(cachedBarBeats > 0)) return;
      barIndex = Math.floor((beat - TRACE_BAR_OFFSET_BEATS) / cachedBarBeats);
      if (barIndex < 0 || (lastBar !== null && barIndex <= lastBar)) return;
    }
    lastBar = barIndex;
    if (laneRead) return;
    laneRead = readLanes('bar', beat).finally(() => {
      laneRead = null;
    });
  };

  const stopMeter = () => {
    if (!meter) return;
    clearTimer(meter.timer);
    meter = null;
  };

  const sampleMeter = async () => {
    const window = meter;
    if (!window) return;
    const beat = currentBeat();
    const sample = typeof adapter?.getTrackMeters === 'function'
      ? await attempt(() => adapter.getTrackMeters(window.tracks))
      : { error: 'getTrackMeters unsupported' };
    if (meter !== window) return;
    emit('gateMeter', beat, {
      source: window.source,
      openedAtBeat: window.openedAtBeat,
      elapsedMs: now() - window.startedAtMs,
      songTime: sample?.songTime ?? null,
      ...(Array.isArray(sample?.tracks) ? { tracks: sample.tracks } : { error: sample?.error ?? 'no tracks' }),
    });
    if (beat >= window.untilBeat || now() - window.startedAtMs >= METER_WINDOW_MAX_MS || sample?.error) {
      stopMeter();
      return;
    }
    window.timer = setTimer(() => void sampleMeter(), METER_SAMPLE_MS);
  };

  const meterWindow = ({ source, tracks, beat = currentBeat(), bars = 2 } = {}) => {
    if (!laneReads) return false;
    const named = (tracks ?? []).filter((track) => typeof track === 'string' && track);
    if (!named.length) return false;
    stopMeter();
    meter = {
      source: source ?? null,
      tracks: [...new Set(named)],
      openedAtBeat: beat,
      untilBeat: beat + bars * barBeats(),
      startedAtMs: now(),
      timer: null,
    };
    void sampleMeter();
    return true;
  };

  const adapterCall = ({ method, args, sentBeat, replyBeat, ms, ok = true, error = null } = {}) => {
    if (typeof method !== 'string' || QUIET_METHODS.has(method)) return;
    emit('adapterCall', replyBeat, {
      method,
      args: summarizeArgs(args),
      sentBeat: Number.isFinite(sentBeat) ? sentBeat : null,
      ms: Number.isFinite(ms) ? Math.round(ms) : null,
      ok: Boolean(ok),
      ...(error ? { error } : {}),
    });
  };

  // A HUD event the runtime is publishing anyway; the tracer keeps the lane
  // each Source records into and opens a meter window on a gate open.
  const observe = (event) => {
    if (!laneReads || !event || typeof event !== 'object') return;
    if (event.type === 'actionQueued' && event.kind === 'recordLoop' && event.source && event.track) {
      laneBySource.set(event.source, event.track);
      return;
    }
    if (event.type === 'captureMonitorOpen' && event.source) {
      let track = null;
      try {
        track = sourceTrack(event.source);
      } catch {
        track = null;
      }
      // No Source track, nothing to compare the room against.
      if (!track) return;
      let downstream = [];
      try {
        downstream = downstreamTracks() ?? [];
      } catch {
        downstream = [];
      }
      meterWindow({
        source: event.source,
        tracks: [track, laneBySource.get(event.source), ...downstream],
        beat: Number.isFinite(event.beat) ? event.beat : currentBeat(),
      });
      return;
    }
    if (event.type === 'panic') void snapshot('panic', event.beat);
  };

  const dispose = () => {
    stopMeter();
  };

  return { tick, snapshot, meterWindow, adapterCall, observe, dispose, get active() { return Boolean(meter); } };
}
