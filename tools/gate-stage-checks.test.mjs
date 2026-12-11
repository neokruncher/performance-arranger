// KR gate stages: the pure half of harness/live/gate-stage-probe.mjs. Each
// capture input switch in a running Song is split into when it was due, when
// the runtime noticed, when it asked Live, when the write returned, and when
// Live reported the change.
import assert from 'node:assert/strict';
import test from 'node:test';
import { compileSong } from '../core/compile/compile.js';
import {
  GATE_SONGS, GATE_SOURCES, beatToUnixMs, gateStagePlan, gateStages, judgeGateStages,
} from './gate-stage-checks.mjs';

test('the plan is two Songs of four back-to-back MIDI takes, each joined to its PLAY', () => {
  const plan = gateStagePlan();
  assert.deepEqual(plan.songs.map(({ id }) => id), GATE_SONGS);
  for (const song of plan.songs) {
    const compiled = compileSong(song, { schemaVersion: 2, rig: plan.rig });
    assert.deepEqual(compiled.errors, []);
    const records = compiled.parts.flatMap(({ events }) => events).filter(({ kind }) => kind === 'recordLoop');
    assert.deepEqual(records.map(({ source, songBar, onFinish }) => [source, songBar, onFinish]), GATE_SOURCES.map(
      ({ alias }, index) => [alias, 3 + index, 'play'],
    ));
  }
});

test('beats map to wall clock between the two display ticks around them, near a wall-clock hint', () => {
  const ticks = [
    { unixMs: 1000, beat: 10 }, { unixMs: 1100, beat: 10.2 }, { unixMs: 1200, beat: 10.4 },
    // A Song change restarts song time; the hint picks the right stretch.
    { unixMs: 9000, beat: 10 }, { unixMs: 9100, beat: 10.2 },
  ];
  assert.equal(Math.round(beatToUnixMs(ticks, 10.3, { nearUnixMs: 1150 })), 1150);
  assert.equal(Math.round(beatToUnixMs(ticks, 10.1, { nearUnixMs: 9050 })), 9050);
  assert.equal(beatToUnixMs(ticks, 50, { nearUnixMs: 1150 }), null);
});

test('a gate switch splits into noticing, waiting, writing and Live applying it', () => {
  const ticks = Array.from({ length: 200 }, (_, index) => ({ unixMs: 18_000 + index * 100, beat: index * 0.2 }));
  // At 120 BPM a beat is 500 ms: beat 4 is unix 20 000.
  const journal = [
    { type: 'actionQueued', wallMs: 11_000, payload: { actionId: 'song-a-rec-Keys', kind: 'recordLoop', targetBeat: 8 } },
    // Due at beat 7.25 (a dotted 1/8 before the take); noticed at 7.35.
    { type: 'captureMonitorOpen', beat: 7.35, wallMs: 21_755, payload: { source: 'Keys', requestedAtMs: 500, completedAtMs: 520, durationMs: 20 } },
    // Due at beat 12.125 (take end + a 1/32); noticed at 12.125.
    { type: 'captureMonitorRestore', beat: 12.125, wallMs: 24_120, payload: { source: 'Keys', requestedAtMs: 900, completedAtMs: 910, durationMs: 10 } },
  ];
  const events = [
    { kind: 'input', track: 'ARR-S1-MIDI', value: 'All Ins', unixMs: 21_740, beat: 7.4 },
    { kind: 'input', track: 'ARR-S1-MIDI', value: 'No Input', unixMs: 24_117.5, beat: 12.21 },
  ];
  const stages = gateStages({ journal, events, ticks, tempo: 120, songId: 'song-a' });
  assert.deepEqual(stages.map(({ gate, source }) => [gate, source]), [['open', 'Keys'], ['close', 'Keys']]);
  const [open, close] = stages;
  assert.equal(open.dueBeat, 7.25);
  assert.equal(open.noticedLateMs, 50);
  assert.equal(open.waitedMs, 60);
  assert.equal(open.writeMs, 20);
  assert.equal(open.landedAfterRequestMs, 5);
  assert.equal(open.landedLateMs, 115);
  assert.equal(close.dueBeat, 12.125);
  assert.equal(close.noticedLateMs, 0);
  assert.equal(close.landedLateMs, 55);
  // The take runs beats 8–12: the input was open before it and closed after.
  assert.deepEqual(judgeGateStages(stages), { ok: true, failures: [] });
});

test('the judge refuses a late open, an early close, a re-opened gate and same-tick writes 90 ms apart', () => {
  const open = {
    songId: 'a', gate: 'open', source: 'Keys', dueBeat: 7.25, takeBeat: 8, takeEndBeat: 12,
    landedBeat: 7.4, waitedMs: 0, writeMs: 10,
  };
  const close = { ...open, gate: 'close', dueBeat: 12.125, landedBeat: 12.2 };
  assert.equal(judgeGateStages([open, close]).ok, true);
  assert.match(judgeGateStages([{ ...open, landedBeat: 8.02 }, close]).failures.join(' '), /not before its take/u);
  assert.match(judgeGateStages([open, { ...close, landedBeat: 11.9 }]).failures.join(' '), /before its take ended/u);
  assert.match(judgeGateStages([open, close, { ...open, landedBeat: 8.4 }]).failures.join(' '), /switched 3 times/u);
  assert.match(judgeGateStages([open, { ...close, landedBeat: null }]).failures.join(' '), /never landed/u);
  const together = [
    { ...open, source: 'Keys', waitedMs: 0, writeMs: 5 },
    { ...open, source: 'Bass', waitedMs: 90, writeMs: 5 },
  ];
  assert.match(judgeGateStages([...together, { ...close, source: 'Keys' }, { ...close, source: 'Bass' }]).failures.join(' '), /started 90 ms apart/u);
});
