import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

// 2026-09-14 (S4R): the manual sweep crashed Live in U3's cleanup
// (Live-2026-09-14-111351.ips, v8's microtask checkpoint — the frames of
// Live-2026-09-09-093310/100444). U3 and U4 deleted every ARR- track through
// the bridge, ARR-Control included, while the runtime was still up: the device
// deleted its own track with work in flight. And every shared-Live suite reset
// the Set straight after shutting the runtime down, without the settle
// cleanupLoadedArranger gives Live's deferred bridge shutdown (PFR, 2026-09-09).
const SHARED_SUITES = [
  'asset-discovery-capability.test.mjs',
  'asset-discovery.test.mjs',
  'control-workflow.test.mjs',
  'controllers.test.mjs',
  'routing-monitoring.test.mjs',
  'shell.test.mjs',
];

const live = await readFile('harness/live/live.mjs', 'utf8');
const sweep = await readFile('harness/live/manual-suites.mjs', 'utf8');

test('the contract names exactly the sweep\'s shared-Live suites', () => {
  for (const suite of SHARED_SUITES) assert.match(sweep, new RegExp(`'${suite.replaceAll('.', '\\.')}'`, 'u'));
});

test('the shared release helper shuts down, settles, then resets', () => {
  const body = live.slice(live.indexOf('export async function releaseArrangerAndReset'));
  const shutdown = body.indexOf('shutdownShellRuntime(');
  const settle = body.indexOf('settleDeferredBridgeShutdown(');
  const reset = body.indexOf('resetHarnessSet(');
  assert.ok(shutdown > 0 && settle > shutdown && reset > settle, 'shutdown → settle → reset');
});

for (const suite of SHARED_SUITES) {
  test(`${suite} releases the Arranger only through the settled helper, and never deletes ARR-Control through the bridge`, async () => {
    const source = await readFile(`harness/live/${suite}`, 'utf8');
    assert.doesNotMatch(source, /\bresetHarnessSet\(/u, 'reset through releaseArrangerAndReset or cleanupLoadedArranger');
    assert.doesNotMatch(source, /\bshutdownShellRuntime\(/u, 'shut down through releaseArrangerAndReset or cleanupLoadedArranger');
    assert.match(source, /\b(releaseArrangerAndReset|cleanupLoadedArranger)\(/u);
    for (const loop of source.matchAll(/for \(const track of await adapter\.findTracks\(\)[\s\S]*?\n {4}\}/gu)) {
      if (!/deleteTrackByName/u.test(loop[0])) continue;
      assert.match(loop[0], /track\.name === 'ARR-Control'/u, `a delete loop that can reach ARR-Control:\n${loop[0]}`);
    }
  });
}
