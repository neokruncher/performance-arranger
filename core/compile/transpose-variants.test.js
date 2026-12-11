import assert from 'node:assert/strict';
import test from 'node:test';
import { planRigFromProfile } from '../model/migrate.js';
import { normalizePlan } from '../model/normalize.js';
import { validatePlan } from '../model/schema.js';
import { STANDARD_RIG_PROFILE } from '../setup/rig-profile.js';
import { allocateSongSlotBanks } from '../setup/slot-banks.js';
import { createFixedRuntimeBindings } from '../sched/reconcile.js';
import { compileSong } from './compile.js';

// Series TV (maintainer, 2026-09-19): the compiler knows at record time every PLAY
// a loop will ever have, so each distinct shift — (unit, amount, effective
// key) — gets one variant slot on the loop's own lane, after its capture slot
// and before the Source's scratch slot. A transposed PLAY is an ordinary
// launch of that slot; the compiled event names the variant.
function planWith({ parts, key, sources } = {}) {
  return normalizePlan({
    schemaVersion: 2,
    name: 'Series TV',
    rig: planRigFromProfile(STANDARD_RIG_PROFILE),
    songs: [{
      id: 'song',
      name: 'Song',
      bpm: 120,
      timeSig: { num: 4, den: 4 },
      ...(key ? { key } : {}),
      sources: sources ?? [{ alias: 'Bass', type: 'midi', sourceBankId: 'source-midi-1', loops: ['Bass A'] }],
      assets: [],
      parts,
      arrangement: parts.map(({ id }) => ({ partId: id, repeats: 1 })),
      transition: { mode: 'wait' },
    }],
  });
}

const rec = (id, bar, loop = 'Bass A', source = 'Bass') => ({ id, type: 'recordLoop', bar, durationBars: 1, source, loop });
const play = (id, bar, transpose, loop = 'Bass A', source = 'Bass') => ({
  id, type: 'playLoop', bar, durationBars: 2, source, loop, ...(transpose ? { transpose } : {}),
});
const semi = (amount) => ({ unit: 'semitones', amount });
const deg = (amount) => ({ unit: 'degrees', amount });

function compiled(show) {
  assert.deepEqual(validatePlan(show), { ok: true, errors: [] });
  const result = compileSong(show.songs[0], { schemaVersion: 2, rig: show.rig });
  assert.deepEqual(result.errors, []);
  return result;
}

test('TV1: one variant slot per distinct shift, between the capture slot and the scratch slot', () => {
  const show = planWith({
    key: { root: 'A', scale: 'Minor' },
    parts: [{
      id: 'part', name: 'Part', bars: 12,
      actions: [rec('take', 1), play('plain', 3), play('fifth', 5, semi(7)), play('fourth', 7, deg(4)), play('fifth-again', 9, semi(7))],
    }],
  });
  const result = compiled(show);
  assert.deepEqual(result.laneMap.Bass, { 'Bass A': { laneId: 'loop-midi-1', slot: 0 } });
  assert.deepEqual(result.variantMap.Bass['Bass A'], {
    'semitones+7': {
      laneId: 'loop-midi-1', slot: 1, transpose: { unit: 'semitones', amount: 7 }, key: null, name: 'Bass A +7',
    },
    'degrees+4@A Minor': {
      laneId: 'loop-midi-1', slot: 2, transpose: { unit: 'degrees', amount: 4 }, key: { root: 'A', scale: 'Minor' }, name: 'Bass A +4°',
    },
  });
  assert.deepEqual(result.scratchBySource.Bass, { laneId: 'loop-midi-1', slot: 3 });
  assert.deepEqual(result.slotBank.stopSlots, { 'loop-midi-1': 4 });
  assert.equal(result.slotBank.height, 5);
  assert.deepEqual(result.slotBank.variantSlots, [
    { source: 'Bass', loop: 'Bass A', variantKey: 'semitones+7', laneId: 'loop-midi-1', slot: 1, name: 'Bass A +7' },
    { source: 'Bass', loop: 'Bass A', variantKey: 'degrees+4@A Minor', laneId: 'loop-midi-1', slot: 2, name: 'Bass A +4°' },
  ]);
  const plays = result.parts[0].events.filter(({ kind }) => kind === 'playLoop');
  assert.deepEqual(plays.map(({ actionId, variantKey, slot }) => ({ actionId, variantKey, slot })), [
    { actionId: 'plain', variantKey: null, slot: 0 },
    { actionId: 'fifth', variantKey: 'semitones+7', slot: 0 },
    { actionId: 'fourth', variantKey: 'degrees+4@A Minor', slot: 0 },
    { actionId: 'fifth-again', variantKey: 'semitones+7', slot: 0 },
  ]);
  // The transposed PLAY's stop is the lane's stop, as for any PLAY.
  assert.equal(result.parts[0].events.filter(({ synthetic }) => synthetic === 'finitePlaybackStop').length, 4);
});

