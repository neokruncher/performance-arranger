import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { planRigFromProfile } from '../model/migrate.js';
import { normalizePlan } from '../model/normalize.js';
import { validatePlan } from '../model/schema.js';
import { assessShowRigCapacity, STANDARD_RIG_PROFILE } from '../setup/rig-profile.js';
import { compileSong } from './compile.js';
import { buildLoopIntervals, intervalsOverlap, MAX_VOICES_PER_SOURCE } from './voices.js';

const fixtureDirectory = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  'fixtures',
);

async function loadJson(relativePath) {
  return JSON.parse(await readFile(path.join(fixtureDirectory, relativePath), 'utf8'));
}

function seededRandom(seed) {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 0x1_0000_0000;
  };
}

function generatedShow(seed) {
  const random = seededRandom(seed);
  const loopCount = 1 + Math.floor(random() * 8);
  const loops = Array.from({ length: loopCount }, (_, index) => `Loop ${index + 1}`);
  const basePlayBar = loopCount + 1;
  const bars = loopCount + 10;
  const actions = [];
  loops.forEach((loop, index) => {
    actions.push({
      id: `record-${index + 1}`,
      type: 'recordLoop',
      bar: index + 1,
      durationBars: 1,
      source: 'Source',
      loop,
    });
  });
  loops.forEach((loop, index) => {
    const start = basePlayBar + Math.floor(random() * 4);
    const duration = 1 + Math.floor(random() * 4);
    actions.push({
      id: `play-${index + 1}`,
      type: 'playLoop',
      bar: start,
      durationBars: duration,
      source: 'Source',
      loop,
    });
  });
  if (seed % 7 === 0) {
    actions.push({
      id: 'rerecord-1',
      type: 'recordLoop',
      bar: loopCount + 7,
      durationBars: 1,
      source: 'Source',
      loop: loops[0],
    });
  }
  return normalizePlan({
    schemaVersion: 1,
    name: `Generated ${seed}`,
    songs: [{
      id: `generated-${seed}`,
      name: `Generated ${seed}`,
      bpm: 80 + Math.floor(random() * 80),
      timeSig: seed % 2 === 0 ? { num: 7, den: 8 } : { num: 5, den: 4 },
      sources: [{ alias: 'Source', type: seed % 3 === 0 ? 'midi' : 'audio', loops }],
      assets: [],
      parts: [{ id: 'part', name: 'Part', bars, actions }],
      arrangement: ['part'],
      transition: { mode: 'wait' },
    }],
  });
}

function assertAssignmentsDoNotOverlap(compiled) {
  const events = compiled.parts.flatMap((part) => part.events);
  const intervals = buildLoopIntervals(events, compiled.song.totalBars + 1);
  for (const [source, assignments] of Object.entries(compiled.voiceMap)) {
    const loops = Object.keys(assignments);
    for (let leftIndex = 0; leftIndex < loops.length; leftIndex += 1) {
      for (let rightIndex = leftIndex + 1; rightIndex < loops.length; rightIndex += 1) {
        const left = loops[leftIndex];
        const right = loops[rightIndex];
        if (assignments[left].voice !== assignments[right].voice) continue;
        const leftIntervals = intervals.get(`${source}\u0000${left}`) ?? [];
        const rightIntervals = intervals.get(`${source}\u0000${right}`) ?? [];
        assert.equal(
          leftIntervals.some((a) => rightIntervals.some((b) => intervalsOverlap(a, b))),
          false,
          `${source}/${left} overlaps ${right} on voice ${assignments[left].voice}`,
        );
      }
    }
  }
}

test('Northern Lights compiler output matches the checked-in golden bytes', async () => {
  const show = normalizePlan(await loadJson('northern-lights.json'));
  const compiled = compileSong(show.songs[0]);
  const golden = await readFile(path.join(fixtureDirectory, 'northern-lights.compiled.json'), 'utf8');
  assert.equal(`${JSON.stringify(compiled, null, 2)}\n`, golden);
});

