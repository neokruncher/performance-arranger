import assert from 'node:assert/strict';
import test from 'node:test';
import { compileSong } from '../compile/compile.js';
import { representativeFixedPoolShow } from '../fixtures/representative-12-bars.js';
import { templateStarterShow } from '../fixtures/starter-template.js';
import { normalizePlan, serializePlan } from './normalize.js';
import { validatePlan } from './schema.js';
import { planRigFromProfile } from './migrate.js';
import { applyActiveSetEdit, migratePlan, resolveActiveSet, setListFor } from './sets.js';
import { createStarterShow, createStarterSong } from './starter.js';
import { STANDARD_RIG_PROFILE } from '../setup/rig-profile.js';

// S2a: the rig a Set persisted before the profile grew — `standard-8x8`,
// eight Sources — with the preparation fields a real Set carries.
function eightSourceRig() {
  const rig = planRigFromProfile(STANDARD_RIG_PROFILE);
  rig.id = 'standard-8x8';
  rig.sourceBank = rig.sourceBank
    .filter(({ id }) => !['source-midi-5', 'source-midi-6'].includes(id))
    .map((entry) => (entry.id === 'source-audio-1'
      ? { ...entry, captureInputRouting: 'Ext. In', captureInputSubRouting: '1', preparedState: 'Clean guitar' }
      : entry.id === 'source-midi-1'
        ? { ...entry, captureInputRouting: 'All Ins', outputRouting: 'ARR-Bus' }
        : entry));
  return rig;
}

test('an eight-Source standard-8x8 plan loads as the twelve-Source profile with its preparation intact', () => {
  for (const schemaVersion of [2, 3]) {
    const rig = eightSourceRig();
    const input = schemaVersion === 2
      ? { ...templateStarterShow(), rig }
      : { ...migratePlan(templateStarterShow()).plan, rig };
    const migration = migratePlan(input);
    assert.equal(migration.ok, true, JSON.stringify(migration.issues));
    const loaded = resolveActiveSet(migration.plan).rig;
    assert.equal(loaded.id, 'standard-4a6m', `schema ${schemaVersion}`);
    assert.equal(loaded.sourceBank.length, 12);
    assert.deepEqual(
      loaded.sourceBank.map(({ id }) => id),
      planRigFromProfile(STANDARD_RIG_PROFILE).sourceBank.map(({ id }) => id),
    );
    assert.deepEqual(loaded.sourceBank.find(({ id }) => id === 'source-audio-1'), {
      id: 'source-audio-1', type: 'audio', trackAlias: 'ARR-S1-Audio',
      captureInputRouting: 'Ext. In', captureInputSubRouting: '1', preparedState: 'Clean guitar',
    });
    assert.deepEqual(loaded.sourceBank.find(({ id }) => id === 'source-midi-1'), {
      id: 'source-midi-1', type: 'midi', trackAlias: 'ARR-S1-MIDI',
      captureInputRouting: 'All Ins', outputRouting: 'ARR-Bus',
    });
    for (const ordinal of [5, 6, 7, 8]) {
      assert.deepEqual(loaded.sourceBank.find(({ id }) => id === `source-midi-${ordinal}`), {
        id: `source-midi-${ordinal}`, type: 'midi', trackAlias: `ARR-S${ordinal}-MIDI`,
      }, 'the grown Sources arrive bare');
    }
    assert.deepEqual(loaded.loopLanes, planRigFromProfile(STANDARD_RIG_PROFILE).loopLanes);
    assert.deepEqual(validatePlan(resolveActiveSet(migration.plan)), { ok: true, errors: [] });
    assert.equal(migration.plan.songs[0].sources[0].sourceBankId, 'source-audio-1');
  }
});

