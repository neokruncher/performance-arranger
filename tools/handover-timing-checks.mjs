// KR handover timing (2026-09-15): the pure half of
// harness/live/handover-timing-probe.mjs.
//
// Two routes change the same things — an ARR- track's input routing (All Ins /
// No Input, what the capture gate writes) and the selected track (Push focus):
//   bridge  Node -> Max -> Live, as the runtime does today. Measured as the
//           wall-clock time from sending to Live reporting the change.
//   script  the harness Remote Script, told the target beats in advance, acts
//           from inside Live. Measured as how far from its target beat the
//           change landed, in ms at the Song tempo (negative is early).
// The Remote Script's listeners stamp every landing for both routes.

export const HANDOVER_TRACKS = Object.freeze(['ARR-HO-1', 'ARR-HO-2']);

/**
 * Changes that alternate an input flip on the first track with a selection
 * flip between the two, so every write changes something and fires exactly one
 * listener. `offset` continues one sequence across passes (boot 16: each pass
 * restarting it made its first two writes no-ops, which fire no listener). The
 * sequence starts from No Input on the first track, the first track selected.
 */
export function alternatingChanges({ count, prefix, startBeat = 0, spacingBeats = 2, offset = 0 }) {
  return Array.from({ length: count }, (_, index) => {
    const position = offset + index;
    const base = { id: `${prefix}-${index}`, beat: startBeat + index * spacingBeats };
    const flips = Math.floor(position / 2) + 1;
    if (position % 2 === 0) {
      return { ...base, kind: 'input', track: HANDOVER_TRACKS[0], value: flips % 2 === 1 ? 'All Ins' : 'No Input' };
    }
    const track = flips % 2 === 1 ? HANDOVER_TRACKS[1] : HANDOVER_TRACKS[0];
    return { ...base, kind: 'select', track, value: track };
  });
}

const matches = (change, event) => (
  event.kind === change.kind && event.track === change.track && event.value === change.value
);

/** Bridge route: the first matching landing at or after each send. */
export function landingsForBridge(sent, events) {
  return sent.map((change) => {
    const landing = events.find((event) => matches(change, event) && event.unixMs >= change.sentUnixMs);
    return {
      id: change.id,
      kind: change.kind,
      landedMs: landing ? landing.unixMs - change.sentUnixMs : null,
      roundTripMs: change.returnedUnixMs - change.sentUnixMs,
    };
  });
}

/** Script route: each scheduled change's first matching landing, against its target beat. */
export function landingsForScript(schedule, events, { tempo }) {
  const used = new Set();
  return schedule.map((change) => {
    const landing = events.find((event, index) => (
      !used.has(index) && matches(change, event) && Math.abs(event.beat - change.beat) < 1
    ));
    if (landing) used.add(events.indexOf(landing));
    return {
      id: change.id,
      kind: change.kind,
      offsetMs: landing ? (landing.beat - change.beat) * 60_000 / tempo : null,
    };
  });
}

/** Count, missing, min, median, p95 (nearest rank) and max of the landed values. */
export function summarize(values) {
  const landed = values.filter((value) => typeof value === 'number' && Number.isFinite(value)).sort((a, b) => a - b);
  const rank = (fraction) => landed[Math.min(landed.length - 1, Math.ceil(fraction * landed.length) - 1)];
  return {
    count: landed.length,
    missing: values.length - landed.length,
    min: landed.length ? landed[0] : null,
    median: landed.length ? rank(0.5) : null,
    p95: landed.length ? rank(0.95) : null,
    max: landed.length ? landed.at(-1) : null,
  };
}

/** The Remote Script's wake-up interval, from its tick log. */
export function tickIntervals(ticks) {
  return summarize(ticks.slice(1).map((tick, index) => tick.unixMs - ticks[index].unixMs));
}