// A schema-v2 fixture omits its rig so the standard profile stays one array
// in core/setup/rig-profile.js (S2a); the test supplies it.
function fixtureShow(plan) {
  return normalizePlan(plan.schemaVersion === 2 && !plan.rig
    ? { ...plan, rig: planRigFromProfile(STANDARD_RIG_PROFILE) }
    : plan);
}

test('five compiler-invalid fixtures fail with exactly their declared codes', async () => {
  const directory = path.join(fixtureDirectory, 'compile-invalid');
  const names = (await readdir(directory)).filter((name) => name.endsWith('.json')).sort();
  assert.equal(names.length, 5);
  for (const name of names) {
    const fixture = await loadJson(path.join('compile-invalid', name));
    const show = fixtureShow(fixture.plan);
    assert.deepEqual(validatePlan(show), { ok: true, errors: [] }, `${name} model validity`);
    const compiled = compileSong(show.songs[0], { schemaVersion: show.schemaVersion, rig: show.rig });
    assert.deepEqual(compiled.errors.map((error) => error.code), fixture.expectedErrorCodes, name);
  }
});

// S2a: six MIDI Sources share the MIDI loop lanes (eight since 2026-09-19).
// A Song binds each of its MIDI Sources to one lane for its whole length, so
// a Show reaches all six Sources across Songs; this fixture's Songs sound no
// more than four MIDI loops at once.
test('six MIDI Sources compile across the MIDI loop lanes, no more than four per Song', async () => {
  const show = fixtureShow(await loadJson('six-midi-sources.json'));
  assert.deepEqual(validatePlan(show), { ok: true, errors: [] });
  const midiLanes = show.rig.loopLanes.filter(({ type }) => type === 'midi').map(({ id }) => id);
  assert.equal(midiLanes.length, 8);
  const banksUsed = new Set();
  for (const song of show.songs) {
    const compiled = compileSong(song, { schemaVersion: 2, rig: show.rig });
    assert.deepEqual(compiled.errors, [], song.id);
    for (const source of song.sources) {
      banksUsed.add(source.sourceBankId);
      const { laneIds } = compiled.sourceBindings[source.alias];
      assert.equal(laneIds.length, 1, `${song.id}/${source.alias} binds one lane`);
      assert.ok(midiLanes.includes(laneIds[0]), `${song.id}/${source.alias} lands on a MIDI lane`);
    }
  }
  assert.deepEqual(
    [...banksUsed].sort(),
    [1, 2, 3, 4, 5, 6].map((ordinal) => `source-midi-${ordinal}`),
  );
  const assessment = assessShowRigCapacity(show, show.rig);
  assert.equal(assessment.ok, true, JSON.stringify(assessment.violations));
  assert.equal(assessment.peakLoopDemand.midi, 4);
});

test('Part boundary desired states are continuous and include loops, monitoring, and parameters', async () => {
  const show = normalizePlan(await loadJson('northern-lights.json'));
  const compiled = compileSong(show.songs[0]);
  for (let index = 0; index < compiled.parts.length - 1; index += 1) {
    assert.deepEqual(compiled.parts[index].exitState, compiled.parts[index + 1].entryState);
  }
  // S3b: the take sounds where its PLAY block is placed, so the Intro's REC
  // leaves nothing playing at its exit; Verse 1's PLAY does.
  assert.deepEqual(compiled.parts[0].exitState.sources.Guitar.playing, []);
  assert.deepEqual(compiled.parts[1].exitState.sources.Guitar.playing, ['Guitar A']);
  assert.equal(compiled.parts[4].exitState.sources.Guitar.monitor, true);
  assert.equal(compiled.parts[5].exitState.params['Filter Macro'], 0.8);
  assert.deepEqual(compiled.parts.at(-1).exitState.sources.Guitar.playing, []);
  assert.equal(compiled.parts.at(-1).exitState.params['Song Volume'], 0);
});

