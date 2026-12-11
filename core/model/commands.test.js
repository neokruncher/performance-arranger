import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { normalizePlan, serializePlan } from './normalize.js';
import { validatePlan } from './schema.js';
import { applyPlanCommand, PlanCommandError, PlanHistory } from './commands.js';
import { representativeFixedPoolShow } from '../fixtures/representative-12-bars.js';
import { createStarterShow } from './starter.js';

const fixtureUrl = new URL('../fixtures/northern-lights.json', import.meta.url);

async function fixture() {
  return normalizePlan(JSON.parse(await readFile(fixtureUrl, 'utf8')));
}

function song(plan) {
  return plan.songs[0];
}

// F12g: set-level commands through the undo history — the library holds
// several sets sharing songs; the editor sees the active set.
test('set commands add, select, rename, fill, reorder, trim, and remove sets through the history', () => {
  const history = new PlanHistory(createStarterShow({ name: 'Friday' }));
  assert.deepEqual(history.state().setList.sets.map(({ id, name }) => [id, name]), [['set-1', 'Friday']]);

  history.execute({ type: 'addSet', setId: 'set-2', name: 'Saturday', songId: 'song-2' });
  assert.equal(history.state().plan.name, 'Saturday');
  assert.deepEqual(history.state().plan.songs.map(({ id }) => id), ['song-2']);
  assert.equal(history.state().library.songs.length, 2);

  history.execute({ type: 'addSongToSet', songId: 'song-1' });
  history.execute({ type: 'moveSongInSet', songId: 'song-1', toIndex: 0 });
  assert.deepEqual(history.state().plan.songs.map(({ id }) => id), ['song-1', 'song-2']);
  history.execute({ type: 'renameSong', songId: 'song-1', name: 'Shared Opener' });
  history.execute({ type: 'renameSet', name: 'Saturday Late' });

  history.execute({ type: 'selectSet', setId: 'set-1' });
  assert.equal(history.state().plan.name, 'Friday');
  // A shared song edited in one set changed everywhere.
  assert.equal(history.state().plan.songs[0].name, 'Shared Opener');
  assert.deepEqual(history.state().setList, {
    activeSetId: 'set-1',
    sets: [
      { id: 'set-1', name: 'Friday', songs: [{ id: 'song-1', name: 'Shared Opener', bpm: 120, follow: 'wait' }] },
      {
        id: 'set-2',
        name: 'Saturday Late',
        songs: [
          { id: 'song-1', name: 'Shared Opener', bpm: 120, follow: 'wait' },
          { id: 'song-2', name: 'Song 1', bpm: 120, follow: 'wait' },
        ],
      },
    ],
  });

  history.execute({ type: 'selectSet', setId: 'set-2' });
  history.execute({ type: 'removeSongFromSet', songId: 'song-2' });
  // song-2 was only in Saturday: it left the library.
  assert.deepEqual(history.state().library.songs.map(({ id }) => id), ['song-1']);
  assert.throws(() => history.execute({ type: 'removeSongFromSet', songId: 'song-1' }), /at least one Song/u);

  history.execute({ type: 'removeSet', setId: 'set-2' });
  assert.equal(history.state().plan.name, 'Friday');
  assert.deepEqual(history.state().setList.sets.map(({ id }) => id), ['set-1']);
  assert.throws(() => history.execute({ type: 'removeSet', setId: 'set-1' }), /at least one Set/u);

  history.undo();
  assert.deepEqual(history.state().setList.sets.map(({ id }) => id), ['set-1', 'set-2']);
  assert.equal(history.state().plan.name, 'Saturday Late');
  history.redo();
  assert.deepEqual(history.state().setList.sets.map(({ id }) => id), ['set-1']);
  assert.deepEqual(validatePlan(history.library()), { ok: true, errors: [] });
});

test('Show and Song commands cover first-run naming, setlist growth, tempo, and transition', () => {
  const original = createStarterShow();
  let plan = applyPlanCommand(original, { type: 'renameShow', name: 'Friday Set' });
  plan = applyPlanCommand(plan, {
    type: 'renameSong', songId: 'song-1', name: 'Opening Song',
  });
  plan = applyPlanCommand(plan, { type: 'setSongBpm', songId: 'song-1', bpm: 118.5 });
  plan = applyPlanCommand(plan, {
    type: 'addSong', songId: 'song-2', name: 'Second Song', afterSongId: 'song-1',
  });
  plan = applyPlanCommand(plan, {
    type: 'duplicateSong', songId: 'song-2', newSongId: 'song-3', name: 'Final Song',
  });
  plan = applyPlanCommand(plan, {
    type: 'setSongTransition', songId: 'song-1', mode: 'autoAfterPart',
    partId: 'song-1-part-1',
  });
  plan = applyPlanCommand(plan, { type: 'reorderSong', songId: 'song-3', toIndex: 1 });

  assert.equal(original.name, 'Untitled Set');
  assert.equal(plan.name, 'Friday Set');
  assert.deepEqual(plan.songs.map(({ id }) => id), ['song-1', 'song-3', 'song-2']);
  assert.equal(plan.songs[0].name, 'Opening Song');
  assert.equal(plan.songs[0].bpm, 118.5);
  assert.deepEqual(plan.songs[0].transition, {
    mode: 'autoAfterPart', partId: 'song-1-part-1',
  });
  assert.deepEqual(validatePlan(plan), { ok: true, errors: [] });

  plan = applyPlanCommand(plan, { type: 'deleteSong', songId: 'song-3' });
  assert.deepEqual(plan.songs.map(({ id }) => id), ['song-1', 'song-2']);
});

test('Show keeps one Song and rejects invalid tempo and transition targets', () => {
  const plan = createStarterShow();
  assert.throws(
    () => applyPlanCommand(plan, { type: 'deleteSong', songId: 'song-1' }),
    (error) => error instanceof PlanCommandError && error.code === 'command.last_song',
  );
  assert.throws(
    () => applyPlanCommand(plan, { type: 'setSongBpm', songId: 'song-1', bpm: 0 }),
    (error) => error instanceof PlanCommandError && error.code === 'command.value',
  );
  assert.throws(
    () => applyPlanCommand(plan, {
      type: 'setSongTransition', songId: 'song-1', mode: 'autoAfterPart', partId: 'missing',
    }),
    (error) => error instanceof PlanCommandError && error.code === 'command.part_missing',
  );
});

test('Part commands add, rename, reorder, repeat, hold, and delete without mutating input', async () => {
  const original = await fixture();
  let plan = applyPlanCommand(original, {
    type: 'addPart', songId: 'northern-lights', partId: 'breakdown', name: 'Breakdown', bars: 6,
    afterPartId: 'chorus',
  });
  assert.equal(song(original).parts.some((part) => part.id === 'breakdown'), false);
  assert.equal(song(plan).arrangement[3].partId, 'breakdown');
  plan = applyPlanCommand(plan, {
    type: 'renamePart', songId: 'northern-lights', partId: 'breakdown', name: 'Quiet Breakdown',
  });
  plan = applyPlanCommand(plan, {
    type: 'setPartRepeat', songId: 'northern-lights', partId: 'breakdown', repeats: 3,
  });
  plan = applyPlanCommand(plan, {
    type: 'setManualHold', songId: 'northern-lights', partId: 'breakdown', enabled: true,
  });
  plan = applyPlanCommand(plan, {
    type: 'setPartDuration', songId: 'northern-lights', partId: 'breakdown', bars: 7,
  });
  plan = applyPlanCommand(plan, {
    type: 'reorderPart', songId: 'northern-lights', partId: 'breakdown', toIndex: 1,
  });
  const breakdown = song(plan).parts.find((part) => part.id === 'breakdown');
  assert.equal(breakdown.name, 'Quiet Breakdown');
  assert.equal(breakdown.bars, 7);
  assert.equal(breakdown.actions.find((action) => action.type === 'holdAtEnd').bar, 7);
  assert.deepEqual(song(plan).arrangement[1], { partId: 'breakdown', repeats: 3 });
  plan = applyPlanCommand(plan, {
    type: 'deletePart', songId: 'northern-lights', partId: 'breakdown',
  });
  assert.equal(song(plan).parts.some((part) => part.id === 'breakdown'), false);
  assert.deepEqual(validatePlan(plan), { ok: true, errors: [] });
});

