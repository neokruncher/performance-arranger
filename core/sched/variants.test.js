import assert from 'node:assert/strict';
import test from 'node:test';
import { FakeLive } from '../adapter/fake-live.js';
import { compileSong } from '../compile/compile.js';
import { planRigFromProfile } from '../model/migrate.js';
import { normalizePlan } from '../model/normalize.js';
import { provisionRig } from '../setup/provision.js';
import { STANDARD_RIG_PROFILE } from '../setup/rig-profile.js';
import { ShowEngine } from '../show/show.js';

// Series TV (maintainer, 2026-09-19): the variants are built once, right after the
// take, and a transposed PLAY is an ordinary launch of its variant's slot. A
// variant not ready at its bar keeps the lane silent and rejoins at the next
// bar line a whole number of loop lengths after its start, while its block
// still runs (decision 4: "if we miss bar 1, play it on the next 1, or 2 if
// a two-bar loop"). A re-record rebuilds; Stop drops a held PLAY.
const ROUTES = Object.freeze({
  'source-midi-1': { inputRouting: 'All Ins', inputSubRouting: 'All Channels' },
  'source-midi-2': { inputRouting: 'All Ins', inputSubRouting: 'All Channels' },
});
const BAR = 4;

const rec = (id, bar, durationBars = 1, source = 'Bass', loop = 'Bass A') => ({
  id, type: 'recordLoop', bar, durationBars, source, loop,
});
const play = (id, bar, durationBars, transpose, source = 'Bass', loop = 'Bass A') => ({
  id, type: 'playLoop', bar, durationBars, source, loop, ...(transpose ? { transpose } : {}),
});
const note = (pitch, start) => ({ pitch, start, duration: 1, velocity: 100, mute: false });

async function prepare({ key, sources, actions, bars = 12 }) {
  const show = normalizePlan({
    schemaVersion: 2,
    name: 'Series TV',
    rig: planRigFromProfile(STANDARD_RIG_PROFILE),
    songs: [{
      id: 'tv',
      name: 'TV',
      bpm: 120,
      timeSig: { num: 4, den: 4 },
      captureMetronome: 'off',
      ...(key ? { key } : {}),
      sources: sources ?? [{ alias: 'Bass', type: 'midi', sourceBankId: 'source-midi-1', loops: ['Bass A'] }],
      assets: [],
      parts: [{ id: 'part', name: 'Part', bars, actions }],
      arrangement: [{ partId: 'part', repeats: 1 }],
      transition: { mode: 'auto' },
    }],
  });
  const compiled = show.songs.map((song) => compileSong(song, { schemaVersion: 2, rig: show.rig }));
  assert.deepEqual(compiled[0].errors, []);
  const fake = new FakeLive({ tempo: 120, bulkTrackVolume: true });
  const setup = await provisionRig(fake, show.rig, compiled, { routes: ROUTES });
  const engine = new ShowEngine({ adapter: fake, show, fixedSetup: setup });
  return { show, compiled, fake, setup, engine };
}

async function drive(fake, predicate, { maxSteps = 400, step = 0.5 } = {}) {
  for (let count = 0; count < maxSteps; count += 1) {
    if (predicate()) return;
    await fake.advanceBeats(step);
  }
  throw new Error('variant drive exceeded its step budget');
}

const events = (engine, type) => engine.hud.events.filter((event) => event.type === type);
const laneOf = (engine, source = 'Bass', loop = 'Bass A') => engine.currentEngine.bindings.loops[source][loop];

// The build is gated so a test decides when the variant is ready.
function gateBuilds(fake) {
  const original = fake.buildTransposedClips.bind(fake);
  let release;
  const opened = new Promise((resolve) => { release = resolve; });
  fake.buildTransposedClips = async (...args) => {
    await opened;
    return original(...args);
  };
  return { release };
}