test('warnings use per-action timing and clamp before song bar 1 with an explicit note', async () => {
  const show = normalizePlan(await loadJson('northern-lights.json'));
  const defaultWarnings = compileSong(show.songs[0]).warnings;
  assert.equal(defaultWarnings[0].bar, 1);
  assert.equal(defaultWarnings[0].clamped, true);
  assert.equal(defaultWarnings.every((warning) => warning.bar >= 1), true);

  show.songs[0].parts[0].actions[0].warningBars = 0;
  const compiled = compileSong(show.songs[0]);
  assert.equal(compiled.warnings[0].bar, 1);
  assert.equal(compiled.warnings[0].clamped, false);
});

test('an explicitly re-recordable Source reserves one scratch after 12 playable voices', () => {
  const loops = Array.from({ length: 12 }, (_, index) => `Loop ${index + 1}`);
  const show = normalizePlan({
    schemaVersion: 1,
    name: 'Twelve voices',
    songs: [{
      id: 'twelve',
      name: 'Twelve',
      bpm: 120,
      timeSig: { num: 4, den: 4 },
      sources: [{ alias: 'Source', type: 'midi', loops, rerecord: true }],
      assets: [],
      parts: [{
        id: 'capture',
        name: 'Capture',
        bars: 13,
        // S3b: each take plays from its REC's end to the Part's end, so all
        // twelve sound together on bar 13.
        actions: loops.flatMap((loop, index) => [{
          id: `record-${index + 1}`,
          type: 'recordLoop',
          bar: index + 1,
          durationBars: 1,
          source: 'Source',
          loop,
        }, {
          id: `play-${index + 1}`,
          type: 'playLoop',
          bar: index + 2,
          durationBars: 12 - index,
          source: 'Source',
          loop,
        }]),
      }],
      arrangement: ['capture'],
      transition: { mode: 'wait' },
    }],
  });
  const compiled = compileSong(show.songs[0]);
  assert.deepEqual(compiled.errors, []);
  assert.equal(Math.max(...Object.values(compiled.voiceMap.Source).map(({ voice }) => voice)), 12);
  assert.deepEqual(compiled.scratchBySource.Source, { voice: 13 });
});

test('seeded valid songs preserve compiler invariants across voice sharing and scratch use', () => {
  let sawSharedVoice = false;
  let sawScratch = false;
  for (let seed = 1; seed <= 100; seed += 1) {
    const show = generatedShow(seed);
    assert.deepEqual(validatePlan(show), { ok: true, errors: [] }, `seed ${seed}`);
    const song = show.songs[0];
    const compiled = compileSong(song);
    assert.deepEqual(compiled.errors, [], `seed ${seed}`);

    const completionByLoop = new Map();
    const events = compiled.parts.flatMap((part) => part.events);
    for (const event of events.filter((event) => event.kind === 'recordLoop')) {
      const values = completionByLoop.get(event.loop) ?? [];
      values.push(event.songBar + event.durationBars);
      completionByLoop.set(event.loop, values);
    }
    for (const event of events.filter((event) => event.kind === 'playLoop')) {
      assert.equal(
        completionByLoop.get(event.loop).some((completion) => completion <= event.songBar),
        true,
        `seed ${seed} plays ${event.loop} before recording`,
      );
    }

    for (const [source, assignments] of Object.entries(compiled.voiceMap)) {
      const playable = Math.max(0, ...Object.values(assignments).map(({ voice }) => voice));
      const physical = playable + (compiled.scratchBySource[source] ? 1 : 0);
      const slots = Object.values(assignments).map(({ slot }) => slot);
      assert.ok(playable <= MAX_VOICES_PER_SOURCE, `seed ${seed} playable voices`);
      assert.ok(physical <= MAX_VOICES_PER_SOURCE + 1, `seed ${seed} physical voices`);
      assert.equal(new Set(slots).size, slots.length, `seed ${seed} clip-slot identities`);
      if (Object.keys(assignments).length > playable) sawSharedVoice = true;
      if (compiled.scratchBySource[source]) sawScratch = true;
    }
    assertAssignmentsDoNotOverlap(compiled);
    for (let index = 0; index < compiled.parts.length - 1; index += 1) {
      assert.deepEqual(compiled.parts[index].exitState, compiled.parts[index + 1].entryState);
    }
  }
  assert.equal(sawSharedVoice, true);
  assert.equal(sawScratch, true);
});

