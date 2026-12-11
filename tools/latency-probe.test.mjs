// PF1: the latency probe's parts that run without Live.
//
// Three things are pinned here. The verdict rules in tools/latency-verdict.mjs
// (pure, like tools/acceptance-checks.mjs, so the judgement can be exercised
// without a boot). The bridge counters, driven through the REAL
// device/src/lom-bridge/spike-v8.js in a VM with a LiveAPI stub - the count of
// held objects is the one number hypothesis (b) rests on, so it is proved
// against the code that will run inside Max, not a copy of it. And the wiring
// that keeps the probe from going dark in the manual sweep.
import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { flush, loadBridge } from './bridge-vm.mjs';
import {
  LATENCY_GROWTH_RATIO,
  LATENCY_VERDICTS,
  formatLatencyTable,
  judgeLatency,
} from './latency-verdict.mjs';
import { MANUAL_SUITES } from './manual-suites.mjs';
import { suiteArguments } from '../harness/live/manual-suites.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function reset(overrides) {
  return {
    reset: 1,
    totalMs: 2_500,
    tempoReadMs: 0.05,
    liveObjectsHeld: 1,
    calls: 300,
    prepares: 1,
    ...overrides,
  };
}

function series(count, shape) {
  return Array.from({ length: count }, (_, index) => reset({ reset: index + 1, ...shape(index) }));
}

test('judgeLatency: flat latency over ten Resets means the harness Set did not reproduce it', () => {
  const judged = judgeLatency(series(10, (i) => ({ prepares: i + 1, calls: 300 * (i + 1) })));
  assert.equal(judged.verdict, LATENCY_VERDICTS.FLAT);
  assert.equal(judged.growth.resetTotal.ratio, 1);
  assert.equal(judged.growth.liveObjectsHeld.delta, 0);
});

test('judgeLatency: latency that grows while held objects climb names the leak (b)', () => {
  const judged = judgeLatency(series(10, (i) => ({
    totalMs: 2_500 * (1 + i),
    tempoReadMs: 0.05 * (1 + i),
    liveObjectsHeld: 1 + 3 * i,
    prepares: i + 1,
  })));
  assert.equal(judged.verdict, LATENCY_VERDICTS.OBJECTS);
  assert.equal(judged.growth.liveObjectsHeld.delta, 27);
  assert.ok(judged.growth.resetTotal.ratio >= LATENCY_GROWTH_RATIO);
  assert.ok(judged.reasons.some((reason) => /held objects/u.test(reason)));
});

test('judgeLatency: latency that grows over a flat object count names the prepares (a)', () => {
  const judged = judgeLatency(series(10, (i) => ({
    totalMs: 2_500 * (1 + i),
    tempoReadMs: 0.05 * (1 + i),
    prepares: i + 1,
  })));
  assert.equal(judged.verdict, LATENCY_VERDICTS.PREPARES);
  assert.equal(judged.growth.liveObjectsHeld.delta, 0);
});

test('judgeLatency: one leaked object over ten Resets is not a trend', () => {
  const judged = judgeLatency(series(10, (i) => ({
    totalMs: 2_500 * (1 + i),
    liveObjectsHeld: i === 9 ? 2 : 1,
    prepares: i + 1,
  })));
  assert.equal(judged.verdict, LATENCY_VERDICTS.PREPARES);
});

test('judgeLatency: fewer than two Resets is inconclusive, never a verdict', () => {
  assert.equal(judgeLatency([]).verdict, LATENCY_VERDICTS.INCONCLUSIVE);
  assert.equal(judgeLatency([reset()]).verdict, LATENCY_VERDICTS.INCONCLUSIVE);
});

test('judgeLatency: a zero first tempo read does not divide by zero', () => {
  const judged = judgeLatency([reset({ tempoReadMs: 0 }), reset({ reset: 2, tempoReadMs: 1 })]);
  assert.equal(judged.growth.tempoRead.ratio, Infinity);
  assert.equal(judged.verdict, LATENCY_VERDICTS.PREPARES);
});

test('formatLatencyTable prints a header and one row per record with both counters', () => {
  const table = formatLatencyTable([
    { label: 'baseline', ...reset({ reset: 0, totalMs: null, prepares: 0 }) },
    { label: 'reset 1', ...reset({ phases: { clearRig: 1_000.4, provision: 1_800.6 } }) },
  ]);
  const lines = table.split('\n');
  assert.equal(lines.length, 3);
  assert.match(lines[0], /objects/u);
  assert.match(lines[0], /tempo/u);
  assert.match(lines[0], /prepares/u);
  assert.match(lines[1], /baseline/u);
  assert.match(lines[2], /reset 1/u);
  assert.match(lines[2], /2500/u);
  assert.match(lines[2], /clearRig 1000/u);
});

// --- the bridge, for real (tools/bridge-vm.mjs loads the real file) -------