test('duplicate creates an independent variation with independent action identities', async () => {
  const original = await fixture();
  let plan = applyPlanCommand(original, {
    type: 'duplicatePart',
    songId: 'northern-lights',
    partId: 'verse-1',
    newPartId: 'verse-1-variation',
    name: 'Verse 1 Variation',
  });
  plan = applyPlanCommand(plan, {
    type: 'renamePart',
    songId: 'northern-lights',
    partId: 'verse-1-variation',
    name: 'Verse 2 Alternate',
  });
  // S3b: the Play fills its 8-bar Part; shorten it so it has room to move.
  plan = applyPlanCommand(plan, {
    type: 'resizeAction',
    songId: 'northern-lights',
    partId: 'verse-1-variation',
    actionId: 'verse-1-variation-action-1',
    durationBars: 4,
  });
  plan = applyPlanCommand(plan, {
    type: 'moveAction',
    songId: 'northern-lights',
    partId: 'verse-1-variation',
    actionId: 'verse-1-variation-action-1',
    bar: 3,
  });
  const source = song(plan).parts.find((part) => part.id === 'verse-1');
  const variation = song(plan).parts.find((part) => part.id === 'verse-1-variation');
  assert.equal(source.name, 'Verse 1');
  assert.equal(source.actions[0].bar, 1);
  assert.equal(variation.name, 'Verse 2 Alternate');
  assert.equal(variation.actions[0].bar, 3);
  assert.notEqual(variation.actions[0].id, source.actions[0].id);
});

test('action drag and resize snap to integer bars and remain inside the Part', async () => {
  const original = await fixture();
  let plan = applyPlanCommand(original, {
    type: 'moveAction',
    songId: 'northern-lights',
    partId: 'verse-2',
    actionId: 'verse-2-guitar-b',
    bar: 2.6,
  });
  let action = song(plan).parts.find((part) => part.id === 'verse-2').actions[0];
  assert.equal(action.bar, 1, 'eight-bar action clamps to the only valid start');
  plan = applyPlanCommand(plan, {
    type: 'resizeAction',
    songId: 'northern-lights',
    partId: 'verse-2',
    actionId: 'verse-2-guitar-b',
    durationBars: 3.6,
  });
  plan = applyPlanCommand(plan, {
    type: 'moveAction',
    songId: 'northern-lights',
    partId: 'verse-2',
    actionId: 'verse-2-guitar-b',
    bar: 3.4,
  });
  action = song(plan).parts.find((part) => part.id === 'verse-2').actions[0];
  assert.equal(action.durationBars, 4);
  assert.equal(action.bar, 3);
  assert.deepEqual(validatePlan(plan), { ok: true, errors: [] });
});

test('non-positive editor bars are rejected before positive-value rounding', async () => {
  const plan = await fixture();
  for (const bar of [0, -0.6, -4]) {
    assert.throws(() => applyPlanCommand(plan, {
      type: 'moveAction', songId: 'northern-lights', partId: 'intro',
      actionId: 'intro-guitar-a', bar,
    }), (error) => error instanceof PlanCommandError && error.code === 'command.bar');
  }
  assert.throws(() => applyPlanCommand(plan, {
    type: 'resizeAction', songId: 'northern-lights', partId: 'intro',
    actionId: 'intro-guitar-a', durationBars: 0,
  }), (error) => error instanceof PlanCommandError && error.code === 'command.bar');
  const rounded = applyPlanCommand(plan, {
    type: 'moveAction', songId: 'northern-lights', partId: 'intro',
    actionId: 'intro-guitar-a', bar: 1.6,
  });
  assert.equal(song(rounded).parts[0].actions[0].bar, 1);
});

test('history undo/redo restores canonical byte-identical plan states', async () => {
  const history = new PlanHistory(await fixture());
  const before = history.state();
  history.execute({
    type: 'renamePart', songId: 'northern-lights', partId: 'intro', name: 'Opening',
  });
  const edited = history.state();
  assert.equal(edited.canUndo, true);
  assert.notEqual(edited.serialized, before.serialized);
  history.undo();
  assert.equal(history.state().serialized, before.serialized);
  history.redo();
  assert.equal(history.state().serialized, edited.serialized);
  assert.equal(serializePlan(JSON.parse(edited.serialized)), edited.serialized);
});

test('Asset deletion, undo, redo, and export preserve later prepared identity', () => {
  const history = new PlanHistory(createStarterShow());
  for (const [alias, slot] of [['Intro', 0], ['Main', 1]]) {
    history.execute({
      type: 'addAsset', songId: 'song-1',
      asset: {
        alias, kind: 'clip', quantization: 'bar', laneId: 'asset-audio-1', slot,
        preparedId: `asset-audio-1:${slot}`, label: alias,
      },
    });
  }
  const both = history.state().serialized;
  history.execute({ type: 'deleteAsset', songId: 'song-1', asset: 'Intro' });
  assert.deepEqual(history.snapshot().songs[0].assets, [{
    alias: 'Main', kind: 'clip', quantization: 'bar', laneId: 'asset-audio-1',
    slot: 1, preparedId: 'asset-audio-1:1', label: 'Main',
  }]);
  const deleted = history.state().serialized;
  history.undo();
  assert.equal(history.state().serialized, both);
  history.redo();
  assert.equal(history.state().serialized, deleted);
  assert.equal(serializePlan(JSON.parse(deleted)), deleted);
});

// AB (maintainer at the rig, 2026-09-23): a Song's Asset lives as long as a block uses it.
test('deleting the last block that uses an Asset removes the Asset from the Song; undo brings both back', () => {
  const history = new PlanHistory(createStarterShow());
  const preparedAsset = { preparedId: 'asset-audio-1:0', laneId: 'asset-audio-1', slot: 0, label: 'Drums' };
  const part = history.snapshot().songs[0].parts[0];
  history.execute({
    type: 'addPreparedAction', songId: 'song-1', partId: part.id, preparedAsset,
    action: { id: 'launch-a', type: 'launchClip', bar: 1, durationBars: 2 },
  });
  history.execute({
    type: 'addPreparedAction', songId: 'song-1', partId: part.id, preparedAsset,
    action: { id: 'launch-b', type: 'launchClip', bar: 3, durationBars: 2 },
  });
  assert.equal(history.snapshot().songs[0].assets.length, 1);
  history.execute({ type: 'deleteAction', songId: 'song-1', partId: part.id, actionId: 'launch-a' });
  assert.equal(history.snapshot().songs[0].assets.length, 1, 'one block still uses it');
  history.execute({ type: 'deleteAction', songId: 'song-1', partId: part.id, actionId: 'launch-b' });
  assert.deepEqual(history.snapshot().songs[0].assets, []);
  history.undo();
  assert.equal(history.snapshot().songs[0].assets.length, 1);
  assert.equal(history.snapshot().songs[0].parts[0].actions.length, 1);
});