test('a rig outside the standard family is left alone by migratePlan', () => {
  const rig = planRigFromProfile(STANDARD_RIG_PROFILE);
  rig.id = 'custom-2x2';
  rig.sourceBank = [
    { id: 'guitar', type: 'audio', trackAlias: 'Guitar In' },
    { id: 'keys', type: 'midi', trackAlias: 'Keys In' },
  ];
  const show = templateStarterShow();
  show.songs[0].sources[0].sourceBankId = 'guitar';
  const input = { ...show, rig };
  const migration = migratePlan(input);
  assert.equal(migration.ok, true, JSON.stringify(migration.issues));
  assert.deepEqual(resolveActiveSet(migration.plan).rig, normalizePlan(input).rig);
});

// Maintainer, 2026-09-19: the MIDI loop lanes grew from four to eight under the
// same profile id. The profile is the source of truth: a Set persisted with
// the eight-lane cut loads with twelve lanes, its prepared fields carried by
// track id, and the four new lanes arrive bare for provisioning.
test('an eight-lane standard-4a6m plan loads with eight MIDI lanes, preparation intact', () => {
  const rig = planRigFromProfile(STANDARD_RIG_PROFILE);
  rig.loopLanes = rig.loopLanes
    .filter(({ id }) => !['loop-midi-5', 'loop-midi-6', 'loop-midi-7', 'loop-midi-8'].includes(id));
  rig.sourceBank = rig.sourceBank.map((entry) => (entry.id === 'source-midi-1'
    ? { ...entry, captureInputRouting: 'All Ins', preparedState: 'Grand' }
    : entry));
  assert.equal(rig.loopLanes.length, 8);
  const migration = migratePlan({ ...migratePlan(templateStarterShow()).plan, rig });
  assert.equal(migration.ok, true, JSON.stringify(migration.issues));
  const loaded = resolveActiveSet(migration.plan).rig;
  assert.equal(loaded.id, 'standard-4a6m');
  assert.deepEqual(
    loaded.loopLanes.map(({ id }) => id),
    planRigFromProfile(STANDARD_RIG_PROFILE).loopLanes.map(({ id }) => id),
  );
  assert.equal(loaded.loopLanes.filter(({ type }) => type === 'midi').length, 8);
  assert.deepEqual(loaded.sourceBank.find(({ id }) => id === 'source-midi-1'), {
    id: 'source-midi-1', type: 'midi', trackAlias: 'ARR-S1-MIDI',
    captureInputRouting: 'All Ins', preparedState: 'Grand',
  }, 'a prepared Source keeps its preparation across the upgrade');
  assert.deepEqual(loaded.loopLanes.find(({ id }) => id === 'loop-midi-8'), {
    id: 'loop-midi-8', type: 'midi', trackAlias: 'ARR-L8-MIDI',
  }, 'the grown lanes arrive bare');
  assert.ok(loaded.showPrint, 'a Set saved with ARR-Print keeps it');
  assert.deepEqual(validatePlan(resolveActiveSet(migration.plan)), { ok: true, errors: [] });
});

test('a standard-4a6m plan saved without ARR-Print stays without it', () => {
  const rig = planRigFromProfile(STANDARD_RIG_PROFILE);
  delete rig.showPrint;
  const withoutPrint = { ...migratePlan(templateStarterShow()).plan, rig };
  const migration = migratePlan(withoutPrint);
  assert.equal(migration.ok, true, JSON.stringify(migration.issues));
  assert.equal(resolveActiveSet(migration.plan).rig.showPrint, undefined);
  const eightLanes = { ...withoutPrint, rig: { ...rig, loopLanes: rig.loopLanes.slice(0, 8) } };
  const upgraded = resolveActiveSet(migratePlan(eightLanes).plan).rig;
  assert.equal(upgraded.loopLanes.length, 12);
  assert.equal(upgraded.showPrint, undefined, 'an upgrade does not add a print track the Set never had');
});

test('migratePlan is idempotent on a standard-4a6m rig', () => {
  const show = templateStarterShow();
  const once = migratePlan(show).plan;
  const twice = migratePlan(once).plan;
  assert.equal(serializePlan(resolveActiveSet(once)), serializePlan(show));
  assert.equal(serializePlan(twice), serializePlan(once));
});