test('bridge diagnostics count adapter calls and the Live objects still held', async () => {
  const bridge = await loadBridge();
  bridge.host.probe();
  await flush();
  assert.ok(bridge.outlets.some(([kind]) => kind === 'bridge_ready'), 'probe reports bridge_ready');

  const first = await bridge.command('getDiagnostics');
  assert.equal(first.ok, true, JSON.stringify(first));
  assert.equal(first.result.liveObjectsHeld, 1, 'the cached live_set is the only held object');
  assert.equal(first.result.liveObjectsHeld, bridge.alive());
  assert.equal(first.result.calls, 1);
  assert.ok(Number.isFinite(first.result.tempoReadMs) && first.result.tempoReadMs >= 0);
  assert.ok(first.result.tempoReadSamples >= 1);

  // PF2: findTracks creates one object per track and the cache keeps them;
  // a second listing creates none.
  const tracks = await bridge.command('findTracks');
  assert.equal(tracks.ok, true, JSON.stringify(tracks));
  assert.equal(tracks.result.length, 2);
  assert.equal(bridge.objects.length, 3, 'live_set plus one object per track');
  const second = await bridge.command('getDiagnostics');
  assert.equal(second.result.liveObjectsHeld, 3, 'the cache holds them');
  assert.equal(second.result.liveObjectsHeld, bridge.alive());
  assert.equal(second.result.liveObjectsCached, 3);
  assert.equal(second.result.liveObjectsCreated, bridge.objects.length);
  assert.equal(second.result.calls, 3);
  await bridge.command('findTracks');
  const third = await bridge.command('getDiagnostics');
  assert.equal(third.result.liveObjectsCreated, second.result.liveObjectsCreated, 'reused, not recreated');
  assert.ok(third.result.liveCacheHits > 0);

  // An unsupported method is still a call the bridge served.
  const refused = await bridge.command('noSuchMethod');
  assert.equal(refused.ok, false);
  const fourth = await bridge.command('getDiagnostics');
  assert.equal(fourth.result.calls, 7);
});

test('bridge diagnostics follow the cached live_set through shutdown and re-creation', async () => {
  const bridge = await loadBridge();
  bridge.host.probe();
  await flush();
  await bridge.command('getDiagnostics');
  bridge.host.shutdown();
  assert.equal(bridge.alive(), 0, 'shutdown releases the cached live_set');
  const after = await bridge.command('getDiagnostics');
  assert.equal(after.result.liveObjectsHeld, 1, 'song() re-created live_set for the read');
  assert.equal(after.result.liveObjectsHeld, bridge.alive());
});

// --- the sweep cannot lose it ----------------------------------------------

test('the latency probe is listed as a manual suite and runs as a plain script', () => {
  assert.ok('latency-probe.mjs' in MANUAL_SUITES);
  assert.deepEqual(suiteArguments('latency-probe.mjs'), [path.join('harness', 'live', 'latency-probe.mjs')]);
  assert.deepEqual(
    suiteArguments('persist.test.mjs'),
    ['--test', path.join('harness', 'live', 'persist.test.mjs')],
  );
});

test('the probe reads --resets from either spelling and refuses a non-count', async () => {
  const { parseResets } = await import('../harness/live/latency-probe.mjs');
  assert.equal(parseResets([]), 10);
  assert.equal(parseResets(['--resets', '3']), 3);
  assert.equal(parseResets(['--resets=4']), 4);
  assert.throws(() => parseResets(['--resets', 'ten']), /positive integer/u);
  assert.throws(() => parseResets(['--resets', '0']), /positive integer/u);
});

test('the probe reads --mode and refuses an unknown one', async () => {
  const { parseMode } = await import('../harness/live/latency-probe.mjs');
  assert.equal(parseMode([]), 'resets');
  assert.equal(parseMode(['--mode', 'churn']), 'churn');
  assert.equal(parseMode(['--mode=churn']), 'churn');
  assert.throws(() => parseMode(['--mode', 'loops']), /resets or churn/u);
});

test('bridge churn releases what it creates, edits nothing lasting, and refuses a bad kind or count', async () => {
  const bridge = await loadBridge();
  bridge.host.probe();
  await flush();
  const objects = await bridge.command('churnLiveCalls', ['objects', 50]);
  assert.equal(objects.ok, true, JSON.stringify(objects));
  assert.equal(objects.result.count, 50);
  assert.equal(objects.result.liveObjectsHeld, 1, 'every churned object was released');
  assert.equal(bridge.alive(), 1);
  assert.ok(bridge.objects.length >= 51);
  for (const kind of ['reads', 'sets', 'setsSame']) {
    const churned = await bridge.command('churnLiveCalls', [kind, 10]);
    assert.equal(churned.ok, true, JSON.stringify(churned));
    assert.equal(churned.result.kind, kind);
    assert.ok(Number.isFinite(churned.result.perCallMs));
  }
  const badKind = await bridge.command('churnLiveCalls', ['loops', 10]);
  assert.equal(badKind.error.code, 'diagnostics.churn_kind');
  const badCount = await bridge.command('churnLiveCalls', ['reads', 0]);
  assert.equal(badCount.error.code, 'diagnostics.churn_count');
});
