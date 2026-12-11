import assert from 'node:assert/strict';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { analyzeJournal, formatReport, readSession, sessionFiles } from './journal-cycles.mjs';

const hud = (wallMs, performanceState) => ({ wallMs, type: 'hudState', beat: 0, payload: { state: { performanceState } } });
const call = (wallMs, method, ms) => ({ wallMs, type: 'adapterCall', beat: 0, payload: { method, args: [], sentBeat: 0, ms, ok: true } });
const lane = (wallMs, reason, beat, readMs) => ({ wallMs, type: 'laneState', beat, payload: { reason, readMs, slots: [], holds: [] } });

// Two hudState frames, six bridge calls of two methods, a Start between its
// before/after lane reads, and two bar reads inside one bar.
const FIXTURE = [
  hud(1_000, 'Ready'),
  lane(1_100, 'before Start', 0, 20),
  call(1_200, 'play', 30),
  call(1_300, 'play', 50),
  lane(1_420, 'after Start', 0, 20),
  hud(1_500, 'Running'),
  call(1_560, 'getSlots', 40),
  lane(1_600, 'bar', 0.25, 60),
  call(2_560, 'getSlots', 40),
  lane(2_600, 'bar', 1.5, 60),
  call(3_000, 'play', 10),
  call(3_100, 'getSlots', 70),
];

test('a fixture journal gives the method table, the tracer share and the same-bar count', () => {
  const report = analyzeJournal(FIXTURE.map((line) => JSON.stringify(line)));
  assert.equal(report.lines, 12);
  assert.equal(report.wallMs, 2_100);
  assert.deepEqual(report.methods.map(({ method, n, busyMs, p50, p95, max }) => [method, n, busyMs, p50, p95, max]), [
    ['getSlots', 3, 150, 40, 70, 70],
    ['play', 3, 90, 30, 50, 50],
  ]);
  assert.deepEqual(report.totals, { calls: 6, busyMs: 240 });
  assert.deepEqual(report.tracer, { calls: 2, busyMs: 80 }, 'getSlots inside a lane read is the tracer; the one outside is not');
  assert.deepEqual(report.lane.reasons, { 'before Start': 1, 'after Start': 1, bar: 2 });
  assert.equal(report.lane.bar.sameBar, 1);
  assert.equal(report.lane.bar.newBar, 0);
  assert.deepEqual(report.operations.map(({ label, n, p50Ms, calls, busyMs }) => [label, n, p50Ms, calls, busyMs]), [
    ['Start', 1, 320, 2, 80],
  ]);
  // One 10 s window, Running at its middle: tracer 80 ms, everything else 160 ms.
  assert.deepEqual(report.windows, [{ state: 'Running', windows: 1, tracerP50: 0.8, tracerP90: 0.8, otherP50: 1.6, otherP90: 1.6 }]);
  const text = formatReport(report);
  assert.match(text, /getSlots\s+3\s+0\.15/u);
  assert.match(text, /same-bar 1/u);
});

test('a session is read part by part, the live file last', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'journal-cycles-'));
  const session = '2026-09-22T15-16-41.174Z';
  await writeFile(path.join(directory, `${session}.jsonl`), `${JSON.stringify(call(3_000, 'play', 10))}\n`);
  await writeFile(path.join(directory, `${session}.part-002.jsonl`), `${JSON.stringify(call(2_000, 'play', 10))}\n`);
  await writeFile(path.join(directory, `${session}.part-001.jsonl`), `${JSON.stringify(call(1_000, 'play', 10))}\nnot json\n`);
  await writeFile(path.join(directory, 'other.jsonl'), `${JSON.stringify(call(9_000, 'play', 10))}\n`);
  const files = sessionFiles(directory, session);
  assert.deepEqual(files.map((file) => path.basename(file)), [
    `${session}.part-001.jsonl`, `${session}.part-002.jsonl`, `${session}.jsonl`,
  ]);
  const report = readSession(directory, session);
  assert.equal(report.totals.calls, 3);
  assert.equal(report.wallMs, 2_000);
  assert.equal(report.unparsed, 1);
});