function twoSongShow() {
  const show = createStarterShow({ name: 'Friday' });
  show.songs.push(createStarterSong({ id: 'song-2', name: 'Song 2' }));
  show.songs[1].transition = { mode: 'auto' };
  return normalizePlan(show);
}

function library() {
  const migrated = migratePlan(twoSongShow());
  assert.equal(migrated.ok, true, JSON.stringify(migrated.issues));
  return migrated.plan;
}

test('a schema-v2 plan migrates to one set named after it, with every song in order', () => {
  const show = twoSongShow();
  const result = migratePlan(show);
  assert.equal(result.ok, true, JSON.stringify(result.issues));
  assert.equal(result.migrated, true);
  const plan = result.plan;
  assert.equal(plan.schemaVersion, 3);
  assert.equal(plan.name, undefined);
  assert.deepEqual(plan.sets, [{ id: 'set-1', name: 'Friday', songIds: ['song-1', 'song-2'] }]);
  assert.equal(plan.activeSetId, 'set-1');
  assert.deepEqual(plan.songs.map(({ id }) => id), ['song-1', 'song-2']);
  assert.deepEqual(plan.rig, show.rig);
  assert.equal(plan.warningBars, show.warningBars);
  assert.deepEqual(validatePlan(plan), { ok: true, errors: [] });
});

test('migratePlan is idempotent on schema-v3 and accepts schema-v1', () => {
  const once = migratePlan(twoSongShow()).plan;
  const twice = migratePlan(once);
  assert.equal(twice.ok, true);
  assert.equal(twice.migrated, false);
  assert.equal(serializePlan(twice.plan), serializePlan(once));

  const legacy = {
    schemaVersion: 1,
    name: 'Legacy',
    songs: [{
      id: 'song',
      name: 'Song',
      bpm: 120,
      timeSig: { num: 4, den: 4 },
      sources: [],
      assets: [],
      parts: [{ id: 'part', name: 'Part', bars: 4, actions: [] }],
      arrangement: [{ partId: 'part', repeats: 1 }],
      transition: { mode: 'wait' },
    }],
  };
  const fromLegacy = migratePlan(legacy);
  assert.equal(fromLegacy.ok, true, JSON.stringify(fromLegacy.issues));
  assert.equal(fromLegacy.migrated, true);
  assert.equal(fromLegacy.plan.schemaVersion, 3);
  assert.equal(fromLegacy.plan.rig.id, 'standard-4a6m');
  assert.deepEqual(fromLegacy.plan.sets[0], { id: 'set-1', name: 'Legacy', songIds: ['song'] });
});

test('resolveActiveSet yields the schema-v2 plan that compiles byte-identically', () => {
  for (const show of [twoSongShow(), templateStarterShow(), representativeFixedPoolShow()]) {
    const resolved = resolveActiveSet(migratePlan(show).plan);
    assert.equal(resolved.schemaVersion, 2);
    assert.equal(serializePlan(resolved), serializePlan(show));
    for (const [index, song] of show.songs.entries()) {
      assert.equal(
        JSON.stringify(compileSong(resolved.songs[index], { schemaVersion: 2, rig: resolved.rig })),
        JSON.stringify(compileSong(song, { schemaVersion: 2, rig: show.rig })),
      );
    }
  }
});

