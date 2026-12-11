import assert from 'node:assert/strict';
import test from 'node:test';
import { compileSong } from '../compile/compile.js';
import { generateHardeningShow } from '../../tools/gen-show.mjs';
import { STANDARD_RIG_PROFILE } from '../setup/rig-profile.js';
import { migratePlanV1, planRigFromProfile } from './migrate.js';
import { validatePlan } from './schema.js';

function legacyHardeningShow(options) {
  const legacy = structuredClone(generateHardeningShow(options));
  legacy.schemaVersion = 1;
  delete legacy.rig;
  for (const song of legacy.songs) {
    for (const source of song.sources) {
      delete source.sourceBankId;
      delete source.laneIds;
    }
    for (const asset of song.assets) {
      delete asset.laneId;
      delete asset.slot;
      delete asset.preparedId;
      delete asset.label;
      delete asset.fileIdentity;
    }
  }
  return legacy;
}

test('schema-v1 generated show migrates explicitly into one schema-v2 Rig Profile', () => {
  const legacy = legacyHardeningShow({ songCount: 10 });
  const result = migratePlanV1(legacy);
  assert.equal(result.ok, true, JSON.stringify(result.issues));
  assert.equal(result.migrated, true);
  assert.equal(result.plan.schemaVersion, 2);
  assert.equal(result.plan.rig.loopLanes.length, 12);
  assert.equal(result.plan.rig.assetLanes.length, 8);
  assert.equal(result.plan.rig.sourceBank.length, 12);
  assert.deepEqual(validatePlan(result.plan), { ok: true, errors: [] });
  for (const song of result.plan.songs) {
    for (const asset of song.assets) {
      assert.equal(Number.isInteger(asset.slot), true);
      assert.equal(asset.preparedId, `${asset.laneId}:${asset.slot}`);
      assert.equal(typeof asset.label, 'string');
    }
    const compiled = compileSong(song, { schemaVersion: 2, rig: result.plan.rig });
    assert.deepEqual(compiled.errors, []);
    assert.ok(Object.keys(compiled.slotBank.stopSlots).length > 0);
  }
});

test('migration reports unsupported recording lengths without changing the input', () => {
  const legacy = legacyHardeningShow({ songCount: 1 });
  const recording = legacy.songs[0].parts[0].actions.find(({ type }) => type === 'recordLoop');
  recording.durationBars = 3;
  const before = structuredClone(legacy);
  const result = migratePlanV1(legacy);
  assert.equal(result.ok, false);
  assert.ok(result.issues.some(({ code }) => code === 'migration.record_length'));
  assert.deepEqual(legacy, before);
});

test('migration reports typed lane capacity instead of recreating song-scoped tracks', () => {
  const legacy = legacyHardeningShow({ songCount: 1 });
  const source = legacy.songs[0].sources[0];
  legacy.songs[0].sources = Array.from({ length: 5 }, (_, index) => ({
    ...structuredClone(source),
    alias: `Capacity Audio ${index + 1}`,
    loops: [`Capacity Loop ${index + 1}`],
  }));
  legacy.songs[0].parts = [{
    id: 'capacity',
    name: 'Capacity',
    bars: 7,
    actions: legacy.songs[0].sources.map((candidate, index) => ({
      id: `audio-${index + 1}`,
      type: 'recordLoop',
      bar: index + 1,
      durationBars: 1,
      quantization: 'bar',
      warningBars: 0,
      source: candidate.alias,
      loop: candidate.loops[0],
    })),
  }];
  legacy.songs[0].arrangement = [{ partId: 'capacity', repeats: 1 }];
  const result = migratePlanV1(legacy);
  assert.equal(result.ok, false);
  assert.ok(result.issues.some(({ code }) => code === 'migration.loop_capacity'));
});

test('Rig persistence retains legacy Source routes as explicit capture metadata', () => {
  const profile = structuredClone(STANDARD_RIG_PROFILE);
  Object.assign(profile.sourceBank[0], {
    inputRouting: 'Ext. In',
    inputSubRouting: '1',
  });
  const rig = planRigFromProfile(profile);
  assert.deepEqual(
    {
      inputRouting: rig.sourceBank[0].inputRouting,
      inputSubRouting: rig.sourceBank[0].inputSubRouting,
      captureInputRouting: rig.sourceBank[0].captureInputRouting,
      captureInputSubRouting: rig.sourceBank[0].captureInputSubRouting,
    },
    {
      inputRouting: 'Ext. In',
      inputSubRouting: '1',
      captureInputRouting: 'Ext. In',
      captureInputSubRouting: '1',
    },
  );
});
