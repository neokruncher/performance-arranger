// The maintainer's rig walk, 2026-09-18: every MIDI take on his Set ended with the
// runtime a bar behind Live — capture-complete, the gate close and the click
// all landed 4.3 beats late, three takes in a row — and the HUD journal could
// not say why: the heartbeat frame is every five seconds and no bridge call
// is timed. Ticks are pushed by the bridge (spike-v8's transport task), so a
// LOM call that blocks its thread silences every lane at once. This meter
// writes the two facts that name such a stall into the journal: a bridge
// call that took longer than `slowCallMs`, and a gap between transport ticks
// longer than `tickGapMs`. Journal only, never a HUD event.
export const SLOW_CALL_MS = 250;
export const TICK_GAP_MS = 400;

export function createStallMeter({
  record,
  slowCallMs = SLOW_CALL_MS,
  tickGapMs = TICK_GAP_MS,
} = {}) {
  if (typeof record !== 'function') throw new TypeError('stall meter needs a record function');
  let lastTick = null;
  return {
    /** A bridge reply (or timeout) for `method`, sent at `startedAtMs`. */
    call({ method, startedAtMs, endedAtMs, beat, ok = true }) {
      const ms = endedAtMs - startedAtMs;
      if (!Number.isFinite(ms) || ms < slowCallMs) return false;
      record({
        type: 'adapterSlowCall',
        ...(Number.isFinite(beat) ? { beat } : {}),
        method,
        ms: Math.round(ms),
        ok,
      });
      return true;
    },
    /** A transport tick received at `atMs` reading `beat`. */
    tick({ beat, atMs }) {
      const previous = lastTick;
      lastTick = { beat, atMs };
      if (!previous) return false;
      const ms = atMs - previous.atMs;
      if (!Number.isFinite(ms) || ms < tickGapMs) return false;
      record({
        type: 'transportTickGap',
        beat,
        fromBeat: previous.beat,
        ms: Math.round(ms),
      });
      return true;
    },
    reset() { lastTick = null; },
  };
}