test('TV1: the same degrees in two Parts with different keys are two variants; semitones ignore the key', () => {
  const show = planWith({
    key: { root: 'A', scale: 'Minor' },
    parts: [
      { id: 'a', name: 'A', bars: 6, actions: [rec('take', 1), play('a-deg', 3, deg(2)), play('a-semi', 5, semi(-3))] },
      { id: 'b', name: 'B', bars: 6, key: { root: 'D', scale: 'Dorian' }, actions: [play('b-deg', 1, deg(2)), play('b-semi', 3, semi(-3))] },
      { id: 'c', name: 'C', bars: 6, actions: [play('c-deg', 1, deg(2))] },
    ],
  });
  const result = compiled(show);
  assert.deepEqual(Object.keys(result.variantMap.Bass['Bass A']), ['degrees+2@A Minor', 'semitones-3', 'degrees+2@D Dorian']);
  assert.deepEqual(result.variantMap.Bass['Bass A']['degrees+2@D Dorian'].key, { root: 'D', scale: 'Dorian' });
  const keysByAction = Object.fromEntries(result.parts.flatMap(({ events }) => events)
    .filter(({ kind }) => kind === 'playLoop').map(({ actionId, variantKey }) => [actionId, variantKey]));
  assert.deepEqual(keysByAction, {
    'a-deg': 'degrees+2@A Minor', 'a-semi': 'semitones-3', 'b-deg': 'degrees+2@D Dorian', 'b-semi': 'semitones-3', 'c-deg': 'degrees+2@A Minor',
  });
  assert.equal(result.slotBank.height, 6);
});

test('TV1: loops without a transposed PLAY get no variant slot, and a second loop follows its predecessor\'s variants', () => {
  const show = planWith({
    sources: [{ alias: 'Bass', type: 'midi', sourceBankId: 'source-midi-1', loops: ['Bass A', 'Bass B'] }],
    parts: [{
      id: 'part', name: 'Part', bars: 12,
      actions: [rec('take-a', 1), rec('take-b', 2, 'Bass B'), play('a-up', 4, semi(12)), play('b', 6, undefined, 'Bass B')],
    }],
  });
  const result = compiled(show);
  assert.deepEqual(result.laneMap.Bass, {
    'Bass A': { laneId: 'loop-midi-1', slot: 0 },
    'Bass B': { laneId: 'loop-midi-1', slot: 2 },
  });
  assert.deepEqual(result.variantMap.Bass, {
    'Bass A': { 'semitones+12': { laneId: 'loop-midi-1', slot: 1, transpose: { unit: 'semitones', amount: 12 }, key: null, name: 'Bass A +12' } },
    'Bass B': {},
  });
  assert.deepEqual(result.scratchBySource.Bass, { laneId: 'loop-midi-1', slot: 3 });
});

test('TV1: a key whose scale has no pattern is refused at compile as transpose.scale', () => {
  const show = planWith({
    key: { root: 'A', scale: 'Minor' },
    parts: [{ id: 'part', name: 'Part', bars: 8, actions: [rec('take', 1), play('up', 3, deg(2))] }],
  });
  show.songs[0].key = { root: 'A', scale: 'Blues' };
  const result = compileSong(show.songs[0], { schemaVersion: 2, rig: show.rig });
  assert.deepEqual(result.errors.map(({ code, path, details }) => ({ code, path, details })), [{
    code: 'transpose.scale',
    path: 'song.parts[0].actions[1]',
    details: { actionId: 'up', source: 'Bass', loop: 'Bass A', scale: 'Blues' },
  }]);
});