test('TV2: a take with two variants builds both after the window, and a ready variant launches in the same batch as a plain PLAY', async () => {
  const { fake, engine } = await prepare({
    key: { root: 'C', scale: 'Major' },
    sources: [
      { alias: 'Bass', type: 'midi', sourceBankId: 'source-midi-1', loops: ['Bass A'] },
      { alias: 'Synth', type: 'midi', sourceBankId: 'source-midi-2', loops: ['Synth A'] },
    ],
    actions: [
      rec('take', 1), rec('synth-take', 2, 1, 'Synth', 'Synth A'),
      play('fifth', 5, 2, { unit: 'semitones', amount: 7 }),
      play('synth', 5, 2, undefined, 'Synth', 'Synth A'),
      play('third', 8, 2, { unit: 'degrees', amount: 2 }),
    ],
  });
  await engine.start();
  const lane = laneOf(engine);
  fake.slot(lane.track, lane.slot).notes = [note(60, 0), note(64, 1), note(67, 2)];
  const batches = [];
  const fireSlots = fake.fireSlots.bind(fake);
  fake.fireSlots = async (requests) => {
    batches.push(requests.map(({ track, slot }) => ({ track, slot })));
    return fireSlots(requests);
  };
  await drive(fake, () => engine.state === 'Complete');

  const built = events(engine, 'variantsBuilt');
  assert.equal(built.length, 1);
  const complete = events(engine, 'captureComplete').find(({ loop }) => loop === 'Bass A');
  assert.ok(built[0].beat >= complete.beat, 'built after the capture window ended');
  assert.deepEqual(built[0].variants, [
    { variantKey: 'semitones+7', name: 'Bass A +7', slot: lane.variants['semitones+7'].slot, noteCount: 3, dropped: 0 },
    { variantKey: 'degrees+2@C Major', name: 'Bass A +2°', slot: lane.variants['degrees+2@C Major'].slot, noteCount: 3, dropped: 0 },
  ]);
  assert.equal(built[0].baseNotes, 3);
  assert.deepEqual((await fake.getClipNotesAll(lane.track, lane.variants['semitones+7'].slot)).notes.map(({ pitch }) => pitch), [67, 71, 74]);
  assert.deepEqual((await fake.getClipNotesAll(lane.track, lane.variants['degrees+2@C Major'].slot)).notes.map(({ pitch }) => pitch), [64, 67, 71]);
  assert.equal((await fake.getSlot(lane.track, lane.variants['semitones+7'].slot)).name, 'Bass A +7');
  assert.deepEqual(events(engine, 'variantLate'), []);

  // Decision 8: the +7 PLAY and Synth's PLAY are one bulk launch.
  const synth = laneOf(engine, 'Synth', 'Synth A');
  assert.ok(batches.some((batch) => batch.length === 2
    && batch.some(({ track, slot }) => track === lane.track && slot === lane.variants['semitones+7'].slot)
    && batch.some(({ track, slot }) => track === synth.track && slot === synth.slot)), JSON.stringify(batches));
  const queued = events(engine, 'actionQueued').find(({ actionId }) => actionId === 'fifth');
  assert.equal(queued.slot, lane.variants['semitones+7'].slot);
  assert.equal(queued.readback.acceptedVia, 'queued');
  const starts = fake.timeline.filter(({ kind, track }) => kind === 'clipStart' && track === lane.track).map(({ slot }) => slot);
  assert.deepEqual(starts, [lane.variants['semitones+7'].slot, lane.variants['degrees+2@C Major'].slot]);
  assert.deepEqual(engine.snapshot().metrics.songs.flatMap(({ errors }) => errors), []);
});

test('TV2: a two-bar loop whose variant is late at bar 5 stays silent and rejoins at bar 7, not 6', async () => {
  const { fake, engine } = await prepare({
    actions: [rec('take', 1, 2), play('fifth', 5, 4, { unit: 'semitones', amount: 7 })],
  });
  const gate = gateBuilds(fake);
  await engine.start();
  const lane = laneOf(engine);
  const variantSlot = lane.variants['semitones+7'].slot;
  await drive(fake, () => events(engine, 'variantLate').length === 1);
  const late = events(engine, 'variantLate')[0];
  assert.equal(late.name, 'Bass A +7');
  assert.equal(late.slot, variantSlot);
  // Bar 5 passes with the lane silent.
  await drive(fake, () => (fake.transport.beats > late.dueBeat + 1));
  assert.equal(fake.timeline.some(({ kind, track, slot }) => kind === 'clipStart' && track === lane.track && slot === variantSlot), false);
  gate.release();
  await drive(fake, () => engine.state === 'Complete');

  const rejoined = events(engine, 'variantRejoined');
  assert.equal(rejoined.length, 1);
  assert.equal(rejoined[0].atBeat, late.dueBeat + 2 * BAR, 'the next bar line a whole loop length after the start');
  assert.deepEqual(events(engine, 'variantMissed'), []);
  const start = fake.timeline.find(({ kind, track, slot }) => kind === 'clipStart' && track === lane.track && slot === variantSlot);
  assert.equal(start.beat, late.dueBeat + 2 * BAR);
  const queued = events(engine, 'actionQueued').filter(({ actionId }) => actionId === 'fifth');
  assert.equal(queued.length, 1);
  assert.equal(queued[0].targetBeat, late.dueBeat + 2 * BAR);
  // The block's own stop still lands at its end.
  const stop = fake.timeline.find(({ kind, track }) => kind === 'trackStop' && track === lane.track && kind === 'trackStop');
  assert.ok(stop);
  assert.deepEqual(engine.snapshot().metrics.songs.flatMap(({ errors }) => errors), []);
});

