import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

const packageJson = JSON.parse(await readFile('package.json', 'utf8'));
const spike = await readFile('tools/spike-push.mjs', 'utf8');
const smoke = await readFile('tools/smoke-push.mjs', 'utf8');

test('Push gate tools select the standard bank without touching ports or Preferences', () => {
  assert.equal(packageJson.scripts['spike:push'], 'node tools/spike-push.mjs');
  assert.equal(packageJson.scripts['smoke:push'], 'node tools/smoke-push.mjs');
  assert.match(spike, /getLivePreflight\(TEST_SET\)/u);
  assert.match(spike, /SPUSBDataType/u);
  assert.match(spike, /IOUSB/u);
  assert.match(spike, /standard-bank/u);
  assert.match(spike, /display button above the Arranger device name/u);
  assert.match(spike, /customPathEligible: false/u);
  assert.match(smoke, /browser HUD remains authoritative/u);
  assert.doesNotMatch(`${spike}\n${smoke}`, /Preferences\.cfg|libusb|defaults write|open -a/iu);
});