test('TV1: the slot bank places variant slots in the Song\'s rows, lists them per lane and refuses a collision', () => {
  const show = planWith({
    key: { root: 'A', scale: 'Minor' },
    parts: [{
      id: 'part', name: 'Part', bars: 12,
      actions: [rec('take', 1), play('fifth', 3, semi(7)), play('fourth', 5, deg(4))],
    }],
  });
  const first = compiled(show);
  const banks = allocateSongSlotBanks([first, { ...first, song: { ...first.song, id: 'second' } }], { rig: show.rig });
  assert.deepEqual(banks.bySong.song.variantSlots, [
    { source: 'Bass', loop: 'Bass A', variantKey: 'semitones+7', laneId: 'loop-midi-1', localSlot: 1, slot: 1, name: 'Bass A +7' },
    { source: 'Bass', loop: 'Bass A', variantKey: 'degrees+4@A Minor', laneId: 'loop-midi-1', localSlot: 2, slot: 2, name: 'Bass A +4°' },
  ]);
  assert.deepEqual(banks.bySong.song.lanes['loop-midi-1'], {
    captureSlots: [0], variantSlots: [1, 2], rerecordSlots: [3], stopSlot: 4,
  });
  assert.equal(banks.bySong.second.startRow, 5);
  assert.deepEqual(banks.bySong.second.variantSlots.map(({ slot }) => slot), [6, 7]);
  assert.equal(banks.requiredScenes, 10);

  const colliding = structuredClone(first);
  colliding.slotBank.variantSlots[0].slot = 0;
  assert.throws(
    () => allocateSongSlotBanks([colliding], { rig: show.rig }),
    (error) => error.code === 'slot_bank.collision' && error.details.slot === 0,
  );

  // The runtime bindings carry the variants beside the loop's own slot.
  const bindingTable = Object.fromEntries([...show.rig.loopLanes, ...show.rig.sourceBank]
    .map(({ id, trackAlias }) => [id, { expectedName: trackAlias }]));
  const rigPlan = { tracks: show.rig.sourceBank.map((entry) => ({ ...entry, alias: entry.id })) };
  const bindings = createFixedRuntimeBindings(first, { songBank: banks.bySong.song, bindingTable, rigPlan });
  assert.deepEqual(bindings.loops.Bass['Bass A'].variants, {
    'semitones+7': { laneId: 'loop-midi-1', localSlot: 1, slot: 1, stopSlot: 4, name: 'Bass A +7', transpose: { unit: 'semitones', amount: 7 }, key: null },
    'degrees+4@A Minor': {
      laneId: 'loop-midi-1', localSlot: 2, slot: 2, stopSlot: 4, name: 'Bass A +4°', transpose: { unit: 'degrees', amount: 4 }, key: { root: 'A', scale: 'Minor' },
    },
  });
  assert.equal(bindings.loops.Bass['Bass A'].slot, 0);
});

// S3b's join rule meets Series TV: touching PLAYs of one loop join only when
// they play the same variant; a REC hands off only to its own take.
test('TV1: a transposed PLAY does not join the PLAY or REC before it; the same variant still joins', () => {
  const show = planWith({
    parts: [{
      id: 'part', name: 'Part', bars: 12,
      actions: [rec('take', 1), play('up', 2, semi(5)), play('up-again', 4, semi(5)), play('plain', 6), play('down', 8, semi(-5))],
    }],
  });
  const result = compiled(show);
  const events = result.parts[0].events;
  const byId = (id) => events.find(({ actionId }) => actionId === id);
  assert.equal(byId('take').onFinish, 'store');
  assert.equal(byId('up').joined, undefined);
  assert.equal(byId('up-again').joined, true);
  assert.equal(byId('plain').joined, undefined);
  assert.equal(byId('down').joined, undefined);
  assert.deepEqual(
    events.filter(({ synthetic }) => synthetic === 'finitePlaybackStop' || synthetic === 'storedTakeStop').map(({ songBar }) => songBar),
    [2, 6, 8, 10],
  );
});