test('TV2: a variant ready only after its block has ended is missed, and nothing launches', async () => {
  const { fake, engine } = await prepare({
    actions: [rec('take', 1), play('fifth', 3, 2, { unit: 'semitones', amount: 7 }), play('plain', 6, 2)],
  });
  const gate = gateBuilds(fake);
  await engine.start();
  const lane = laneOf(engine);
  const variantSlot = lane.variants['semitones+7'].slot;
  await drive(fake, () => events(engine, 'variantLate').length === 1);
  const late = events(engine, 'variantLate')[0];
  await drive(fake, () => fake.transport.beats > late.dueBeat + 2 * BAR + 0.5);
  gate.release();
  await drive(fake, () => engine.state === 'Complete');
  assert.equal(events(engine, 'variantMissed').length, 1);
  assert.deepEqual(events(engine, 'variantRejoined'), []);
  assert.equal(fake.timeline.some(({ kind, track, slot }) => kind === 'clipStart' && track === lane.track && slot === variantSlot), false);
  // The plain PLAY after it still plays the take.
  assert.ok(fake.timeline.some(({ kind, track, slot }) => kind === 'clipStart' && track === lane.track && slot === lane.slot));
});

test('TV2: a re-record rebuilds the variants from the new take', async () => {
  const { fake, engine } = await prepare({
    sources: [{ alias: 'Bass', type: 'midi', sourceBankId: 'source-midi-1', loops: ['Bass A'], rerecord: true }],
    // The PLAYs sit clear of the re-record's bar: a launch on the lane while
    // the scratch records is the existing conflict case, not this one.
    actions: [rec('take', 1), play('fifth', 6, 2, { unit: 'semitones', amount: 7 }), play('fifth-again', 9, 2, { unit: 'semitones', amount: 7 })],
  });
  await engine.start();
  const first = laneOf(engine);
  fake.slot(first.track, first.slot).notes = [note(60, 0)];
  const variantSlot = first.variants['semitones+7'].slot;
  await drive(fake, () => events(engine, 'variantsBuilt').length === 1);
  assert.deepEqual((await fake.getClipNotesAll(first.track, variantSlot)).notes.map(({ pitch }) => pitch), [67]);
  const pending = await engine.reRecordLast();
  fake.slot(pending.newTrack, pending.slot).notes = [note(62, 0), note(65, 1)];
  await drive(fake, () => events(engine, 'rerecordSwapped').length === 1);
  await drive(fake, () => events(engine, 'variantsBuilt').length === 2);
  assert.deepEqual((await fake.getClipNotesAll(first.track, variantSlot)).notes.map(({ pitch }) => pitch), [69, 72]);
  assert.equal(fake.timeline.filter(({ kind, track, slot }) => kind === 'clipDeleted' && track === first.track && slot === variantSlot).length, 1);
  await drive(fake, () => engine.state === 'Complete');
  // Both PLAYs launched the rebuilt variant.
  assert.equal(fake.timeline.filter(({ kind, track, slot }) => kind === 'clipStart' && track === first.track && slot === variantSlot).length, 2);
  assert.deepEqual(events(engine, 'variantLate'), []);
  assert.deepEqual(events(engine, 'variantsFailed'), []);
  assert.deepEqual(engine.snapshot().metrics.songs.flatMap(({ errors }) => errors), []);
});

test('TV2: Stop drops a held PLAY', async () => {
  const { fake, engine } = await prepare({
    actions: [rec('take', 1), play('fifth', 3, 6, { unit: 'semitones', amount: 7 })],
  });
  const gate = gateBuilds(fake);
  await engine.start();
  const lane = laneOf(engine);
  await drive(fake, () => events(engine, 'variantLate').length === 1);
  const scheduler = engine.currentEngine.scheduler;
  assert.equal(scheduler.heldVariantPlays.length, 1);
  // Stop drains the engine's tracked work, the build included, so the
  // bridge reply lands during the stop: the variant must not launch after.
  const stopping = engine.stop();
  gate.release();
  await stopping;
  assert.equal(scheduler.heldVariantPlays.length, 0);
  await fake.advanceBeats(4 * BAR);
  assert.deepEqual(events(engine, 'variantRejoined'), []);
  assert.deepEqual(events(engine, 'variantMissed'), []);
  assert.equal(fake.timeline.some(({ kind, track, slot }) => kind === 'clipStart' && track === lane.track && slot === lane.variants['semitones+7'].slot), false);
});

test('TV2: a build that fails is a journal line, and its PLAY is missed rather than played at the wrong pitch', async () => {
  const { fake, engine } = await prepare({
    actions: [rec('take', 1), play('fifth', 3, 2, { unit: 'semitones', amount: 7 })],
  });
  fake.buildTransposedClips = async () => { throw new Error('bridge went away'); };
  await engine.start();
  const lane = laneOf(engine);
  await drive(fake, () => engine.state === 'Complete');
  const failed = events(engine, 'variantsFailed');
  assert.equal(failed.length, 1);
  assert.equal(failed[0].message, 'bridge went away');
  assert.equal(events(engine, 'variantMissed').length, 1);
  assert.equal(fake.timeline.some(({ kind, track }) => kind === 'clipStart' && track === lane.track), false);
  assert.deepEqual(events(engine, 'error'), []);
});
