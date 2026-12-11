import assert from 'node:assert/strict';
import test from 'node:test';
import {
  createPreparedAssetCatalogue,
  preparedAssetId,
  reconcilePreparedAssetReferences,
  remapPreparedAsset,
  resolvePreparedAssetBindings,
} from './catalogue.js';

const rig = { assetContentSlots: 8 };

function inventory(entries) {
  return {
    rigId: 'standard',
    descriptors: entries.map((entry) => ({
      hasClip: true,
      fileIdentitySupported: true,
      ...entry,
    })),
  };
}

test('prepared IDs and catalogue labels are stable across clip rename', () => {
  const before = createPreparedAssetCatalogue(inventory([{
    laneId: 'asset-audio-1', track: 'ARR-A1', slot: 0,
    name: 'Drums Intro', fileIdentity: '/audio/intro.wav',
  }]), { generation: 3 });
  const after = createPreparedAssetCatalogue(inventory([{
    laneId: 'asset-audio-1', track: 'ARR-A1', slot: 0,
    name: 'Intro Drums', fileIdentity: '/audio/intro.wav',
  }]), { generation: 4 });
  assert.equal(preparedAssetId('asset-audio-1', 0), 'asset-audio-1:0');
  assert.equal(before.entries[0].id, after.entries[0].id);
  const result = reconcilePreparedAssetReferences([{
    alias: 'Drums', kind: 'clip', quantization: 'bar',
    preparedId: 'asset-audio-1:0', laneId: 'asset-audio-1', slot: 0,
    label: 'Drums Intro', fileIdentity: '/audio/intro.wav',
  }], after, { rig });
  assert.equal(result.ok, true);
  assert.equal(result.references.Drums.resolvedLabel, 'Intro Drums');
});

test('missing and replaced media stale a reference until explicit remap', () => {
  const assets = [{
    alias: 'Drums', kind: 'clip', quantization: 'bar',
    preparedId: 'asset-audio-1:0', laneId: 'asset-audio-1', slot: 0,
    label: 'Drums Intro', fileIdentity: '/audio/intro.wav',
  }];
  assert.equal(reconcilePreparedAssetReferences(
    assets,
    createPreparedAssetCatalogue(inventory([]), { generation: 1 }),
    { rig },
  ).references.Drums.status, 'missing');
  const replacement = createPreparedAssetCatalogue(inventory([{
    laneId: 'asset-audio-1', track: 'ARR-A1', slot: 0,
    name: 'Drums Main', fileIdentity: '/audio/main.wav',
  }]), { generation: 2 });
  assert.equal(
    reconcilePreparedAssetReferences(assets, replacement, { rig }).references.Drums.status,
    'changed',
  );
  const remapped = remapPreparedAsset(assets[0], replacement.entries[0]);
  assert.equal(remapped.fileIdentity, '/audio/main.wav');
  assert.equal(reconcilePreparedAssetReferences([remapped], replacement, { rig }).ok, true);

  const identityUnavailable = createPreparedAssetCatalogue(inventory([{
    laneId: 'asset-audio-2', track: 'ARR-A2', slot: 0,
    name: 'One Shot', fileIdentitySupported: false, fileIdentity: null,
  }]), { generation: 3 });
  const explicit = remapPreparedAsset(assets[0], identityUnavailable.entries[0]);
  assert.equal('fileIdentity' in explicit, false);
  assert.equal(
    reconcilePreparedAssetReferences([explicit], identityUnavailable, { rig }).ok,
    true,
  );
});

test('explicit prepared identity survives earlier same-lane deletion and reorder', () => {
  const assets = [
    {
      alias: 'Intro', laneId: 'asset-audio-1', slot: 0,
      preparedId: 'asset-audio-1:0', kind: 'clip', quantization: 'bar',
    },
    {
      alias: 'Main', laneId: 'asset-audio-1', slot: 1,
      preparedId: 'asset-audio-1:1', kind: 'clip', quantization: 'bar',
    },
    {
      alias: 'Hit', laneId: 'asset-audio-2', slot: 0,
      preparedId: 'asset-audio-2:0', kind: 'oneShot', quantization: 'beat',
    },
  ];
  const resolved = resolvePreparedAssetBindings([assets[2], assets[1]], { rig });
  assert.deepEqual(
    Object.values(resolved).map(({ preparedId, slot, legacy }) => ({ preparedId, slot, legacy })),
    [
      { preparedId: 'asset-audio-2:0', slot: 0, legacy: false },
      { preparedId: 'asset-audio-1:1', slot: 1, legacy: false },
    ],
  );
  assert.throws(() => resolvePreparedAssetBindings([{
    alias: 'Slotless', laneId: 'asset-audio-1', kind: 'clip', quantization: 'bar',
  }], { rig }), (error) => error.code === 'asset.binding_slot_missing');
});
