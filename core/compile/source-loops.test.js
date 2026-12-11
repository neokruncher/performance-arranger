import assert from 'node:assert/strict';
import test from 'node:test';
import { representativeFixedPoolShow } from '../fixtures/representative-12-bars.js';
import { normalizePlan } from '../model/normalize.js';
import { validatePlan } from '../model/schema.js';
import { planRigFromProfile } from '../model/migrate.js';
import { STANDARD_RIG_PROFILE } from '../setup/rig-profile.js';
import { compileSong } from './compile.js';

function planWith({ sources, parts }) {
  return normalizePlan({
    schemaVersion: 2,
    name: 'Source loop contract',
    rig: planRigFromProfile(STANDARD_RIG_PROFILE),
    songs: [{
      id: 'song',
      name: 'Song',
      bpm: 120,
      timeSig: { num: 4, den: 4 },
      sources,
      assets: [],
      parts,
      arrangement: parts.map(({ id }) => ({ partId: id, repeats: 1 })),
      transition: { mode: 'wait' },
    }],
  });
}

function record(id, bar, source, loop, durationBars) {
  return { id, type: 'recordLoop', bar, durationBars, source, loop };
}

function play(id, bar, source, loop, durationBars) {
  return {
    id,
    type: 'playLoop',
    bar,
    source,
    loop,
    ...(durationBars === undefined ? {} : { durationBars }),
  };
}

test('one Source alternates named variations on one automatically assigned lane', () => {
  const show = representativeFixedPoolShow();
  const compiled = compileSong(show.songs[0], { schemaVersion: 2, rig: show.rig });
  assert.deepEqual(compiled.errors, []);
  assert.deepEqual(compiled.sourceBindings.Guitar.laneIds, ['loop-audio-1']);
  assert.deepEqual(compiled.laneMap.Guitar, {
    'Guitar A': { laneId: 'loop-audio-1', slot: 0 },
    'Guitar B': { laneId: 'loop-audio-1', slot: 1 },
  });
  assert.deepEqual(compiled.slotBank.rerecordSlots.find(({ source }) => source === 'Guitar'), {
    source: 'Guitar', laneId: 'loop-audio-1', slot: 2,
  });
});

// S3b: a Play is any whole number of bars inside its Part; its end is a
// bar-quantized stop, whatever the take's length.
test('a two-bar loop plays any whole bar count and stops at its block end', () => {
  const make = (durationBars) => planWith({
    sources: [{ alias: 'Bass', type: 'midi', sourceBankId: 'source-midi-1', loops: ['Bass A'] }],
    parts: [{
      id: 'part', name: 'Part', bars: 10,
      actions: [
        record('record', 1, 'Bass', 'Bass A', 2),
        play('play', 3, 'Bass', 'Bass A', durationBars),
      ],
    }],
  });
  for (const duration of [1, 2, 3, 6]) {
    const show = make(duration);
    assert.deepEqual(validatePlan(show), { ok: true, errors: [] });
    const compiled = compileSong(show.songs[0], { schemaVersion: 2, rig: show.rig });
    assert.deepEqual(compiled.errors, []);
    const stop = compiled.parts.flatMap(({ events }) => events).find(({ synthetic }) => (
      synthetic === 'finitePlaybackStop'
    ));
    assert.equal(stop.songBar, 3 + duration);
    assert.equal(stop.loop, 'Bass A');
  }

  const outOfBounds = make(10);
  assert.ok(validatePlan(outOfBounds).errors.some(({ code }) => code === 'action.out_of_bounds'));
});

test('missing and conflicting capture geometry retain their specific compiler issues', () => {
  const missing = planWith({
    sources: [{ alias: 'Bass', type: 'midi', sourceBankId: 'source-midi-1', loops: ['Bass A'] }],
    parts: [{
      id: 'part', name: 'Part', bars: 4,
      actions: [play('play', 1, 'Bass', 'Bass A', 2)],
    }],
  });
  assert.ok(compileSong(missing.songs[0], { schemaVersion: 2, rig: missing.rig })
    .errors.some(({ code }) => code === 'loop.play_before_record'));

  const conflict = planWith({
    sources: [{ alias: 'Bass', type: 'midi', sourceBankId: 'source-midi-1', loops: ['Bass A'] }],
    parts: [{
      id: 'part', name: 'Part', bars: 10,
      actions: [
        record('record-2', 1, 'Bass', 'Bass A', 2),
        record('record-4', 3, 'Bass', 'Bass A', 4),
        play('play', 7, 'Bass', 'Bass A', 4),
      ],
    }],
  });
  const codes = compileSong(conflict.songs[0], {
    schemaVersion: 2, rig: conflict.rig,
  }).errors.map(({ code }) => code);
  assert.ok(codes.includes('loop.length_conflict'));
});