// KL (maintainer at the rig, 2026-09-23): the key a degrees PLAY stands on cannot be taken away.
test('removing the last key in force over a PLAY in degrees is refused by name', () => {
  const history = new PlanHistory(createStarterShow());
  const part = history.snapshot().songs[0].parts[0];
  history.execute({ type: 'setSongKey', songId: 'song-1', key: { root: 'A', scale: 'Dorian' } });
  history.execute({
    type: 'addPreparedAction', songId: 'song-1', partId: part.id,
    preparedSource: { sourceBankId: 'source-midi-1', alias: 'Bass' }, createLoop: true,
    action: { id: 'rec', type: 'recordLoop', bar: 1, durationBars: 2, loop: 'Bass A' },
  });
  history.execute({
    type: 'addAction', songId: 'song-1', partId: part.id,
    action: { id: 'play-deg', type: 'playLoop', bar: 3, durationBars: 2, source: 'Bass', loop: 'Bass A', transpose: { unit: 'degrees', amount: 4 } },
  });
  assert.throws(
    () => history.execute({ type: 'setSongKey', songId: 'song-1', key: null }),
    (error) => error instanceof PlanCommandError && error.code === 'command.key_in_force'
      && /PLAY in degrees \(Bass A\)/u.test(error.message),
  );
  // A Part key of its own lets the Song's go.
  history.execute({ type: 'setPartKey', songId: 'song-1', partId: part.id, key: { root: 'C', scale: 'Major' } });
  history.execute({ type: 'setSongKey', songId: 'song-1', key: null });
  assert.throws(
    () => history.execute({ type: 'setPartKey', songId: 'song-1', partId: part.id, key: null }),
    (error) => error.code === 'command.key_in_force',
  );
  // Semitones need no key.
  history.execute({ type: 'updateAction', songId: 'song-1', partId: part.id, actionId: 'play-deg', patch: { transpose: { unit: 'semitones', amount: 4 } } });
  history.execute({ type: 'setPartKey', songId: 'song-1', partId: part.id, key: null });
});

test('unsafe edits fail with structured command errors', async () => {
  const plan = await fixture();
  assert.throws(() => applyPlanCommand(plan, {
    type: 'setPartDuration',
    songId: 'northern-lights',
    partId: 'bridge',
    bars: 2,
  }), (error) => error instanceof PlanCommandError && error.code === 'command.part_shrink_orphans'
    && error.details.actionId === 'bridge-cue');
  assert.throws(() => applyPlanCommand(plan, {
    type: 'duplicatePart',
    songId: 'northern-lights',
    partId: 'intro',
    newPartId: 'verse-1',
  }), (error) => error.code === 'command.part_duplicate');
  assert.throws(() => applyPlanCommand(plan, {
    type: 'resizeAction',
    songId: 'northern-lights',
    partId: 'bridge',
    actionId: 'bridge-cue',
    durationBars: 2,
  }), (error) => error.code === 'command.action_not_resizable');
});

test('schema-v2 editor commands preserve Rig assignments and constrained capture lengths', () => {
  const original = representativeFixedPoolShow();
  let plan = applyPlanCommand(original, {
    type: 'addPart', songId: 'twelve-bars', partId: 'outro', name: 'Outro', bars: 4,
  });
  plan = applyPlanCommand(plan, {
    type: 'addAction',
    songId: 'twelve-bars',
    partId: 'outro',
    action: { id: 'outro-cue', type: 'cue', bar: 1, text: 'Finish' },
  });
  plan = applyPlanCommand(plan, {
    type: 'resizeAction',
    songId: 'twelve-bars',
    partId: 'build',
    actionId: 'bass-a',
    durationBars: 3,
  });
  plan = applyPlanCommand(plan, {
    type: 'setSourceAssignment',
    songId: 'twelve-bars',
    source: 'Bass',
    sourceBankId: 'source-midi-3',
    laneIds: ['loop-midi-3'],
  });
  plan = applyPlanCommand(plan, {
    type: 'updateSourceBank',
    sourceBankId: 'source-midi-3',
    patch: { inputRouting: 'Launchpad', preparedState: 'Bass preset' },
  });

  assert.equal(plan.schemaVersion, 2);
  assert.equal(plan.rig.id, original.rig.id);
  assert.equal(song(plan).parts.find(({ id }) => id === 'outro').actions[0].quantization, 'bar');
  assert.equal(song(plan).parts[0].actions.find(({ id }) => id === 'bass-a').durationBars, 2);
  assert.deepEqual(song(plan).sources[0].laneIds, ['loop-midi-3']);
  const preparedSource = plan.rig.sourceBank.find(({ id }) => id === 'source-midi-3');
  assert.equal(preparedSource.inputRouting, 'Launchpad');
  assert.equal(preparedSource.captureInputRouting, 'Launchpad');
  assert.equal(preparedSource.preparedState, 'Bass preset');
  plan = applyPlanCommand(plan, {
    type: 'updateSourceBank',
    sourceBankId: 'source-midi-3',
    patch: { captureInputRouting: 'All Ins' },
  });
  const updatedPreparedSource = plan.rig.sourceBank.find(({ id }) => id === 'source-midi-3');
  assert.equal(updatedPreparedSource.inputRouting, 'All Ins');
  assert.equal(updatedPreparedSource.captureInputRouting, 'All Ins');
  assert.deepEqual(validatePlan(plan), { ok: true, errors: [] });
  assert.throws(() => applyPlanCommand(plan, {
    type: 'updateAction',
    songId: 'twelve-bars',
    partId: 'build',
    actionId: 'bass-a',
    patch: { durationBars: 3 },
  }), (error) => error.code === 'command.record_length');
});

test('Source, loop, finite Play, and Monitor commands cascade dependencies safely', () => {
  const original = representativeFixedPoolShow();
  let plan = applyPlanCommand(original, {
    type: 'duplicateSource', songId: 'twelve-bars', source: 'Guitar', alias: 'Guitar 2',
  });
  assert.equal(song(plan).sources.find(({ alias }) => alias === 'Guitar 2').sourceBankId, 'source-audio-1');
  assert.equal(song(plan).sources.find(({ alias }) => alias === 'Guitar 2').laneIds, undefined);
  plan = applyPlanCommand(plan, {
    type: 'renameSource', songId: 'twelve-bars', source: 'Guitar 2', alias: 'Lead',
  });
  plan = applyPlanCommand(plan, {
    type: 'addSourceLoop', songId: 'twelve-bars', source: 'Lead', loop: 'Lead A',
  });
  plan = applyPlanCommand(plan, {
    type: 'renameSourceLoop', songId: 'twelve-bars', source: 'Lead', loop: 'Lead A', name: 'Lead One',
  });
  plan = applyPlanCommand(plan, {
    type: 'addPlayRegion', songId: 'twelve-bars', partId: 'return', actionId: 'bass-region',
    bar: 1, durationBars: 2, source: 'Bass', loop: 'Bass A',
  });
  plan = applyPlanCommand(plan, {
    type: 'resizePlayRegion', songId: 'twelve-bars', partId: 'return',
    actionId: 'bass-region', durationBars: 3,
  });
  plan = applyPlanCommand(plan, {
    type: 'addAction', songId: 'twelve-bars', partId: 'return',
    action: { id: 'monitor-lead', type: 'monitorOn', bar: 3, durationBars: 2, source: 'Lead' },
  });
  plan = applyPlanCommand(plan, {
    type: 'addAction', songId: 'twelve-bars', partId: 'open-space',
    action: { id: 'monitor-lead-early', type: 'monitorOn', bar: 4, durationBars: 1, source: 'Lead' },
  });
  plan = applyPlanCommand(plan, {
    type: 'resizeAction', songId: 'twelve-bars', partId: 'return',
    actionId: 'monitor-lead', durationBars: 8,
  });
  const region = song(plan).parts.find(({ id }) => id === 'return').actions
    .find(({ id }) => id === 'bass-region');
  assert.equal(region.durationBars, 3);
  assert.equal(song(plan).parts.find(({ id }) => id === 'return').actions
    .find(({ id }) => id === 'monitor-lead').durationBars, 2);
  assert.throws(() => applyPlanCommand(plan, {
    type: 'deleteSourceLoop', songId: 'twelve-bars', source: 'Bass', loop: 'Bass A',
  }), (error) => (
    error.code === 'command.loop_in_use'
    && error.details.dependencies.some(({ actionId }) => actionId === 'bass-region')
  ));
  plan = applyPlanCommand(plan, {
    type: 'deletePlayRegion', songId: 'twelve-bars', partId: 'return', actionId: 'bass-region',
  });
  assert.throws(() => applyPlanCommand(plan, {
    type: 'deleteSource', songId: 'twelve-bars', source: 'Lead',
  }), (error) => error.code === 'command.source_in_use' && error.details.dependencies.length === 2);
  plan = applyPlanCommand(plan, {
    type: 'deleteSource', songId: 'twelve-bars', source: 'Lead', cascade: true,
  });
  assert.equal(song(plan).sources.some(({ alias }) => alias === 'Lead'), false);
  assert.equal(song(plan).parts.flatMap(({ actions }) => actions).some(({ source }) => source === 'Lead'), false);
  assert.deepEqual(validatePlan(plan), { ok: true, errors: [] });
  assert.equal(song(original).sources.some(({ alias }) => alias === 'Lead'), false);
});