// S3b: the join rule. Blocks of the same thing that touch play straight
// through: no synthetic stop between them. Touching means the second block's
// first bar is the bar after the first block's last, in the expanded Song.
function joinShow(parts, arrangement = parts.map(({ id }) => ({ partId: id, repeats: 1 }))) {
  const rig = planRigFromProfile(STANDARD_RIG_PROFILE);
  return normalizePlan({
    schemaVersion: 2,
    name: 'Join rule',
    rig,
    songs: [{
      id: 'join',
      name: 'Join',
      bpm: 120,
      timeSig: { num: 4, den: 4 },
      captureMetronome: 'off',
      sources: [{
        alias: 'Guitar', type: 'audio', sourceBankId: 'source-audio-1', loops: ['Guitar A', 'Guitar B'],
      }],
      assets: [{
        alias: 'Drums', kind: 'clip', quantization: 'bar', laneId: 'asset-audio-1',
        slot: 0, preparedId: 'asset-audio-1:0', label: 'Drums',
      }],
      parts: parts.map((part) => ({ bars: 4, name: part.id, ...part })),
      arrangement,
      transition: { mode: 'wait' },
    }],
  });
}

const rec = (id, bar, loop = 'Guitar A', durationBars = 1) => ({
  id, type: 'recordLoop', bar, durationBars, source: 'Guitar', loop,
});
const play = (id, bar, durationBars, loop = 'Guitar A') => ({
  id, type: 'playLoop', bar, durationBars, source: 'Guitar', loop,
});

function compiledJoin(show) {
  assert.deepEqual(validatePlan(show), { ok: true, errors: [] });
  const compiled = compileSong(show.songs[0], { schemaVersion: 2, rig: show.rig });
  assert.deepEqual(compiled.errors, []);
  return compiled.parts.flatMap(({ events }) => events);
}

test('S3b join rule: PLAY then PLAY of one loop across a Part boundary has no stop between', () => {
  const events = compiledJoin(joinShow([
    { id: 'a', actions: [rec('rec', 1), play('play-a', 2, 3)] },
    { id: 'b', actions: [play('play-b', 1, 4)] },
  ]));
  const stops = events.filter(({ kind }) => kind === 'stopLoop');
  assert.deepEqual(stops.map(({ songBar }) => songBar), [9]);
  assert.equal(events.find(({ actionId }) => actionId === 'play-b').joined, true);
});

test('S3b join rule: a different loop at the boundary stops the first', () => {
  const events = compiledJoin(joinShow([
    { id: 'a', actions: [rec('rec-a', 1), rec('rec-b', 2, 'Guitar B'), play('play-a', 3, 2)] },
    { id: 'b', actions: [play('play-b', 1, 4, 'Guitar B')] },
  ]));
  const stops = events.filter(({ kind }) => kind === 'stopLoop');
  // KR walk (2026-09-15): each take is stopped at its end too (bar 2, bar 3);
  // the scheduler drops a stop a same-track launch supersedes.
  assert.deepEqual(stops.map(({ songBar, loop }) => [songBar, loop]), [
    [2, 'Guitar A'], [3, 'Guitar B'], [5, 'Guitar A'], [9, 'Guitar B'],
  ]);
  assert.deepEqual(stops.slice(0, 2).map(({ synthetic }) => synthetic), ['storedTakeStop', 'storedTakeStop']);
});

test('S3b join rule: a PLAY filling a repeated Part plays through its own repeat', () => {
  const events = compiledJoin(joinShow([
    { id: 'intro', bars: 2, actions: [rec('rec', 1)] },
    { id: 'loop', actions: [play('play', 1, 4)] },
  ], [{ partId: 'intro', repeats: 1 }, { partId: 'loop', repeats: 2 }]));
  // KR walk (2026-09-15): the intro's bar 2 is silent; the take stops at its end.
  assert.deepEqual(events.filter(({ kind }) => kind === 'stopLoop').map(({ songBar }) => songBar), [2, 11]);
});

