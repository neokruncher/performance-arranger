import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { gunzipSync } from 'node:zlib';
import { KIT_HOST_VARIATIONS } from '../core/adapter/kit-host-variations.js';
import { kitHostSnapshots } from './kit-host-fixture.mjs';
import { TEST_SET } from '../harness/live/config.mjs';

test('the canonical Set carries Kit Host with the Selector Kit\'s nine saved variations', async () => {
  const xml = gunzipSync(await readFile(TEST_SET)).toString('utf8');
  const kit = kitHostSnapshots(xml);
  assert.ok(kit, 'no Kit Host track in the canonical Set');
  assert.equal(kit.className, 'DrumGroupDevice');
  assert.deepEqual(kit.snapshots.map(({ name }) => name), ['909', '808', '707', '606', '505', 'C78', 'DMX', 'LD', 'ER']);
  assert.deepEqual(kit.snapshots, KIT_HOST_VARIATIONS);
  assert.equal((xml.match(/<EffectiveName Value="Kit Host" \/>/gu) ?? []).length, 1);
  assert.doesNotMatch(kit.track, /Value="\/Users\//u, 'a Kit Host reference names a home directory');
});