test('Monitor block commands refuse overlaps and Part overruns atomically', () => {
  const original = representativeFixedPoolShow();
  assert.throws(() => applyPlanCommand(original, {
    type: 'addAction', songId: 'twelve-bars', partId: 'open-space',
    action: { id: 'inside', type: 'monitorOn', bar: 2, durationBars: 1, source: 'Guitar' },
  }), (error) => error.code === 'command.monitor_interval_conflict'
    && error.details.conflictingActionId === 'inside');
  assert.throws(() => applyPlanCommand(original, {
    type: 'updateAction', songId: 'twelve-bars', partId: 'open-space',
    actionId: 'guitar-monitor', patch: { durationBars: 5 },
  }), (error) => error.code === 'command.block_out_of_bounds');
  assert.equal(
    original.songs[0].parts.find(({ id }) => id === 'open-space').actions
      .find(({ id }) => id === 'guitar-monitor').durationBars,
    3,
  );
});

// S3d: an Asset block's ▾ switches it between a launch and a one-shot in one
// command; `durationBars: null` in a patch removes the length a point may not carry.
test('updateAction turns a launch into a one-shot and back in one command each', () => {
  const original = representativeFixedPoolShow();
  const drums = (plan) => song(plan).parts.find(({ id }) => id === 'build').actions
    .find(({ id }) => id === 'drums');
  let plan = applyPlanCommand(original, {
    type: 'updateAction', songId: 'twelve-bars', partId: 'build', actionId: 'drums',
    patch: { type: 'triggerOneShot', durationBars: null, quantization: 'beat' },
  });
  assert.equal(drums(plan).type, 'triggerOneShot');
  assert.equal(Object.hasOwn(drums(plan), 'durationBars'), false);
  assert.deepEqual(validatePlan(plan), { ok: true, errors: [] });
  plan = applyPlanCommand(plan, {
    type: 'updateAction', songId: 'twelve-bars', partId: 'build', actionId: 'drums',
    patch: { type: 'launchClip', durationBars: 4, quantization: 'bar' },
  });
  assert.deepEqual(drums(plan), drums(original));
  assert.throws(() => applyPlanCommand(original, {
    type: 'updateAction', songId: 'twelve-bars', partId: 'build', actionId: 'drums',
    patch: { durationBars: null },
  }), (error) => error.code === 'command.block_duration');
});

test('Record creation and action duplication are atomic canonical edits', () => {
  const original = representativeFixedPoolShow();
  let plan = applyPlanCommand(original, {
    type: 'addRecordAction', songId: 'twelve-bars', partId: 'return',
    actionId: 'guitar-c', bar: 2, durationBars: 2, source: 'Guitar',
    loop: 'Guitar C', createLoop: true,
  });
  const guitar = song(plan).sources.find(({ alias }) => alias === 'Guitar');
  const guitarC = song(plan).parts.find(({ id }) => id === 'return').actions
    .find(({ id }) => id === 'guitar-c');
  assert.ok(guitar.loops.includes('Guitar C'));
  assert.deepEqual(guitarC, {
    id: 'guitar-c', type: 'recordLoop', bar: 2, durationBars: 2,
    source: 'Guitar', loop: 'Guitar C',
    // Maintainer, 2026-09-18: a recording warns one bar ahead by default.
    quantization: 'bar', warningBars: 1,
  });

  plan = applyPlanCommand(plan, {
    type: 'duplicateAction', songId: 'twelve-bars', partId: 'return',
    actionId: 'guitar-c', newActionId: 'guitar-c-copy', bar: 3,
  });
  const copy = song(plan).parts.find(({ id }) => id === 'return').actions
    .find(({ id }) => id === 'guitar-c-copy');
  assert.equal(copy.bar, 3);
  assert.equal(copy.loop, 'Guitar C');
  assert.equal(guitarC.bar, 2);
  assert.deepEqual(validatePlan(plan), { ok: true, errors: [] });

  assert.throws(() => applyPlanCommand(original, {
    type: 'addRecordAction', songId: 'twelve-bars', partId: 'return',
    actionId: 'missing-loop', bar: 1, durationBars: 1, source: 'Guitar',
    loop: 'Not Declared', createLoop: false,
  }), (error) => error.code === 'command.loop_missing');
  assert.equal(song(original).sources.find(({ alias }) => alias === 'Guitar').loops
    .includes('Guitar C'), false);

  const finiteAsset = applyPlanCommand(original, {
    type: 'resizeAction', songId: 'twelve-bars', partId: 'build',
    actionId: 'drums', durationBars: 2,
  });
  assert.equal(song(finiteAsset).parts[0].actions.find(({ id }) => id === 'drums').durationBars, 2);
  assert.throws(() => applyPlanCommand(original, {
    type: 'duplicateAction', songId: 'twelve-bars', partId: 'build',
    actionId: 'bass-a', newActionId: 'bass-a-overlap', validateDrop: true,
  }), (error) => error.code === 'command.invalid_drop'
    && error.details.issues.some(({ message }) => message.includes('bass-a')));
});

test('prepared action selection lazily creates and then reuses internal Song references', () => {
  let plan = createStarterShow();
  const songId = plan.songs[0].id;
  const partId = plan.songs[0].parts[0].id;
  plan.rig.sourceBank[0].preparedState = 'Guitar';
  plan = applyPlanCommand(plan, {
    type: 'addPreparedAction', songId, partId,
    preparedSource: { sourceBankId: 'source-audio-1' },
    createLoop: true,
    action: {
      id: 'record-guitar', type: 'recordLoop', bar: 1, durationBars: 2,
      loop: 'Guitar 1',
    },
  });
  plan = applyPlanCommand(plan, {
    type: 'addPreparedAction', songId, partId,
    preparedSource: { sourceBankId: 'source-audio-1' },
    action: {
      id: 'play-guitar', type: 'playLoop', bar: 3, durationBars: 2, loop: 'Guitar 1',
    },
  });
  plan = applyPlanCommand(plan, {
    type: 'addPreparedAction', songId, partId,
    preparedAsset: {
      preparedId: 'asset-audio-1:0', laneId: 'asset-audio-1', slot: 0,
      label: 'Intro Bed', fileIdentity: 'intro.wav:123',
    },
    action: { id: 'intro-bed', type: 'launchClip', bar: 1, durationBars: 4 },
  });
  assert.deepEqual(plan.songs[0].sources, [{
    alias: 'Guitar', type: 'audio', loops: ['Guitar 1'], sourceBankId: 'source-audio-1',
  }]);
  assert.equal(plan.songs[0].parts[0].actions[1].source, 'Guitar');
  assert.equal(plan.songs[0].assets[0].alias, 'Intro Bed');
  assert.equal(plan.songs[0].parts[0].actions[2].asset, 'Intro Bed');
  assert.deepEqual(validatePlan(plan), { ok: true, errors: [] });
});