// S3R walk (maintainer, 2026-09-11, "3b"): a REC records once; in its Part's
// repeat, the bar it recorded plays the take for the REC's length, as a
// looper carries on, joined to the PLAYs either side so it never stops.
test('S3R: in a repeat, a REC that has captured plays its take and joins the PLAYs around it', () => {
  const events = compiledJoin(joinShow([
    { id: 'round', actions: [rec('rec', 1), play('play', 2, 3)] },
  ], [{ partId: 'round', repeats: 3 }]));
  const replays = events.filter(({ replayOf }) => replayOf === 'rec');
  assert.deepEqual(replays.map(({ kind, songBar, durationBars, loop }) => [kind, songBar, durationBars, loop]), [
    ['playLoop', 5, 1, 'Guitar A'],
    ['playLoop', 9, 1, 'Guitar A'],
  ]);
  assert.ok(replays.every(({ joined }) => joined), 'each replay joins the PLAY before it');
  assert.equal(events.filter(({ kind }) => kind === 'recordLoop').length, 1);
  // One stop, at the end of the Song: the loop never drops out at a repeat.
  assert.deepEqual(events.filter(({ kind }) => kind === 'stopLoop').map(({ songBar }) => songBar), [13]);
});

test('S3b join rule: MONITOR then MONITOR on one Source joins', () => {
  const monitor = (id, bar, durationBars) => ({
    id, type: 'monitorOn', bar, durationBars, source: 'Guitar',
  });
  const events = compiledJoin(joinShow([
    { id: 'a', actions: [monitor('on-a', 3, 2)] },
    { id: 'b', actions: [monitor('on-b', 1, 2)] },
  ]));
  assert.deepEqual(events.filter(({ kind }) => kind === 'monitorOff').map(({ songBar }) => songBar), [7]);
});

test('S3b join rule: ASSET then ASSET launch joins, and the second is marked joined', () => {
  const launch = (id, durationBars) => ({
    id, type: 'launchClip', bar: 1, durationBars, asset: 'Drums',
  });
  const events = compiledJoin(joinShow([
    { id: 'a', actions: [launch('drums-a', 4)] },
    { id: 'b', actions: [launch('drums-b', 4)] },
  ]));
  assert.deepEqual(events.filter(({ kind }) => kind === 'stopAsset').map(({ songBar }) => songBar), [9]);
  assert.equal(events.find(({ actionId }) => actionId === 'drums-b').joined, true);
  assert.equal(events.find(({ actionId }) => actionId === 'drums-a').joined, undefined);
});

test('S3b join rule: REC then a touching PLAY hands off; a gap stores', () => {
  const touching = compiledJoin(joinShow([{ id: 'a', actions: [rec('rec', 1), play('play', 2, 3)] }]));
  assert.equal(touching.find(({ actionId }) => actionId === 'rec').onFinish, 'play');
  assert.ok(touching.some(({ actionId, kind }) => actionId === 'play' && kind === 'playLoop'));

  const gap = compiledJoin(joinShow([{ id: 'a', actions: [rec('rec', 1), play('play', 3, 2)] }]));
  assert.equal(gap.find(({ actionId }) => actionId === 'rec').onFinish, 'store');
  assert.ok(gap.some(({ actionId, kind }) => actionId === 'play' && kind === 'playLoop'));
});

test('S3b: two automations on one target at one bar are refused', () => {
  const show = joinShow([{
    id: 'a',
    actions: [
      { id: 'set', type: 'setParam', bar: 2, target: 'Song Volume', value: 0.5, row: 0 },
      { id: 'ramp', type: 'rampParam', bar: 2, durationBars: 2, target: 'Song Volume', from: 1, to: 0, row: 1 },
    ],
  }]);
  const compiled = compileSong(show.songs[0], { schemaVersion: 2, rig: show.rig });
  const collision = compiled.errors.find(({ code }) => code === 'automation.collision');
  assert.ok(collision);
  assert.deepEqual(collision.details.actionIds.toSorted(), ['ramp', 'set']);
});
