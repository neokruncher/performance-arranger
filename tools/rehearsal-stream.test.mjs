import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import {
  REHEARSAL_SHOW_NAMES,
  formatStreamDivergence,
  rehearsalGoldenUrl,
  recordShowHudStream,
} from '../hud/test/rehearsal/record-stream.mjs';

// Golden HUD event streams for the two SHIPPED shows. Each test re-runs the
// real engine headless on FakeLive and compares the beat-stamped event
// sequence structurally against the committed golden. The sim clock is
// deterministic, so beats are compared exactly. Regenerate with:
//   node tools/record-rehearsal-stream.mjs --write
for (const name of REHEARSAL_SHOW_NAMES) {
  test(`${name} show replays its golden HUD event stream exactly`, async () => {
    const recorded = await recordShowHudStream(name);
    let golden;
    try {
      golden = JSON.parse(await readFile(rehearsalGoldenUrl(name), 'utf8'));
    } catch (error) {
      assert.fail(
        `missing or unreadable golden for "${name}" (${error.message}); `
        + 'regenerate with: node tools/record-rehearsal-stream.mjs --write',
      );
    }
    const divergence = formatStreamDivergence(recorded.events, golden.events);
    if (divergence) {
      assert.fail(`recorded "${name}" stream diverges from its golden:\n${divergence}`);
    }
    assert.deepEqual(recorded, golden);
  });
}

test('recorded rehearsal streams are deterministic across runs', async () => {
  const [first, second] = await Promise.all([
    recordShowHudStream('starter'),
    recordShowHudStream('starter'),
  ]);
  assert.deepEqual(first, second);
});