test('first use materializes MIDI capture defaults on only the selected blank Source Bank', () => {
  let plan = createStarterShow();
  plan = applyPlanCommand(plan, {
    type: 'addSource', songId: 'song-1',
    source: {
      alias: 'Keys', type: 'midi', loops: [], sourceBankId: 'source-midi-2',
    },
  });
  const first = plan.rig.sourceBank.find(({ id }) => id === 'source-midi-1');
  const second = plan.rig.sourceBank.find(({ id }) => id === 'source-midi-2');
  assert.equal(first.captureInputRouting, undefined);
  assert.equal(first.captureInputSubRouting, undefined);
  assert.equal(second.captureInputRouting, 'All Ins');
  assert.equal(second.captureInputSubRouting, 'All Channels');
});

test('idle Source Bank synchronization updates multiple observed input routes atomically', () => {
  const plan = applyPlanCommand(createStarterShow(), {
    type: 'syncSourceBank',
    entries: [
      {
        sourceBankId: 'source-audio-1',
        patch: { captureInputRouting: 'Ext. In', captureInputSubRouting: 'Input 3' },
      },
      {
        sourceBankId: 'source-midi-1',
        patch: { captureInputRouting: 'Push', captureInputSubRouting: 'Channel 1' },
      },
    ],
  });
  assert.deepEqual(plan.rig.sourceBank.filter(({ id }) => (
    id === 'source-audio-1' || id === 'source-midi-1'
  )).map(({ captureInputRouting, captureInputSubRouting }) => ({
    captureInputRouting, captureInputSubRouting,
  })), [
    { captureInputRouting: 'Ext. In', captureInputSubRouting: 'Input 3' },
    { captureInputRouting: 'Push', captureInputSubRouting: 'Channel 1' },
  ]);
});

// S3b: a Play is any whole number of bars inside its Part.
test('Play resize takes any whole bar count up to its Part end', () => {
  let plan = representativeFixedPoolShow();
  plan = applyPlanCommand(plan, {
    type: 'addPlayRegion', songId: 'twelve-bars', partId: 'return',
    actionId: 'guitar-b-finite', source: 'Guitar', loop: 'Guitar B', bar: 1, durationBars: 2,
  });
  const length = (next) => song(next).parts.find(({ id }) => id === 'return').actions
    .find(({ id }) => id === 'guitar-b-finite').durationBars;
  plan = applyPlanCommand(plan, {
    type: 'resizePlayRegion', songId: 'twelve-bars', partId: 'return',
    actionId: 'guitar-b-finite', durationBars: 3,
  });
  assert.equal(length(plan), 3);
  plan = applyPlanCommand(plan, {
    type: 'resizePlayRegion', songId: 'twelve-bars', partId: 'return',
    actionId: 'guitar-b-finite', durationBars: 9,
  });
  assert.equal(length(plan), 4);
  assert.deepEqual(validatePlan(plan), { ok: true, errors: [] });
});

function finitePlayCommandShow({ cycleBars = 4, playBars = 4 } = {}) {
  const show = representativeFixedPoolShow();
  const targetSong = show.songs[0];
  targetSong.sources = [targetSong.sources.find(({ alias }) => alias === 'Guitar')];
  targetSong.assets = [];
  targetSong.parts = [{
    id: 'capture', name: 'Capture', bars: 4,
    actions: [{
      id: 'record', type: 'recordLoop', bar: 1, durationBars: cycleBars,
      source: 'Guitar', loop: 'Guitar A',
    }],
  }, {
    id: 'play', name: 'Play', bars: 4,
    actions: [{
      id: 'play', type: 'playLoop', bar: 1, durationBars: playBars,
      source: 'Guitar', loop: 'Guitar A',
    }],
  }, {
    id: 'tail', name: 'Tail', bars: 4, actions: [],
  }];
  targetSong.arrangement = [
    { partId: 'capture', repeats: 1 },
    { partId: 'play', repeats: 1 },
    { partId: 'tail', repeats: 1 },
  ];
  return normalizePlan(show);
}

test('direct commands refuse a block that would leave its Part, without mutating input', () => {
  const cases = [
    {
      name: 'action update',
      command: {
        type: 'updateAction', songId: 'twelve-bars', partId: 'play', actionId: 'play',
        patch: { durationBars: 5 },
      },
      code: 'command.block_out_of_bounds',
    },
    {
      name: 'action duplicate',
      command: {
        type: 'duplicateAction', songId: 'twelve-bars', partId: 'play', actionId: 'play',
        newActionId: 'play-copy', bar: 2,
      },
      code: 'command.block_out_of_bounds',
    },
    {
      name: 'a loop with no take',
      command: {
        type: 'updateAction', songId: 'twelve-bars', partId: 'play', actionId: 'play',
        patch: { loop: 'Guitar B' },
      },
      code: 'command.play_cycle_unavailable',
    },
  ];
  for (const { name, command, code } of cases) {
    const plan = finitePlayCommandShow();
    const before = serializePlan(plan);
    assert.throws(
      () => applyPlanCommand(plan, command),
      (error) => error instanceof PlanCommandError && error.code === code,
      name,
    );
    assert.equal(serializePlan(plan), before, name);
  }
});

test('Play creation refuses an unavailable take and a block past its Part', () => {
  const base = finitePlayCommandShow();
  base.songs[0].parts[1].actions = [];
  const command = (durationBars = 4, bar = 1) => ({
    type: 'addAction', songId: 'twelve-bars', partId: 'play',
    action: {
      id: 'new-play', type: 'playLoop', bar, durationBars,
      source: 'Guitar', loop: 'Guitar A',
    },
  });
  assert.equal(applyPlanCommand(base, command(3)).songs[0].parts[1].actions[0].durationBars, 3);

  const missing = structuredClone(base);
  missing.songs[0].parts[0].actions = [];
  assert.throws(
    () => applyPlanCommand(missing, command()),
    (error) => error.code === 'command.play_cycle_unavailable',
  );

  // Two take lengths are the compiler's loop.length_conflict, not a refusal here.
  const conflict = structuredClone(base);
  conflict.songs[0].parts[0].actions.push({
    id: 'record-again', type: 'recordLoop', bar: 3, durationBars: 2,
    source: 'Guitar', loop: 'Guitar A',
  });
  assert.equal(applyPlanCommand(conflict, command()).songs[0].parts[1].actions[0].durationBars, 4);

  const crossing = structuredClone(base);
  crossing.songs[0].parts[1].bars = 2;
  assert.throws(
    () => applyPlanCommand(crossing, command(4, 1)),
    (error) => error.code === 'command.block_out_of_bounds'
      && error.message === 'new-play must end inside its Part (bar 2)',
  );
});

function addModePlay(plan, durationMode, { partId = 'play', bar = 1, id = 'mode-play' } = {}) {
  return applyPlanCommand(plan, {
    type: 'addAction', songId: 'twelve-bars', partId,
    action: {
      id, type: 'playLoop', bar, durationMode,
      source: 'Guitar', loop: 'Guitar A',
    },
  });
}

test('durationMode is a command convenience: default and max resolve to bars, nothing else is accepted', () => {
  const plan = finitePlayCommandShow();
  assert.throws(() => applyPlanCommand(plan, {
    type: 'updateAction', songId: 'twelve-bars', partId: 'play', actionId: 'play',
    patch: { durationBars: 4, durationMode: 'max' },
  }), (error) => error.code === 'command.play_duration_exclusive');
  assert.throws(() => applyPlanCommand(plan, {
    type: 'updateAction', songId: 'twelve-bars', partId: 'capture', actionId: 'record',
    patch: { durationMode: 'max' },
  }), (error) => error.code === 'command.play_duration_mode');
  for (const retired of ['section', 'open']) {
    assert.throws(() => applyPlanCommand(plan, {
      type: 'updateAction', songId: 'twelve-bars', partId: 'play', actionId: 'play',
      patch: { durationMode: retired },
    }), (error) => error.code === 'command.play_duration_mode', retired);
  }
  const updated = applyPlanCommand(plan, {
    type: 'updateAction', songId: 'twelve-bars', partId: 'play', actionId: 'play',
    patch: { durationMode: 'max' },
  }).songs[0].parts[1].actions[0];
  assert.equal(updated.durationBars, 4);
  assert.equal('durationMode' in updated, false);
});

