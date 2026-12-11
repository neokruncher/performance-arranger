import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import process from 'node:process';
import test from 'node:test';
import {
  INCONCLUSIVE_LIVE_GATE_EXIT_CODE,
  INCONCLUSIVE_REPEAT_LIMIT,
  TimingBudgetError,
  classifyLiveGateFailure,
  clearInconclusiveHistory,
  inconclusiveAssertionKey,
  recordInconclusiveRepeat,
} from '../harness/live/live-gate-outcome.mjs';
import { runReleaseLiveGate } from '../harness/live/release-gate.mjs';

const stalls = [
  { method: 'getTransport', elapsedMs: 1_071 },
  { method: 'getSlot', elapsedMs: 1_066 },
];

const hardeningSource = await readFile('harness/live/hardening.test.mjs', 'utf8');
const adapterSource = await readFile('harness/live/adapter.test.mjs', 'utf8');

test('semantic and read-back failures remain red even when adapter stalls exist', () => {
  const semantic = new assert.AssertionError({
    message: 'transport play read-back was false',
    actual: false,
    expected: true,
    operator: 'strictEqual',
  });
  assert.equal(classifyLiveGateFailure(semantic, stalls), semantic);
});

test('only a timing-budget failure with measured stalls becomes inconclusive', () => {
  const timing = new TimingBudgetError('activation took 16001 ms');
  assert.equal(classifyLiveGateFailure(timing, []), timing);

  const classified = classifyLiveGateFailure(timing, stalls);
  assert.notEqual(classified, timing);
  assert.equal(classified.code, 'live_gate.inconclusive');
  assert.equal(classified.exitCode, INCONCLUSIVE_LIVE_GATE_EXIT_CODE);
  assert.match(classified.message, /^inconclusive: 2 stalls — activation took 16001 ms$/u);
});

test('both real-Live suites apply the narrow failure classifier', () => {
  assert.match(
    hardeningSource,
    /primaryError = classifyLiveGateFailure\(error, adapter\?\.stalls \?\? \[\]\)/u,
  );
  assert.match(
    hardeningSource,
    /if \(primaryError\.code === 'live_gate\.inconclusive'\) throw cleanupError/u,
  );
  assert.match(adapterSource, /if \(!isTimingBudgetFailure\(error\) \|\| stalls\.length === 0\) throw error/u);
  assert.match(adapterSource, /throw classifyLiveGateFailure\(error, stalls\)/u);
});

test('release refresh propagates an inconclusive child status as nonzero', async () => {
  const spawnProcess = () => {
    const child = new EventEmitter();
    queueMicrotask(() => child.emit('exit', INCONCLUSIVE_LIVE_GATE_EXIT_CODE));
    return child;
  };
  await assert.rejects(
    runReleaseLiveGate({ spawnProcess }),
    (error) => {
      assert.equal(error.childExitCode, INCONCLUSIVE_LIVE_GATE_EXIT_CODE);
      assert.equal(error.exitCode > 0, true);
      assert.match(error.message, /inconclusive/u);
      return true;
    },
  );
});

// H2's guardrail (approved 2026-09-04, implemented 2026-09-08). An inconclusive
// run must be re-run - that is the whole point of the classification - but a
// re-run that keeps landing on the SAME assertion is a defect in that
// assertion, not a noisy machine. Without a counter, "rerun until green" is a
// laundry service for flaky bugs.
test('the same assertion is grouped across runs even though its numbers differ', () => {
  assert.equal(
    inconclusiveAssertionKey('activation took 15321 ms'),
    inconclusiveAssertionKey('activation took 15987 ms'),
  );
  assert.notEqual(
    inconclusiveAssertionKey('activation took 15321 ms'),
    inconclusiveAssertionKey('transition took 15321 ms'),
  );
});

test('repeated inconclusives on one assertion exhaust the retry budget', async (context) => {
  const directory = await mkdtemp(path.join(tmpdir(), `arranger-inconclusive-${process.pid}-`));
  context.after(async () => { await rm(directory, { recursive: true, force: true }); });
  const file = path.join(directory, 'inconclusive-history.json');
  const message = 'inconclusive: 2 stalls — activation took 15321 ms';

  const first = await recordInconclusiveRepeat(message, { file });
  assert.deepEqual([first.count, first.exhausted], [1, false]);
  const second = await recordInconclusiveRepeat('inconclusive: 5 stalls — activation took 16002 ms', { file });
  assert.deepEqual([second.count, second.exhausted], [2, false], 'same assertion, different numbers');
  const third = await recordInconclusiveRepeat(message, { file });
  assert.equal(third.exhausted, true, 'the third is a defect, not a retry');
  assert.equal(third.count, INCONCLUSIVE_REPEAT_LIMIT);
});

test('a different assertion keeps its own budget', async (context) => {
  const directory = await mkdtemp(path.join(tmpdir(), `arranger-inconclusive-two-${process.pid}-`));
  context.after(async () => { await rm(directory, { recursive: true, force: true }); });
  const file = path.join(directory, 'inconclusive-history.json');
  await recordInconclusiveRepeat('activation took 1 ms', { file });
  await recordInconclusiveRepeat('activation took 2 ms', { file });
  const other = await recordInconclusiveRepeat('transition took 3 ms', { file });
  assert.deepEqual([other.count, other.exhausted], [1, false]);
});

test('a green run clears the history so an old flake does not condemn a later one', async (context) => {
  const directory = await mkdtemp(path.join(tmpdir(), `arranger-inconclusive-clear-${process.pid}-`));
  context.after(async () => { await rm(directory, { recursive: true, force: true }); });
  const file = path.join(directory, 'inconclusive-history.json');
  await recordInconclusiveRepeat('activation took 1 ms', { file });
  await recordInconclusiveRepeat('activation took 2 ms', { file });
  await clearInconclusiveHistory({ file });
  const afterGreen = await recordInconclusiveRepeat('activation took 3 ms', { file });
  assert.deepEqual([afterGreen.count, afterGreen.exhausted], [1, false]);
});
