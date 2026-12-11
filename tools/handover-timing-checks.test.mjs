// KR handover timing: the pure half of harness/live/handover-timing-probe.mjs.
// The probe's schedules alternate real changes (a write that changes nothing
// fires no listener), and each change is matched to the first landing Live
// reported for it.
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  HANDOVER_TRACKS, alternatingChanges, landingsForBridge, landingsForScript, summarize, tickIntervals,
} from './handover-timing-checks.mjs';

test('alternating changes flip one input and the selection, so every write is a real change', () => {
  const changes = alternatingChanges({ count: 6, prefix: 'max' });
  assert.deepEqual(changes.map(({ id, kind, track, value }) => [id, kind, track, value]), [
    ['max-0', 'input', HANDOVER_TRACKS[0], 'All Ins'],
    ['max-1', 'select', HANDOVER_TRACKS[1], HANDOVER_TRACKS[1]],
    ['max-2', 'input', HANDOVER_TRACKS[0], 'No Input'],
    ['max-3', 'select', HANDOVER_TRACKS[0], HANDOVER_TRACKS[0]],
    ['max-4', 'input', HANDOVER_TRACKS[0], 'All Ins'],
    ['max-5', 'select', HANDOVER_TRACKS[1], HANDOVER_TRACKS[1]],
  ]);
  // Boot 16: a second pass continues the sequence, so its first write is a change.
  const whole = alternatingChanges({ count: 8, prefix: 'x' }).map(({ kind, track, value }) => [kind, track, value]);
  const split = [
    ...alternatingChanges({ count: 6, prefix: 'x' }),
    ...alternatingChanges({ count: 2, prefix: 'y', offset: 6 }),
  ].map(({ kind, track, value }) => [kind, track, value]);
  assert.deepEqual(split, whole);
  assert.deepEqual(whole.slice(5, 7), [['select', HANDOVER_TRACKS[1], HANDOVER_TRACKS[1]], ['input', HANDOVER_TRACKS[0], 'No Input']]);
  const scheduled = alternatingChanges({ count: 2, prefix: 'py', startBeat: 100, spacingBeats: 2 });
  assert.deepEqual(scheduled.map(({ beat }) => beat), [100, 102]);
});

test('a bridge change lands at the first matching event after it was sent', () => {
  const sent = [
    { id: 'max-0', kind: 'input', track: HANDOVER_TRACKS[0], value: 'All Ins', sentUnixMs: 1000, returnedUnixMs: 1300 },
    { id: 'max-1', kind: 'select', track: HANDOVER_TRACKS[1], value: HANDOVER_TRACKS[1], sentUnixMs: 2000, returnedUnixMs: 2100 },
    { id: 'max-2', kind: 'input', track: HANDOVER_TRACKS[0], value: 'No Input', sentUnixMs: 3000, returnedUnixMs: 3050 },
  ];
  const events = [
    { kind: 'input', track: HANDOVER_TRACKS[0], value: 'All Ins', unixMs: 900, beat: 1 },
    { kind: 'input', track: HANDOVER_TRACKS[0], value: 'All Ins', unixMs: 1240, beat: 2 },
    { kind: 'select', track: HANDOVER_TRACKS[1], value: HANDOVER_TRACKS[1], unixMs: 2080, beat: 4 },
  ];
  assert.deepEqual(landingsForBridge(sent, events), [
    { id: 'max-0', kind: 'input', landedMs: 240, roundTripMs: 300 },
    { id: 'max-1', kind: 'select', landedMs: 80, roundTripMs: 100 },
    { id: 'max-2', kind: 'input', landedMs: null, roundTripMs: 50 },
  ]);
});

test('a script change is judged against its target beat, early or late, in ms at the tempo', () => {
  const schedule = [
    { id: 'py-0', kind: 'input', track: HANDOVER_TRACKS[0], value: 'All Ins', beat: 10 },
    { id: 'py-1', kind: 'select', track: HANDOVER_TRACKS[1], value: HANDOVER_TRACKS[1], beat: 12 },
  ];
  const events = [
    { kind: 'input', track: HANDOVER_TRACKS[0], value: 'All Ins', unixMs: 5000, beat: 9.9 },
    { kind: 'select', track: HANDOVER_TRACKS[1], value: HANDOVER_TRACKS[1], unixMs: 6000, beat: 12.05 },
  ];
  const landed = landingsForScript(schedule, events, { tempo: 120 });
  assert.equal(landed[0].offsetMs.toFixed(0), '-50');
  assert.equal(landed[1].offsetMs.toFixed(0), '25');
});

test('summaries report count, median, p95, min and max, and leave out what never landed', () => {
  assert.deepEqual(summarize([5, 1, 3, null, 4, 2]), { count: 5, missing: 1, min: 1, median: 3, p95: 5, max: 5 });
  assert.deepEqual(summarize([]), { count: 0, missing: 0, min: null, median: null, p95: null, max: null });
  assert.deepEqual(tickIntervals([{ unixMs: 0 }, { unixMs: 60 }, { unixMs: 160 }, { unixMs: 220 }]), {
    count: 3, missing: 0, min: 60, median: 60, p95: 100, max: 100,
  });
});