test('default Play is one capture cycle, or what fits before the Part ends', () => {
  const twoBar = finitePlayCommandShow({ cycleBars: 2, playBars: 2 });
  twoBar.songs[0].parts[1].actions = [];
  const cycle = addModePlay(twoBar, 'default', { bar: 1 }).songs[0].parts[1].actions[0];
  assert.equal(cycle.durationBars, 2);
  assert.equal('durationMode' in cycle, false);

  const fourBar = finitePlayCommandShow();
  fourBar.songs[0].parts[1].actions = [];
  const fits = addModePlay(fourBar, 'default', { bar: 3 }).songs[0].parts[1].actions[0];
  assert.equal(fits.durationBars, 2);
});

test('Max resolves once to the rest of the Part and stays that length', () => {
  const plan = finitePlayCommandShow();
  plan.songs[0].parts[1].actions = [];
  const max = addModePlay(plan, 'max', { bar: 2 });
  const action = max.songs[0].parts[1].actions[0];
  assert.equal(action.durationBars, 3);
  assert.equal('durationMode' in action, false);
  max.songs[0].parts[1].bars = 8;
  assert.equal(action.durationBars, 3, 'later edits do not make a persisted Max grow');
});

test('editor analysis exposes capacity, capture-once semantics, and only mutable Reset slots', () => {
  const history = new PlanHistory(applyPlanCommand(representativeFixedPoolShow(), {
    type: 'setPartRepeat', songId: 'twelve-bars', partId: 'build', repeats: 2,
  }));
  const { analysis } = history.state();
  assert.equal(analysis.schemaVersion, 2);
  assert.equal(analysis.rigId, 'standard-4a6m');
  assert.equal(analysis.capacity.ok, true);
  assert.deepEqual(analysis.issues, []);
  assert.equal(analysis.captures.length, 4);
  assert.ok(analysis.captures.every(({ captureOnce }) => captureOnce));
  assert.equal(analysis.captures.find(({ actionId }) => actionId === 'bass-a').partRepeats, 2);
  assert.equal(analysis.partStates.filter(({ partId }) => partId === 'build').length, 2);
  assert.deepEqual(
    analysis.partStates.find(({ partId, occurrence }) => partId === 'open-space' && occurrence === 1)
      .entryState.sources.Guitar.playing,
    ['Guitar A'],
  );
  const [layout] = analysis.songLayouts;
  assert.equal(layout.totalBars, 16);
  assert.equal(layout.occurrences.length, 4);
  assert.deepEqual(
    Object.fromEntries([
      'partId', 'partName', 'occurrence', 'startBar', 'endBar', 'derivedRepeat', 'capturesSkipped',
    ].map((key) => [key, layout.occurrences[1][key]])),
    {
      partId: 'build', partName: 'Build', occurrence: 2,
      startBar: 5, endBar: 9, derivedRepeat: true, capturesSkipped: 3,
    },
  );
  assert.equal(layout.occurrences[1].events.some(({ kind }) => kind === 'recordLoop'), false);
  assert.ok(layout.occurrences[1].events.some(({ kind }) => kind === 'launchClip'));
  assert.deepEqual(layout.holds, []);
  assert.equal(analysis.mutableSlots.length, 7);
  assert.ok(analysis.mutableSlots.every((slot) => /^ARR-L[1-4]-(Audio|MIDI)$/u.test(slot.trackAlias)));
  assert.equal(analysis.mutableSlots.some((slot) => slot.asset), false);
  assert.equal(analysis.mutableSlots.some(({ trackAlias }) => trackAlias.includes('Asset')), false);
});

test('editor analysis names the compatible lane required by an over-capacity song', () => {
  const show = representativeFixedPoolShow();
  const guitar = show.songs[0].sources.find(({ alias }) => alias === 'Guitar');
  for (let index = 2; index <= 5; index += 1) {
    show.songs[0].sources.push({
      ...structuredClone(guitar),
      alias: `Guitar ${index}`,
      loops: [`Guitar ${index} A`, `Guitar ${index} B`],
    });
  }
  const { analysis } = new PlanHistory(show).state();
  assert.equal(analysis.capacity.ok, false);
  assert.ok(analysis.issues.some(({ code }) => code === 'lane.exhausted'));
  assert.match(analysis.issues.find(({ code }) => code === 'lane.exhausted').message, /requires 1 compatible audio lane; 0 available/u);
  assert.deepEqual(analysis.mutableSlots, []);
});

// P6: Sources, Loops and Clips share one set of names, but the editor shows a
// Loop as a child of its Source — so naming a Source "Bass" and its Loop
// "Bass" is the obvious thing to try, and the refusal used to name the wrong
// kind of thing entirely.
test('a refused rename names what actually holds the name', () => {
  const plan = representativeFixedPoolShow();
  const song = plan.songs[0];
  const source = song.sources[0];
  const loop = source.loops[0];

  assert.throws(
    () => applyPlanCommand(plan, {
      type: 'renameSource', songId: song.id, source: source.alias, alias: loop,
    }),
    (error) => error instanceof PlanCommandError
      && error.code === 'command.source_duplicate'
      && /already used by a Loop on/u.test(error.message)
      && /share one set of names/u.test(error.message),
  );

  const other = song.sources[1] ?? null;
  if (other) {
    assert.throws(
      () => applyPlanCommand(plan, {
        type: 'renameSourceLoop', songId: song.id, source: source.alias, loop, name: other.alias,
      }),
      (error) => error instanceof PlanCommandError
        && error.code === 'command.loop_duplicate'
        && /already used by a Source/u.test(error.message),
    );
  }
});

// S2c: the per-Song sound is a chain name on a MIDI Source; blank means
// "leave the Rack alone" and removes the field rather than storing ''.
test('setSourceSound stores a chain name on a MIDI Source and blank clears it', () => {
  let plan = representativeFixedPoolShow();
  plan = applyPlanCommand(plan, {
    type: 'setSourceSound', songId: 'twelve-bars', source: 'Bass', sound: ' Pad ',
  });
  assert.equal(song(plan).sources[0].sound, 'Pad');
  assert.deepEqual(validatePlan(plan).errors, []);
  plan = applyPlanCommand(plan, {
    type: 'setSourceSound', songId: 'twelve-bars', source: 'Bass', sound: '',
  });
  assert.equal(Object.hasOwn(song(plan).sources[0], 'sound'), false);
  assert.throws(() => applyPlanCommand(plan, {
    type: 'setSourceSound', songId: 'twelve-bars', source: 'Guitar', sound: 'Pad',
  }), (error) => error instanceof PlanCommandError && error.code === 'command.source_type');
});