test('schema-v3 rejects unresolved and duplicate set songs and a missing active set', () => {
  const plan = library();
  const unresolved = structuredClone(plan);
  unresolved.sets[0].songIds.push('nowhere');
  assert.deepEqual(
    validatePlan(unresolved).errors.map(({ code }) => code),
    ['set.song_missing'],
  );
  const duplicate = structuredClone(plan);
  duplicate.sets[0].songIds.push('song-1');
  assert.deepEqual(
    validatePlan(duplicate).errors.map(({ code }) => code),
    ['set.song_duplicate'],
  );
  const empty = structuredClone(plan);
  empty.sets[0].songIds = [];
  assert.deepEqual(validatePlan(empty).errors.map(({ code }) => code), ['set.songs_empty']);
  const noActive = structuredClone(plan);
  noActive.activeSetId = 'set-9';
  assert.deepEqual(
    validatePlan(noActive).errors.map(({ code }) => code),
    ['sets.active_missing'],
  );
  const named = structuredClone(plan);
  named.name = 'Not allowed on v3';
  assert.deepEqual(
    validatePlan(named).errors.map(({ code }) => code),
    ['schema.unknown_property'],
  );
  const noSets = structuredClone(plan);
  noSets.sets = [];
  assert.deepEqual(validatePlan(noSets).errors.map(({ code }) => code), ['sets.array']);
});

test('a plan can hold several sets sharing songs, and the active one resolves', () => {
  const plan = library();
  plan.sets.push({ id: 'set-2', name: 'Saturday', songIds: ['song-2', 'song-1'] });
  plan.activeSetId = 'set-2';
  assert.deepEqual(validatePlan(plan), { ok: true, errors: [] });
  const resolved = resolveActiveSet(plan);
  assert.equal(resolved.name, 'Saturday');
  assert.deepEqual(resolved.songs.map(({ id }) => id), ['song-2', 'song-1']);
  assert.deepEqual(setListFor(plan), {
    activeSetId: 'set-2',
    sets: [
      {
        id: 'set-1',
        name: 'Friday',
        songs: [
          { id: 'song-1', name: 'Song 1', bpm: 120, follow: 'wait' },
          { id: 'song-2', name: 'Song 2', bpm: 120, follow: 'auto' },
        ],
      },
      {
        id: 'set-2',
        name: 'Saturday',
        songs: [
          { id: 'song-2', name: 'Song 2', bpm: 120, follow: 'auto' },
          { id: 'song-1', name: 'Song 1', bpm: 120, follow: 'wait' },
        ],
      },
    ],
  });
});

test('editing the active set writes back: rename, reorder, shared songs stay, orphans leave', () => {
  const plan = library();
  plan.sets.push({ id: 'set-2', name: 'Saturday', songIds: ['song-2'] });
  const edited = resolveActiveSet(plan);
  edited.name = 'Friday Late';
  edited.songs.reverse();
  edited.songs[0].name = 'Song 2 (renamed everywhere)';
  edited.songs.push(createStarterSong({ id: 'song-3', name: 'Song 3' }));
  const written = applyActiveSetEdit(plan, edited);
  assert.deepEqual(validatePlan(written), { ok: true, errors: [] });
  assert.deepEqual(written.sets[0], {
    id: 'set-1', name: 'Friday Late', songIds: ['song-2', 'song-1', 'song-3'],
  });
  assert.deepEqual(written.sets[1], { id: 'set-2', name: 'Saturday', songIds: ['song-2'] });
  assert.equal(written.songs.find(({ id }) => id === 'song-2').name, 'Song 2 (renamed everywhere)');
  assert.deepEqual(written.songs.map(({ id }) => id), ['song-1', 'song-2', 'song-3']);

  // Dropping song-1 from its only set removes it from the library; dropping
  // song-2 keeps it because Saturday still lists it.
  const trimmed = resolveActiveSet(written);
  trimmed.songs = trimmed.songs.filter(({ id }) => id === 'song-3');
  const afterTrim = applyActiveSetEdit(written, trimmed);
  assert.deepEqual(validatePlan(afterTrim), { ok: true, errors: [] });
  assert.deepEqual(afterTrim.sets[0].songIds, ['song-3']);
  assert.deepEqual(afterTrim.songs.map(({ id }) => id), ['song-2', 'song-3']);
  assert.equal(serializePlan(resolveActiveSet(afterTrim)), serializePlan(trimmed));
});
