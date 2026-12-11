import assert from 'node:assert/strict';
import test from 'node:test';
import { FakeLive } from '../adapter/fake-live.js';
import { planRigFromProfile } from '../model/migrate.js';
import { STANDARD_RIG_PROFILE } from '../setup/rig-profile.js';
import {
  assetInventoryRequests,
  assetSlotManagement,
  readPreparedAssetInventory,
  readPreparedAssetStopRows,
} from './inventory.js';

const rig = planRigFromProfile(STANDARD_RIG_PROFILE);

async function preparedFake() {
  const fake = new FakeLive();
  await fake.ensureSceneCount(rig.assetStopSlot + 1);
  for (const lane of rig.assetLanes) await fake.createAudioTrack(lane.trackAlias);
  return fake;
}

test('standard Rig inventory is a stable 8 lane by 8 slot managed window', () => {
  const requests = assetInventoryRequests(rig);
  assert.equal(requests.length, 64);
  assert.deepEqual(requests[0], {
    laneId: 'asset-audio-1', track: 'ARR-A1', slot: 0,
  });
  assert.deepEqual(requests.at(-1), {
    laneId: 'asset-audio-8', track: 'ARR-A8', slot: 7,
  });
  assert.deepEqual(assetSlotManagement(rig, 7), { managed: true, reservedStop: false });
  assert.deepEqual(assetSlotManagement(rig, 8), { managed: false, reservedStop: true });
  assert.deepEqual(assetSlotManagement(rig, 9), { managed: false, reservedStop: false });
});

test('FakeLive inventory detects add, rename, replacement, and removal deterministically', async () => {
  const fake = await preparedFake();
  const events = [];
  const unsubscribe = await fake.onAssetInventoryChange((event) => events.push(event));
  await fake.createAssetSlot('Drums Intro', {
    track: 'ARR-A1', slot: 0, filePath: '/fixtures/drums-intro.wav',
  });
  await fake.setClipName('ARR-A1', 0, 'Drums Intro');

  let inventory = await readPreparedAssetInventory(fake, { rig, clock: () => 20 });
  assert.equal(inventory.descriptors.length, 64);
  assert.deepEqual(inventory.descriptors[0], {
    laneId: 'asset-audio-1',
    track: 'ARR-A1',
    slot: 0,
    managed: true,
    hasClip: true,
    hasStopButton: false,
    name: 'Drums Intro',
    fileIdentitySupported: true,
    fileIdentity: '/fixtures/drums-intro.wav',
  });

  await fake.deleteClip('ARR-A1', 0);
  await fake.createAssetSlot('Drums Main', {
    track: 'ARR-A1', slot: 0, filePath: '/fixtures/drums-main.wav',
  });
  await fake.setClipName('ARR-A1', 0, 'Drums Main');
  inventory = await readPreparedAssetInventory(fake, { rig, clock: () => 21 });
  assert.equal(inventory.descriptors[0].name, 'Drums Main');
  assert.equal(inventory.descriptors[0].fileIdentity, '/fixtures/drums-main.wav');
  await fake.deleteClip('ARR-A1', 0);
  inventory = await readPreparedAssetInventory(fake, { rig, clock: () => 22 });
  assert.equal(inventory.descriptors[0].hasClip, false);
  assert.equal(inventory.descriptors[0].name, '');
  assert.deepEqual(events.map(({ reason }) => reason), [
    'added', 'renamed', 'removed', 'added', 'renamed', 'removed',
  ]);
  unsubscribe();
});

test('reserved Asset Stop row is independently verified', async () => {
  const fake = await preparedFake();
  const rows = await readPreparedAssetStopRows(fake, { rig });
  assert.equal(rows.length, 8);
  assert.ok(rows.every(({ slot, hasClip, hasStopButton, reservedStop }) => (
    slot === 8 && !hasClip && hasStopButton && reservedStop
  )));
  await fake.createAssetSlot('Collision', { track: 'ARR-A2', slot: 8 });
  await assert.rejects(
    readPreparedAssetStopRows(fake, { rig }),
    (error) => error.code === 'asset_inventory.stop_row',
  );
});