// S2d: a key per Song, overridable per Part. Null clears (the field is
// removed, never stored empty); a root or scale Live does not name is refused.
test('setSongKey and setPartKey store a Root Scale pair Live names and null clears it', () => {
  let plan = representativeFixedPoolShow();
  plan = applyPlanCommand(plan, {
    type: 'setSongKey', songId: 'twelve-bars', key: { root: 'A', scale: 'Minor Pentatonic' },
  });
  assert.deepEqual(song(plan).key, { root: 'A', scale: 'Minor Pentatonic' });
  plan = applyPlanCommand(plan, {
    type: 'setPartKey', songId: 'twelve-bars', partId: 'build', key: { root: 'D', scale: 'Dorian' },
  });
  assert.deepEqual(song(plan).parts[0].key, { root: 'D', scale: 'Dorian' });
  assert.deepEqual(validatePlan(plan).errors, []);

  assert.throws(() => applyPlanCommand(plan, {
    type: 'setSongKey', songId: 'twelve-bars', key: { root: 'Db', scale: 'Major' },
  }), (error) => error instanceof PlanCommandError && error.code === 'command.value' && error.details.field === 'root');
  assert.throws(() => applyPlanCommand(plan, {
    type: 'setPartKey', songId: 'twelve-bars', partId: 'build', key: { root: 'D', scale: 'Blues' },
  }), (error) => error instanceof PlanCommandError && error.code === 'command.value' && error.details.field === 'scale');

  plan = applyPlanCommand(plan, { type: 'setSongKey', songId: 'twelve-bars', key: null });
  assert.equal(Object.hasOwn(song(plan), 'key'), false);
  plan = applyPlanCommand(plan, { type: 'setPartKey', songId: 'twelve-bars', partId: 'build', key: null });
  assert.equal(Object.hasOwn(song(plan).parts[0], 'key'), false);
});

// S3b: everything is limited to its Part, so shortening a Part clips the
// blocks that cross its new end and refuses one that would start past it.
function s3bShow(actions) {
  const show = representativeFixedPoolShow();
  const target = show.songs[0];
  target.parts = [{ id: 'only', name: 'Only', bars: 8, actions }];
  target.arrangement = [{ partId: 'only', repeats: 1 }];
  return normalizePlan(show);
}

test('S3b: setPartDuration clips a block that crosses the new end', () => {
  const plan = s3bShow([
    { id: 'rec', type: 'recordLoop', bar: 1, durationBars: 1, source: 'Guitar', loop: 'Guitar A' },
    { id: 'play', type: 'playLoop', bar: 2, durationBars: 6, source: 'Guitar', loop: 'Guitar A' },
    { id: 'monitor', type: 'monitorOn', bar: 3, durationBars: 6, source: 'Guitar' },
    { id: 'long-rec', type: 'recordLoop', bar: 3, durationBars: 4, source: 'Bass', loop: 'Bass A' },
  ]);
  const next = applyPlanCommand(plan, {
    type: 'setPartDuration', songId: 'twelve-bars', partId: 'only', bars: 5,
  });
  const actions = Object.fromEntries(song(next).parts[0].actions.map((action) => [action.id, action]));
  assert.equal(song(next).parts[0].bars, 5);
  assert.equal(actions.play.durationBars, 4);
  assert.equal(actions.monitor.durationBars, 3);
  assert.equal(actions.rec.durationBars, 1);
  // A REC keeps a length it can record: the longest of 1, 2, 4 that fits.
  assert.equal(actions['long-rec'].durationBars, 2);
  assert.deepEqual(validatePlan(next), { ok: true, errors: [] });
});

test('S3b: setPartDuration refuses a block that would start past the new end, by name', () => {
  const plan = s3bShow([
    { id: 'rec', type: 'recordLoop', bar: 1, durationBars: 1, source: 'Guitar', loop: 'Guitar A' },
    { id: 'late-play', type: 'playLoop', bar: 6, durationBars: 2, source: 'Guitar', loop: 'Guitar A' },
  ]);
  assert.throws(() => applyPlanCommand(plan, {
    type: 'setPartDuration', songId: 'twelve-bars', partId: 'only', bars: 5,
  }), (error) => (
    error instanceof PlanCommandError
    && error.code === 'command.part_shrink_orphans'
    && error.details.actionId === 'late-play'
    && error.message.includes('late-play')
  ));
});

test('S3b: renameSource rewrites automation targets authored by the Source alias', () => {
  const plan = s3bShow([
    { id: 'send', type: 'setParam', bar: 1, target: 'Guitar/send/Reverb', value: 0.5, row: 0 },
    { id: 'song', type: 'setParam', bar: 2, target: 'Song Volume', value: 0.5, row: 1 },
  ]);
  const next = applyPlanCommand(plan, {
    type: 'renameSource', songId: 'twelve-bars', source: 'Guitar', alias: 'Lead',
  });
  const targets = song(next).parts[0].actions.map(({ target }) => target);
  assert.deepEqual(targets, ['Lead/send/Reverb', 'Song Volume']);
});

// S3e: a drop names only what Live read. The runtime passes the targets it
// read after prepare (`automationTargets`, keyed `Main` and by Source Bank
// id); a send or macro the snapshot lacks is refused at the drop, in words.
const guitarTargets = {
  Main: { track: 'Main', volume: { target: 'Main/volume', value: 0.85 } },
  'source-audio-1': {
    track: 'ARR-Src-A1',
    volume: { target: 'ARR-Src-A1/volume', value: 0.85 },
    pan: { target: 'ARR-Src-A1/pan', value: 0 },
    sends: [{ name: 'Reverb', target: 'ARR-Src-A1/send/Reverb', value: 0 }],
    macros: [{ name: 'Drive', target: 'ARR-Src-A1/macro/Drive', value: 0 }],
  },
};
const dropSet = (target, row = 0) => ({
  type: 'addAction', songId: 'twelve-bars', partId: 'only', validateDrop: true,
  action: { id: 'set', type: 'setParam', bar: 2, target, value: 0.5, row },
});

test('S3e: a drop naming a missing send or macro is refused in words', () => {
  const plan = s3bShow([]);
  const refused = (command, context, words) => assert.throws(
    () => applyPlanCommand(plan, command, context),
    (error) => error instanceof PlanCommandError
      && error.code === 'command.invalid_drop'
      && error.message.includes(words),
  );
  const context = { automationTargets: guitarTargets };
  refused(dropSet('Guitar/macro/Cutoff'), context, 'Guitar has no macro Cutoff');
  refused(dropSet('Guitar/send/Verb'), context, 'the Set has no return named Verb');
  const set = (next) => song(next).parts[0].actions.find(({ id }) => id === 'set');
  assert.equal(set(applyPlanCommand(plan, dropSet('Guitar/send/Reverb'), context)).target, 'Guitar/send/Reverb');
  assert.equal(set(applyPlanCommand(plan, dropSet('Guitar/macro/Drive'), context)).target, 'Guitar/macro/Drive');
  // A Source whose track Live did not read is refused the same way.
  refused(dropSet('Bass/send/Reverb'), context, 'Bass was not read from Live yet');
  // A target changed from the ▾ is checked like a drop.
  const placed = applyPlanCommand(plan, dropSet('Guitar/volume'), context);
  assert.throws(() => applyPlanCommand(placed, {
    type: 'updateAction', songId: 'twelve-bars', partId: 'only', actionId: 'set',
    patch: { target: 'Guitar/send/Verb' }, validateDrop: true,
  }, context), /the Set has no return named Verb/u);
});

test('S3e: before a prepare, volume and pan are accepted and sends and macros wait for Preflight', () => {
  const plan = s3bShow([]);
  const context = { automationTargets: null };
  for (const target of ['Guitar/volume', 'Guitar/pan', 'Main/volume', 'Song Bus/volume']) {
    const next = applyPlanCommand(plan, dropSet(target), context);
    assert.equal(song(next).parts[0].actions[0].target, target);
  }
  assert.throws(
    () => applyPlanCommand(plan, dropSet('Guitar/send/Reverb'), context),
    (error) => error.code === 'command.invalid_drop' && /not read from Live yet — Preflight/u.test(error.message),
  );
  // Without a context (offline tools, fixtures) nothing is checked.
  assert.equal(song(applyPlanCommand(plan, dropSet('Guitar/send/Reverb'))).parts[0].actions[0].target, 'Guitar/send/Reverb');
});