// S3b: nothing is open-ended. A Play carries across a Part boundary only as
// a block in the next Part that touches it (the join rule).
test('a Play carries across Part boundaries only through touching blocks', () => {
  const show = planWith({
    sources: [{ alias: 'Bass', type: 'midi', sourceBankId: 'source-midi-1', loops: ['Bass A'] }],
    parts: [
      {
        id: 'first', name: 'First', bars: 2,
        actions: [record('record', 1, 'Bass', 'Bass A', 1), play('play', 2, 'Bass', 'Bass A', 1)],
      },
      { id: 'middle', name: 'Middle', bars: 2, actions: [play('carry', 1, 'Bass', 'Bass A', 2)] },
      { id: 'last', name: 'Last', bars: 2, actions: [play('tail', 1, 'Bass', 'Bass A', 1)] },
    ],
  });
  const compiled = compileSong(show.songs[0], { schemaVersion: 2, rig: show.rig });
  assert.deepEqual(compiled.errors, []);
  assert.deepEqual(compiled.parts[0].exitState.sources.Bass.playing, ['Bass A']);
  assert.deepEqual(compiled.parts[1].entryState.sources.Bass.playing, ['Bass A']);
  assert.deepEqual(compiled.parts[1].exitState.sources.Bass.playing, ['Bass A']);
  assert.deepEqual(compiled.parts[2].exitState.sources.Bass.playing, []);
  assert.deepEqual(
    compiled.parts.flatMap(({ events }) => events).filter(({ kind }) => kind === 'stopLoop')
      .map(({ songBar }) => songBar),
    [6],
  );
});

test('same-Source explicit Record/Play overlap reports both action ids', () => {
  const show = planWith({
    sources: [{ alias: 'Guitar', type: 'audio', sourceBankId: 'source-audio-1', loops: ['A', 'B'] }],
    parts: [{
      id: 'part', name: 'Part', bars: 6,
      actions: [record('record-a', 1, 'Guitar', 'A', 1), play('play-a', 2, 'Guitar', 'A', 4), record('record-b', 4, 'Guitar', 'B', 1)],
    }],
  });
  const compiled = compileSong(show.songs[0], { schemaVersion: 2, rig: show.rig });
  const overlap = compiled.errors.find(({ code }) => code === 'source.interval_overlap');
  assert.deepEqual(overlap.details.actionIds, ['play-a', 'record-b']);
});

test('two logical Sources can overlap on two lanes while sharing one prepared bank', () => {
  const show = planWith({
    sources: [
      { alias: 'Guitar 1', type: 'audio', sourceBankId: 'source-audio-1', loops: ['Guitar A'] },
      { alias: 'Guitar 2', type: 'audio', sourceBankId: 'source-audio-1', loops: ['Guitar B'] },
    ],
    parts: [{
      id: 'part', name: 'Part', bars: 4,
      actions: [
        record('record-a', 1, 'Guitar 1', 'Guitar A', 1),
        play('play-a', 2, 'Guitar 1', 'Guitar A', 3),
        record('record-b', 2, 'Guitar 2', 'Guitar B', 1),
        play('play-b', 3, 'Guitar 2', 'Guitar B', 2),
      ],
    }],
  });
  assert.deepEqual(validatePlan(show), { ok: true, errors: [] });
  const compiled = compileSong(show.songs[0], { schemaVersion: 2, rig: show.rig });
  assert.deepEqual(compiled.errors, []);
  assert.deepEqual(compiled.sourceBindings['Guitar 1'].laneIds, ['loop-audio-1']);
  assert.deepEqual(compiled.sourceBindings['Guitar 2'].laneIds, ['loop-audio-2']);
});

test('automatic typed allocation is deterministic and reports actionable exhaustion', () => {
  const show = planWith({
    sources: [
      { alias: 'Audio 1', type: 'audio', sourceBankId: 'source-audio-1', loops: ['A1'] },
      { alias: 'MIDI 1', type: 'midi', sourceBankId: 'source-midi-1', loops: ['M1'] },
      { alias: 'Audio 2', type: 'audio', sourceBankId: 'source-audio-2', loops: ['A2'] },
    ],
    parts: [{ id: 'part', name: 'Part', bars: 1, actions: [] }],
  });
  const first = compileSong(show.songs[0], { schemaVersion: 2, rig: show.rig });
  const second = compileSong(show.songs[0], { schemaVersion: 2, rig: show.rig });
  assert.deepEqual(first.sourceBindings, second.sourceBindings);
  assert.deepEqual(first.sourceBindings, {
    'Audio 1': { sourceBankId: 'source-audio-1', laneIds: ['loop-audio-1'] },
    'MIDI 1': { sourceBankId: 'source-midi-1', laneIds: ['loop-midi-1'] },
    'Audio 2': { sourceBankId: 'source-audio-2', laneIds: ['loop-audio-2'] },
  });

  show.rig.loopLanes = show.rig.loopLanes.filter(({ id }) => id === 'loop-audio-1');
  const exhausted = compileSong(show.songs[0], { schemaVersion: 2, rig: show.rig });
  const errors = exhausted.errors.filter(({ code }) => code === 'lane.exhausted')
    .toSorted((left, right) => left.details.source.localeCompare(right.details.source));
  assert.equal(errors.length, 2);
  assert.deepEqual(errors[0].details, {
    source: 'Audio 2', type: 'audio', required: 1, available: 0,
  });
  assert.deepEqual(errors[1].details, {
    source: 'MIDI 1', type: 'midi', required: 1, available: 0,
  });
});