test('S3e: an automation block keeps its row through addAction and the history', () => {
  const history = new PlanHistory(s3bShow([]));
  history.execute(dropSet('Guitar/volume', 2), { automationTargets: guitarTargets });
  assert.equal(song(history.snapshot()).parts[0].actions[0].row, 2);
  assert.throws(
    () => history.execute({ ...dropSet('Guitar/send/Verb', 1), action: { ...dropSet('Guitar/send/Verb', 1).action, id: 'set-2' } }, { automationTargets: guitarTargets }),
    /the Set has no return named Verb/u,
  );
});

// K4: the per-Song variation is an index on any Source; null or '' clears it
// (the field is removed, never stored empty); anything but a non-negative
// integer is refused.
test('setSourceVariation stores an index on any Source and blank clears it', () => {
  let plan = representativeFixedPoolShow();
  plan = applyPlanCommand(plan, {
    type: 'setSourceVariation', songId: 'twelve-bars', source: 'Bass', variation: 1,
  });
  assert.equal(song(plan).sources[0].variation, 1);
  plan = applyPlanCommand(plan, {
    type: 'setSourceVariation', songId: 'twelve-bars', source: 'Guitar', variation: 0,
  });
  assert.equal(song(plan).sources.find(({ alias }) => alias === 'Guitar').variation, 0);
  assert.deepEqual(validatePlan(plan).errors, []);
  for (const blank of [null, '', undefined]) {
    const cleared = applyPlanCommand(plan, {
      type: 'setSourceVariation', songId: 'twelve-bars', source: 'Bass', variation: blank,
    });
    assert.equal(Object.hasOwn(song(cleared).sources[0], 'variation'), false);
  }
  for (const variation of [-1, 2.5, '3', {}]) {
    assert.throws(() => applyPlanCommand(plan, {
      type: 'setSourceVariation', songId: 'twelve-bars', source: 'Bass', variation,
    }), (error) => error instanceof PlanCommandError && error.code === 'command.value');
  }
});

// Series TV: the inspector patches `transpose` through updateAction; null clears it.
test('Series TV: updateAction sets a transpose on a MIDI PLAY and null clears it', () => {
  let plan = representativeFixedPoolShow();
  const where = { type: 'updateAction', songId: 'twelve-bars', partId: 'build', actionId: 'bass-a-play' };
  plan = applyPlanCommand(plan, { ...where, patch: { transpose: { unit: 'semitones', amount: 7 } } });
  const play = () => song(plan).parts[0].actions.find(({ id }) => id === 'bass-a-play');
  assert.deepEqual(play().transpose, { unit: 'semitones', amount: 7 });
  assert.deepEqual(validatePlan(plan).errors, []);
  plan = applyPlanCommand(plan, { ...where, patch: { transpose: { unit: 'degrees', amount: -3 } } });
  assert.deepEqual(play().transpose, { unit: 'degrees', amount: -3 });
  // No key in force yet: the plan says so, on the chip, and the command still lands.
  assert.deepEqual(validatePlan(plan).errors.map(({ code }) => code), ['transpose.no_key']);
  plan = applyPlanCommand(plan, { type: 'setSongKey', songId: 'twelve-bars', key: { root: 'A', scale: 'Minor' } });
  assert.deepEqual(validatePlan(plan).errors, []);
  plan = applyPlanCommand(plan, { ...where, patch: { transpose: null } });
  assert.equal(Object.hasOwn(play(), 'transpose'), false);
  assert.deepEqual(validatePlan(plan).errors, []);

  const refused = (patch, actionId = 'bass-a-play') => assert.throws(
    () => applyPlanCommand(plan, { ...where, actionId, patch }),
    (error) => error instanceof PlanCommandError && error.code === 'command.transpose',
  );
  refused({ transpose: { unit: 'semitones', amount: 0 } });
  refused({ transpose: { unit: 'steps', amount: 2 } });
  refused({ transpose: 'up' });
  refused({ transpose: { unit: 'semitones', amount: 7 } }, 'bass-a');
  refused({ transpose: { unit: 'semitones', amount: 7 } }, 'guitar-a-play');
});

// Three Songs sharing one drum loop Asset, the way the maintainer duplicates a Song.
function threeSongsSharingAnAsset() {
  let plan = applyPlanCommand(createStarterShow(), {
    type: 'addAsset', songId: 'song-1',
    asset: {
      alias: 'Lupe', kind: 'clip', quantization: 'bar', laneId: 'asset-audio-1', slot: 0,
      preparedId: 'asset-audio-1:0', label: 'Lupe_RideGrv01_86bpm',
      fileIdentity: '/Users/performer/Loops/Lupe_RideGrv01_86bpm.wav',
    },
  });
  plan = structuredClone(plan);
  for (const index of [2, 3]) {
    const copy = structuredClone(plan.songs[0]);
    copy.id = `song-${index}`;
    copy.name = `Song ${index}`;
    copy.parts = copy.parts.map((part) => ({
      ...part,
      id: `${part.id}-${index}`,
      actions: part.actions.map((action) => ({ ...action, id: `${action.id}-${index}` })),
    }));
    copy.arrangement = copy.arrangement.map((entry) => ({ ...entry, partId: `${entry.partId}-${index}` }));
    plan.songs.push(copy);
  }
  return normalizePlan(plan);
}

// A3 (maintainer, 2026-09-22): "remapping should happen across all Songs and not
// need one at a time."
test('a Set-wide remap moves every Song\'s copy of the Asset in one command', () => {
  const plan = applyPlanCommand(threeSongsSharingAnAsset(), {
    type: 'setAssetAssignment', songId: 'song-2', asset: 'Lupe', scope: 'set',
    laneId: 'asset-audio-2', slot: 1, preparedId: 'asset-audio-2:1',
    label: 'FeelTight_Linear06Fill_110bpm', fileIdentity: '/Volumes/X/FeelTight.wav',
  });
  assert.deepEqual(plan.songs.map(({ assets }) => assets[0].preparedId), [
    'asset-audio-2:1', 'asset-audio-2:1', 'asset-audio-2:1',
  ]);
  assert.deepEqual(plan.songs.map(({ assets }) => assets[0].fileIdentity), [
    '/Volumes/X/FeelTight.wav', '/Volumes/X/FeelTight.wav', '/Volumes/X/FeelTight.wav',
  ]);
  assert.equal(validatePlan(plan).ok, true);

  const onlyOne = applyPlanCommand(threeSongsSharingAnAsset(), {
    type: 'setAssetAssignment', songId: 'song-2', asset: 'Lupe',
    laneId: 'asset-audio-2', slot: 1, preparedId: 'asset-audio-2:1', label: 'FeelTight',
  });
  assert.deepEqual(onlyOne.songs.map(({ assets }) => assets[0].preparedId), [
    'asset-audio-1:0', 'asset-audio-2:1', 'asset-audio-1:0',
  ]);
});

// A4 (maintainer, 2026-09-22): a new clip in a prepared slot is what every Song
// bound to that slot plays; the Asset keeps its name.
test('synchronized Asset media follows the slot in every Song bound to it', () => {
  const plan = applyPlanCommand(threeSongsSharingAnAsset(), {
    type: 'syncAssetMedia',
    entries: [{
      preparedId: 'asset-audio-1:0',
      label: 'FeelTight_Linear06Fill_110bpm',
      fileIdentity: '/Volumes/Samples B/Samples/FeelTight_Linear06Fill_110bpm.wav',
    }],
  });
  for (const song of plan.songs) {
    assert.equal(song.assets[0].alias, 'Lupe');
    assert.equal(song.assets[0].label, 'FeelTight_Linear06Fill_110bpm');
    assert.equal(song.assets[0].fileIdentity, '/Volumes/Samples B/Samples/FeelTight_Linear06Fill_110bpm.wav');
  }
  const unsupported = applyPlanCommand(plan, {
    type: 'syncAssetMedia',
    entries: [{ preparedId: 'asset-audio-1:0', label: 'Crash', fileIdentity: null }],
  });
  assert.equal(unsupported.songs[0].assets[0].fileIdentity, undefined);
});
