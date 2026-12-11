import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { AdapterError } from '../adapter/adapter.js';
import { FakeLive } from '../adapter/fake-live.js';
import { compileSong } from '../compile/compile.js';
import { normalizePlan } from '../model/normalize.js';
import { LOOKAHEAD_BEATS } from './constants.js';
import { HudEventLog } from './events.js';
import { createRuntimeBindings, scratchTrackName, voiceTrackName } from './reconcile.js';
import { Scheduler } from './scheduler.js';
import { PerformanceEngine } from './state-machine.js';

const EPSILON = 1e-6;

const fixtureDirectory = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  'fixtures',
);

async function northernCompiled() {
  const show = normalizePlan(JSON.parse(
    await readFile(path.join(fixtureDirectory, 'northern-lights.json'), 'utf8'),
  ));
  return compileSong(show.songs[0]);
}

async function provision(fake, compiled) {
  for (const source of compiled.song.sources) {
    const create = source.type === 'midi'
      ? fake.createMidiTrack.bind(fake)
      : fake.createAudioTrack.bind(fake);
    await create(source.alias);
    const voices = new Set(Object.values(compiled.voiceMap[source.alias]).map(({ voice }) => voice));
    for (const voice of voices) await create(voiceTrackName(source.alias, voice));
    if (compiled.scratchBySource[source.alias]) await create(scratchTrackName(source.alias));
  }
  for (const asset of compiled.song.assets) {
    await fake.createAssetSlot(asset.alias, {
      kind: asset.kind,
      quantization: asset.quantization,
    });
  }
  const parameterEvents = compiled.parts.flatMap((part) => part.events).filter((event) => (
    ['setParam', 'rampParam'].includes(event.kind)
  ));
  for (const event of parameterEvents) {
    try {
      await fake.getParam(event.target);
    } catch {
      const candidates = [event.from, event.to, event.value].filter((value) => Number.isFinite(value));
      const value = event.from ?? (event.kind === 'setParam' && Number.isFinite(event.value) ? event.value : 1);
      fake.defineParam(event.target, {
        value,
        min: Math.min(0, value, ...candidates),
        max: Math.max(1, value, ...candidates),
      });
    }
  }
}

async function makeNorthernEngine() {
  const compiled = await northernCompiled();
  const fake = new FakeLive({
    tempo: compiled.song.bpm,
    sigNum: compiled.song.timeSig.num,
    sigDen: compiled.song.timeSig.den,
  });
  await provision(fake, compiled);
  fake.timeline.length = 0;
  const hud = new HudEventLog();
  const engine = new PerformanceEngine({ adapter: fake, compiled, hud });
  await engine.start();
  return { compiled, fake, hud, engine };
}

async function drive(fake, predicate, {
  engine,
  autoContinue = true,
  maxSteps = 2_000,
  step = 0.5,
} = {}) {
  for (let count = 0; count < maxSteps; count += 1) {
    if (await predicate()) return;
    if (autoContinue && engine?.state === 'Holding') await engine.continue();
    await fake.advanceBeats(step);
  }
  throw new Error('deterministic drive exceeded its step budget');
}

function simpleCompiled({ actions, bars = 8, loops = ['Loop A'], captureMetronome = 'allRecords' }) {
  const show = normalizePlan({
    schemaVersion: 1,
    name: 'Scenario',
    songs: [{
      id: 'scenario',
      name: 'Scenario',
      bpm: 118,
      timeSig: { num: 4, den: 4 },
      captureMetronome,
      sources: [{ alias: 'Source', type: 'audio', loops }],
      assets: [],
      parts: [{ id: 'part', name: 'Part', bars, actions }],
      arrangement: ['part'],
      transition: { mode: 'wait' },
    }],
  });
  return compileSong(show.songs[0]);
}

function seedCompletedLoop(fake, bindings, source, loop) {
  const assignment = bindings.loops[source][loop];
  const slot = fake.slot(assignment.track, assignment.slot);
  slot.hasClip = true;
  slot.hasStopButton = false;
  return assignment;
}

test('Northern Lights runs CountIn to Complete with a deterministic Fake timeline golden', async () => {
  const { compiled, fake, hud, engine } = await makeNorthernEngine();
  await drive(fake, () => engine.state === 'Complete', { engine });
  assert.deepEqual(engine.scheduler.errors, []);
  const timeline = fake.timeline.filter((event) => [
    'recordStart', 'recordComplete', 'clipStart', 'trackStop', 'trackStoppedNow',
  ].includes(event.kind));
  const golden = JSON.parse(await readFile(
    path.join(fixtureDirectory, 'northern-lights.timeline.json'),
    'utf8',
  ));
  assert.deepEqual(timeline, golden);

  const warnings = hud.events.filter((event) => event.type === 'warning');
  assert.equal(warnings.length, compiled.warnings.length);
  const warningByAction = new Map(warnings.map((warning) => [warning.actionId, warning]));
  engine.scheduler.warnings.forEach((warning) => {
    if (warning.partIndex !== 5) {
      assert.equal(warningByAction.get(warning.actionId).beat, engine.scheduler.warningTargetBeat(warning));
    } else {
      assert.equal(
        warningByAction.get(warning.actionId).beat,
        Math.max(132, engine.scheduler.warningTargetBeat(warning)),
      );
    }
  });
});

test('completion tears down outgoing transport work before the show callback runs', async () => {
  const compiled = simpleCompiled({ actions: [], bars: 1, captureMetronome: 'off' });
  const fake = new FakeLive({ tempo: 118 });
  await provision(fake, compiled);
  let listenersAtComplete;
  let schedulerCancelledAtComplete;
  let engine;
  engine = new PerformanceEngine({
    adapter: fake,
    compiled,
    onStateChange: async ({ state }) => {
      if (state !== 'Complete') return;
      listenersAtComplete = fake.transportListeners.size;
      schedulerCancelledAtComplete = engine.scheduler.cancelled;
    },
  });

  await engine.start();
  await drive(fake, () => engine.state === 'Complete', { engine });

  assert.equal(listenersAtComplete, 0);
  assert.equal(schedulerCancelledAtComplete, true);
  assert.equal(fake.transportListeners.size, 0);
});

test('performance emits one authoritative HUD position per changed Part bar', async () => {
  const compiled = simpleCompiled({ actions: [], bars: 2, captureMetronome: 'off' });
  const fake = new FakeLive({ tempo: 118 });
  await provision(fake, compiled);
  const hud = new HudEventLog();
  const engine = new PerformanceEngine({ adapter: fake, compiled, hud });

  await engine.start();
  assert.equal(hud.events.find(({ type }) => type === 'position').partBar, 0);
  await fake.advanceBeats(4);
  await fake.advanceBeats(4);

  const positions = hud.events.filter(({ type }) => type === 'position');
  assert.equal(positions.some(({ partBar, beat }) => partBar === 1 && beat === 4), true);
  assert.equal(positions.some(({ partBar, beat }) => partBar === 2 && beat === 8), true);
  assert.equal(positions.every(({ partId, partBars }) => partId === 'part' && partBars === 2), true);
  engine.stopTransportTicks();
});

test('starting an incoming song preserves an already-running Live transport', async () => {
  const compiled = simpleCompiled({ actions: [], bars: 1, captureMetronome: 'off' });
  const fake = new FakeLive({ tempo: 118 });
  await provision(fake, compiled);
  await fake.play();
  fake.timeline.length = 0;
  const engine = new PerformanceEngine({ adapter: fake, compiled });

  await engine.start();

  assert.equal((await fake.getTransport()).isPlaying, true);
  assert.deepEqual(fake.timeline.filter(({ kind }) => kind === 'transportPlay'), []);
  engine.stopTransportTicks();
});

test('incoming count-in is bar-aligned after slow lane arming on a running transport', async () => {
  const compiled = simpleCompiled({
    actions: [{
      id: 'record',
      type: 'recordLoop',
      bar: 1,
      durationBars: 1,
      source: 'Source',
      loop: 'Loop A',
      onFinish: 'play',
    }],
    bars: 2,
  });
  const fake = new FakeLive({ tempo: 118 });
  await provision(fake, compiled);
  await fake.play();
  const armTracks = fake.armTracks.bind(fake);
  fake.armTracks = async (...args) => {
    await fake.advanceBeats(4.25);
    return armTracks(...args);
  };
  const engine = new PerformanceEngine({ adapter: fake, compiled });

  await engine.start();
  const startedAtBeat = (await fake.getTransport()).beats;
  assert.equal(startedAtBeat, 4.25);
  assert.equal(engine.scheduler.partStartBeat(0), 12);
  assert.equal(engine.scheduler.partStartBeat(0) % 4, 0);
  await fake.advanceBeats(4.25);
  await fake.advanceBeats(0.25);

  assert.equal((await fake.getSlot('ARR-Source-V1', 1)).isTriggered, true);
  assert.deepEqual(engine.scheduler.errors, []);
  await engine.panic();
});

test('a 7/8 incoming song aligns count-in to the absolute Live meter grid', async () => {
  const show = normalizePlan({
    schemaVersion: 1,
    name: 'Off-grid second song',
    songs: [{
      id: 'second-song',
      name: 'Second song',
      bpm: 60,
      timeSig: { num: 7, den: 8 },
      captureMetronome: 'off',
      sources: [],
      assets: [],
      parts: [{ id: 'part', name: 'Part', bars: 1, actions: [] }],
      arrangement: ['part'],
      transition: { mode: 'wait' },
    }],
  });
  const compiled = compileSong(show.songs[0]);
  const fake = new FakeLive({ tempo: 60 });
  fake.transport.beats = 10.25;
  await fake.setTimeSignature(7, 8);
  const engine = new PerformanceEngine({ adapter: fake, compiled });

  await engine.start();

  assert.equal(engine.scheduler.partStartBeat(0), 14);
  assert.equal(engine.scheduler.partStartBeat(0) % 3.5, 0);
  engine.stopTransportTicks();
});

test('Hold finishes each Part, freezes there, and Continue starts the next on a later bar', async () => {
  const compiled = await northernCompiled();
  for (let target = 0; target < compiled.parts.length; target += 1) {
    const { fake, engine } = await makeNorthernEngine();
    await drive(fake, () => (
      engine.currentPartIndex === target && engine.state === 'Running'
    ), { engine });
    if (!engine.partHasHold(target)) await engine.hold();
    await drive(fake, () => engine.state === 'Holding', { engine, autoContinue: false });
    assert.equal(engine.currentPartIndex, target);
    if (target === compiled.parts.length - 1) {
      assert.equal(await engine.continue(), 'Complete');
      assert.equal(fake.transportListeners.size, 0);
    } else {
      const heldBeat = (await fake.getTransport()).beats;
      assert.equal(await engine.continue(), 'Running');
      assert.equal(engine.currentPartIndex, target + 1);
      assert.ok(engine.scheduler.partStartBeat(target + 1) >= heldBeat + engine.scheduler.barBeats);
    }
  }
});

test('Hold cancels stale capture click and Continue restores a complete lead-in', async () => {
  const show = normalizePlan({
    schemaVersion: 1,
    name: 'Shifted capture passage',
    songs: [{
      id: 'shifted-capture',
      name: 'Shifted capture',
      bpm: 118,
      timeSig: { num: 4, den: 4 },
      captureMetronome: 'allRecords',
      sources: [{ alias: 'Source', type: 'audio', loops: ['Loop A'] }],
      assets: [],
      parts: [
        {
          id: 'hold',
          name: 'Hold',
          bars: 1,
          actions: [{ id: 'hold-end', type: 'holdAtEnd', bar: 1 }],
        },
        {
          id: 'capture',
          name: 'Capture',
          bars: 2,
          actions: [{
            id: 'record-after-hold',
            type: 'recordLoop',
            bar: 1,
            durationBars: 1,
            source: 'Source',
            loop: 'Loop A',
            onFinish: 'play',
          }],
        },
      ],
      arrangement: ['hold', 'capture'],
      transition: { mode: 'wait' },
    }],
  });
  const compiled = compileSong(show.songs[0]);
  const fake = new FakeLive({ tempo: 118 });
  await provision(fake, compiled);
  const engine = new PerformanceEngine({ adapter: fake, compiled });
  await engine.start();
  await drive(fake, () => engine.state === 'Holding', { engine, autoContinue: false });
  await fake.advanceBeats(2);

  assert.equal(await fake.getMetronome(), false);
  assert.deepEqual(engine.capturePassages, []);
  assert.equal(fake.timeline.some(({ kind, enabled }) => kind === 'metronome' && enabled), false);

  const continuedAt = (await fake.getTransport()).beats;
  assert.equal(await engine.continue(), 'Running');
  const recording = engine.scheduler.events.find(({ actionId }) => actionId === 'record-after-hold');
  const targetBeat = engine.scheduler.eventTargetBeat(recording);
  assert.ok(targetBeat - continuedAt >= engine.scheduler.barBeats);
  const leadInBeat = targetBeat - engine.scheduler.barBeats;
  assert.deepEqual(engine.capturePassages, [{
    startBeat: leadInBeat,
    endBeat: targetBeat + engine.scheduler.barBeats,
    started: false,
    ended: false,
  }]);
  // The restored lead-in's enable rides the timed pump: still off at
  // continue time (no early clicks in the bar before the lead-in), on
  // inside the beat before the lead-in downbeat.
  assert.equal(await fake.getMetronome(), false);
  await drive(fake, () => fake.getMetronome(), { engine, autoContinue: false, step: 0.25 });
  const enable = fake.timeline.findLast(({ kind, enabled }) => kind === 'metronome' && enabled === true);
  assert.ok(enable.beat > leadInBeat - 1, `enable at ${enable.beat} clicked before the lead-in bar`);
  assert.ok(enable.beat < leadInBeat, `enable at ${enable.beat} missed the lead-in downbeat`);
  await engine.panic();
});

test('Skip removes the skipped Part capture passage and its click', async () => {
  const show = normalizePlan({
    schemaVersion: 1,
    name: 'Skipped capture passage',
    songs: [{
      id: 'skipped-capture',
      name: 'Skipped capture',
      bpm: 118,
      timeSig: { num: 4, den: 4 },
      captureMetronome: 'allRecords',
      sources: [{ alias: 'Source', type: 'audio', loops: ['Loop A'] }],
      assets: [],
      parts: [
        {
          id: 'capture',
          name: 'Capture',
          bars: 2,
          actions: [{
            id: 'skipped-record',
            type: 'recordLoop',
            bar: 2,
            durationBars: 1,
            source: 'Source',
            loop: 'Loop A',
            onFinish: 'play',
          }],
        },
        { id: 'outro', name: 'Outro', bars: 1, actions: [] },
      ],
      arrangement: ['capture', 'outro'],
      transition: { mode: 'wait' },
    }],
  });
  const compiled = compileSong(show.songs[0]);
  const fake = new FakeLive({ tempo: 118 });
  await provision(fake, compiled);
  const engine = new PerformanceEngine({ adapter: fake, compiled });
  await engine.start();
  await drive(fake, () => engine.state === 'Running', { engine, autoContinue: false });
  assert.equal(await fake.getMetronome(), true);

  await engine.skip();

  assert.deepEqual(engine.capturePassages, []);
  assert.equal(await fake.getMetronome(), false);
  await engine.panic();
});

test('Skip works from every Part and reports material skipped before its recording', async () => {
  const compiled = await northernCompiled();
  for (let target = 0; target < compiled.parts.length; target += 1) {
    const { fake, hud, engine } = await makeNorthernEngine();
    await drive(fake, () => (
      engine.currentPartIndex === target && engine.state === 'Running'
    ), { engine });
    const result = await engine.skip();
    if (target === compiled.parts.length - 1) {
      assert.equal(engine.state, 'Complete');
      assert.equal(fake.transportListeners.size, 0);
    } else {
      assert.equal(engine.currentPartIndex, target + 1);
      assert.equal(engine.state, 'Running');
    }
    assert.ok(Array.isArray(result.missingLoops));
  }
});

test('Skip reports a missing loop when it bypasses the Part that would record it', async () => {
  const show = normalizePlan({
    schemaVersion: 1,
    name: 'Missing Loop',
    songs: [{
      id: 'missing-loop',
      name: 'Missing Loop',
      bpm: 118,
      timeSig: { num: 4, den: 4 },
      sources: [{ alias: 'Source', type: 'audio', loops: ['Loop A'] }],
      assets: [],
      parts: [
        // S3b: the loop sounds through the boundary only as a joined block,
        // so the Play Part's entry state holds it.
        { id: 'record', name: 'Record', bars: 3, actions: [
          { id: 'late-record', type: 'recordLoop', bar: 2, durationBars: 1, source: 'Source', loop: 'Loop A' },
          { id: 'late-play', type: 'playLoop', bar: 3, durationBars: 1, source: 'Source', loop: 'Loop A' },
        ] },
        { id: 'play', name: 'Play', bars: 1, actions: [{ id: 'play-loop', type: 'playLoop', bar: 1, durationBars: 1, source: 'Source', loop: 'Loop A' }] },
      ],
      arrangement: ['record', 'play'],
      transition: { mode: 'wait' },
    }],
  });
  const compiled = compileSong(show.songs[0]);
  const fake = new FakeLive({ tempo: 118 });
  await provision(fake, compiled);
  const hud = new HudEventLog();
  const engine = new PerformanceEngine({ adapter: fake, compiled, hud });
  await engine.start();
  await drive(fake, () => engine.state === 'Running', { engine });
  const result = await engine.skip();
  assert.deepEqual(result.missingLoops, [{ source: 'Source', loop: 'Loop A' }]);
  assert.equal(hud.events.some((event) => event.type === 'missingLoop'), true);
});

// V3: captured live on 2026-09-04 — a Part played a Loop whose take had just
// been cancelled, the bulk slot launch met an empty slot, and `slot.empty`
// ("bulk slot launch requires an existing clip") took the show down.
//
// The compiler already refuses a Play that statically precedes its record, so
// this can only arise at runtime: the plan is valid, and something emptied the
// slot after it was recorded. Cancel did that in 2026-09-04, and V2's Restart
// Song does it now — which is why removing Cancel's control does not remove
// this. Skip is already the right answer elsewhere: reconcileState refuses to
// fire a clipless loop and reports `missingLoop` instead of erroring.
test('a scheduled Play over a Loop emptied at runtime skips and reports it, instead of erroring', async () => {
  const show = normalizePlan({
    schemaVersion: 1,
    name: 'Emptied Loop Play',
    songs: [{
      id: 'emptied-loop',
      name: 'Emptied Loop',
      bpm: 118,
      timeSig: { num: 4, den: 4 },
      sources: [{ alias: 'Source', type: 'audio', loops: ['Loop A'] }],
      assets: [],
      parts: [
        { id: 'record', name: 'Record', bars: 2, actions: [{ id: 'take', type: 'recordLoop', bar: 1, durationBars: 1, source: 'Source', loop: 'Loop A', onFinish: 'play' }] },
        { id: 'play', name: 'Play', bars: 2, actions: [{ id: 'play-loop', type: 'playLoop', bar: 1, source: 'Source', loop: 'Loop A' }] },
      ],
      arrangement: ['record', 'play'],
      transition: { mode: 'wait' },
    }],
  });
  const compiled = compileSong(show.songs[0]);
  assert.deepEqual(compiled.errors, [], 'the plan itself must be valid');
  const fake = new FakeLive({ tempo: 118 });
  await provision(fake, compiled);
  const hud = new HudEventLog();
  const engine = new PerformanceEngine({ adapter: fake, compiled, hud });
  await engine.start();

  // Let the take record, then empty its slot the way Cancel and Restart Song do.
  const binding = engine.bindings.loops.Source['Loop A'];
  await drive(fake, async () => (await fake.getSlot(binding.track, binding.slot)).hasClip, {
    engine,
    limit: 4_000,
  });
  await fake.stopTrackNow(binding.track);
  await fake.deleteClip(binding.track, binding.slot);
  assert.equal((await fake.getSlot(binding.track, binding.slot)).hasClip, false);

  await drive(fake, () => engine.state === 'Complete', { engine, limit: 8_000 });

  assert.equal(engine.state, 'Complete', 'an empty Loop must not end the show in error');
  const errors = hud.events.filter((event) => event.type === 'error');
  assert.deepEqual(errors, [], `a skipped Loop is not an error: ${JSON.stringify(errors)}`);
  const missing = hud.events.filter((event) => event.type === 'missingLoop');
  assert.equal(missing.length, 1, 'the performer is told the Loop was empty');
  assert.equal(missing[0].source, 'Source');
  assert.equal(missing[0].loop, 'Loop A');
});

test('Cancel immediately stops and disarms the in-flight recording', async () => {
  const { fake, engine } = await makeNorthernEngine();
  await drive(fake, async () => (await fake.getSlot('ARR-Guitar-V1', 1)).isRecording, {
    engine,
  });
  assert.equal(await engine.cancelRecording(), true);
  assert.equal((await fake.getSlot('ARR-Guitar-V1', 1)).isRecording, false);
  assert.equal((await fake.getSlot('ARR-Guitar-V1', 1)).hasClip, false);
  assert.equal((await fake.findTracks()).find((track) => track.name === 'ARR-Guitar-V1').armed, false);
});

test('Re-record keeps the old loop playing until completion then rotates scratch', async () => {
  const compiled = simpleCompiled({
    actions: [
      { id: 'record', type: 'recordLoop', bar: 1, durationBars: 1, source: 'Source', loop: 'Loop A', onFinish: 'play' },
      { id: 'planned-rerecord', type: 'recordLoop', bar: 8, durationBars: 1, source: 'Source', loop: 'Loop A', onFinish: 'store' },
    ],
  });
  const fake = new FakeLive({ tempo: 118 });
  await provision(fake, compiled);
  const engine = new PerformanceEngine({ adapter: fake, compiled });
  await engine.start();
  await drive(fake, () => fake.timeline.some((event) => event.kind === 'recordComplete'), { engine });
  const oldTrack = engine.bindings.loops.Source['Loop A'].track;
  assert.equal((await fake.getSlot(oldTrack, 1)).isPlaying, true);
  const pending = await engine.reRecordLast();
  assert.equal(pending.oldTrack, oldTrack);
  assert.equal((await fake.getSlot(oldTrack, 1)).isPlaying, true);
  await drive(fake, () => engine.bindings.loops.Source['Loop A'].track !== oldTrack, { engine });
  assert.equal(engine.bindings.loops.Source['Loop A'].track, 'ARR-Source-Scratch');
  assert.equal(engine.bindings.scratch.Source.track, oldTrack);
  assert.equal((await fake.getSlot(oldTrack, 1)).isPlaying, false);
  assert.equal((await fake.getSlot(oldTrack, 1)).hasClip, false);
  assert.equal((await fake.getSlot('ARR-Source-Scratch', 1)).isPlaying, true);
});

// V3, second defect — NOT reproduced, and this test does not claim to pin it.
//
// The plan records that on 2026-09-04 a `slot.empty` from an unrelated action
// took a queued re-record down with it. The obvious mechanism is ordering:
// tick() runs `scheduler.tick` before `recovery.update`, so a throw from the
// scheduler skips the recovery for that tick. Two attempts failed to reproduce
// it that way — one with a loosely-timed throw, and this one aimed exactly at
// the tick the re-record was due to complete on. `recovery.update()` tolerates
// a missed tick by design: it retires a pending re-record only once the
// replacement is neither playing, recording, nor triggered, and skipping a
// single tick never gets it there.
//
// The likeliest explanation is that the 2026-09-04 symptom WAS the first defect
// — the `slot.empty` came from the scheduled Play over the emptied Loop, and
// the "unrelated" recovery was that same Loop's. If so it is fixed above, and
// there was never a second defect. That is a hypothesis, not a finding.
//
// The property below is worth holding regardless, so the test stays: a
// scheduler failure must not cost a pending re-record. It passes today without
// any change, so it guards rather than proves.
test('a scheduler error does not abandon a re-record that was due on the same tick', async () => {
  const compiled = simpleCompiled({
    actions: [
      { id: 'record', type: 'recordLoop', bar: 1, durationBars: 1, source: 'Source', loop: 'Loop A', onFinish: 'play' },
      { id: 'planned-rerecord', type: 'recordLoop', bar: 8, durationBars: 1, source: 'Source', loop: 'Loop A', onFinish: 'store' },
    ],
  });
  const fake = new FakeLive({ tempo: 118 });
  await provision(fake, compiled);
  const hud = new HudEventLog();
  const engine = new PerformanceEngine({ adapter: fake, compiled, hud });
  await engine.start();
  await drive(fake, () => fake.timeline.some((event) => event.kind === 'recordComplete'), { engine });
  const oldTrack = engine.bindings.loops.Source['Loop A'].track;
  const pending = await engine.reRecordLast();

  // Aim the failure at exactly the tick the re-record is due to complete on.
  // Anywhere else and the recovery simply catches up on the following tick,
  // which is why a vaguely-timed error does not reproduce this at all.
  const realTick = engine.scheduler.tick.bind(engine.scheduler);
  let injected = false;
  engine.scheduler.tick = async (transport) => {
    if (!injected && transport.beats + EPSILON >= pending.completionBeat) {
      injected = true;
      throw new AdapterError('slot.empty', 'bulk slot launch requires an existing clip', {});
    }
    return realTick(transport);
  };
  for (let count = 0; count < 2_000 && !injected; count += 1) {
    try {
      await fake.advanceBeats(0.5);
    } catch (error) {
      if (error?.code !== 'slot.empty') throw error;
    }
  }
  assert.equal(injected, true, 'the error has to land on the tick the re-record was due');
  engine.scheduler.tick = realTick;

  await drive(fake, () => (
    engine.bindings.loops.Source['Loop A'].track !== oldTrack
    || hud.events.some((event) => event.type === 'rerecordFailed')
  ), { engine });
  assert.deepEqual(
    hud.events.filter((event) => event.type === 'rerecordFailed'),
    [],
    'an unrelated error must not retire a pending re-record',
  );
  assert.equal(engine.bindings.loops.Source['Loop A'].track, 'ARR-Source-Scratch');
});

test('Re-record uses the shared absolute 7/8 next-bar boundary', async () => {
  const show = normalizePlan({
    schemaVersion: 1,
    name: '7/8 re-record',
    songs: [{
      id: 'seven-eight-rerecord',
      name: 'Seven eight re-record',
      bpm: 118,
      timeSig: { num: 7, den: 8 },
      sources: [{ alias: 'Source', type: 'audio', loops: ['Loop A'] }],
      assets: [],
      parts: [{
        id: 'capture',
        name: 'Capture',
        bars: 8,
        actions: [
          {
            id: 'record',
            type: 'recordLoop',
            bar: 1,
            durationBars: 1,
            source: 'Source',
            loop: 'Loop A',
            onFinish: 'play',
          },
          {
            id: 'planned-rerecord',
            type: 'recordLoop',
            bar: 8,
            durationBars: 1,
            source: 'Source',
            loop: 'Loop A',
            onFinish: 'store',
          },
        ],
      }],
      arrangement: ['capture'],
      transition: { mode: 'wait' },
    }],
  });
  const compiled = compileSong(show.songs[0]);
  const fake = new FakeLive({ tempo: 118, sigNum: 7, sigDen: 8 });
  await provision(fake, compiled);
  const engine = new PerformanceEngine({ adapter: fake, compiled });
  await engine.start();
  await drive(fake, () => fake.timeline.some(({ kind }) => kind === 'recordComplete'), { engine });
  fake.transport.beats = 10.25;

  const pending = await engine.reRecordLast();

  assert.equal(pending.completionBeat, 14);
  assert.equal(fake.timeline.findLast(({ kind }) => kind === 'slotQueued')?.at, 10.5);
  await engine.panic();
});

test('A rotated scratch is empty and can immediately host another re-record', async () => {
  const compiled = simpleCompiled({
    actions: [
      { id: 'record', type: 'recordLoop', bar: 1, durationBars: 1, source: 'Source', loop: 'Loop A', onFinish: 'play' },
      { id: 'planned-rerecord', type: 'recordLoop', bar: 8, durationBars: 1, source: 'Source', loop: 'Loop A', onFinish: 'store' },
    ],
  });
  const fake = new FakeLive({ tempo: 118 });
  await provision(fake, compiled);
  const engine = new PerformanceEngine({ adapter: fake, compiled });
  await engine.start();
  await drive(fake, () => fake.timeline.some((event) => event.kind === 'recordComplete'), { engine });

  const first = await engine.reRecordLast();
  await drive(fake, () => engine.bindings.loops.Source['Loop A'].track === first.newTrack, { engine });
  const rotatedScratch = engine.bindings.scratch.Source.track;
  assert.equal((await fake.getSlot(rotatedScratch, first.slot)).hasClip, false);

  const second = await engine.reRecordLast();
  assert.equal(second.newTrack, rotatedScratch);
  await drive(fake, async () => (await fake.getSlot(rotatedScratch, second.slot)).isRecording, { engine });
});

test('Cancel during re-record preserves the valid loop binding and frees scratch', async () => {
  const compiled = simpleCompiled({
    actions: [
      { id: 'record', type: 'recordLoop', bar: 1, durationBars: 1, source: 'Source', loop: 'Loop A', onFinish: 'play' },
      { id: 'planned-rerecord', type: 'recordLoop', bar: 8, durationBars: 1, source: 'Source', loop: 'Loop A', onFinish: 'store' },
    ],
  });
  const fake = new FakeLive({ tempo: 118 });
  await provision(fake, compiled);
  const engine = new PerformanceEngine({ adapter: fake, compiled });
  await engine.start();
  await drive(fake, () => fake.timeline.some((event) => event.kind === 'recordComplete'), { engine });
  const originalTrack = engine.bindings.loops.Source['Loop A'].track;
  const scratchTrack = engine.bindings.scratch.Source.track;
  await engine.reRecordLast();
  await drive(fake, async () => (await fake.getSlot(scratchTrack, 1)).isRecording, { engine });

  assert.equal(await engine.cancelRecording(), true);
  assert.equal(engine.bindings.loops.Source['Loop A'].track, originalTrack);
  assert.equal(engine.bindings.scratch.Source.track, scratchTrack);
  assert.equal((await fake.getSlot(originalTrack, 1)).isPlaying, true);
  assert.deepEqual(await fake.getSlot(scratchTrack, 1), {
    name: '',
    hasClip: false,
    hasStopButton: false,
    isRecording: false,
    isPlaying: false,
    isTriggered: false,
    lengthBeats: 0,
    filePath: '',
  });
});

test('capture metronome runs through lead-in and turns off after the final recording', async () => {
  const compiled = simpleCompiled({
    actions: [{
      id: 'record',
      type: 'recordLoop',
      bar: 1,
      durationBars: 1,
      source: 'Source',
      loop: 'Loop A',
      onFinish: 'play',
    }],
    bars: 2,
  });
  const fake = new FakeLive({ tempo: 118 });
  await provision(fake, compiled);
  const engine = new PerformanceEngine({ adapter: fake, compiled });
  await engine.start();
  assert.equal(await fake.getMetronome(), true);
  await drive(fake, () => fake.timeline.some(({ kind, enabled }) => (
    kind === 'metronome' && enabled === false
  )), { engine });
  assert.equal(await fake.getMetronome(), false);
  assert.deepEqual(fake.timeline.filter(({ kind }) => kind === 'metronome'), [
    { beat: 0, kind: 'metronome', enabled: true },
    { beat: 8, kind: 'metronome', enabled: false },
  ]);
});

test('capture metronome enable lands inside the beat before the lead-in downbeat under sparse frame ticks', async () => {
  // Live-smoke: in the real ten-song run the engine frame listener went
  // unserviced from beat 2.0 to 4.29 while slow adapter awaits held it, so
  // the frame-cadence enable landed AFTER the lead-in downbeat and Live's
  // first lead-in click never sounded. Mimic that starvation by servicing
  // the engine frame listener only every ~2.5 beats while the independent
  // timed-action pump keeps the full tick cadence.
  const compiled = simpleCompiled({
    actions: [{
      id: 'record',
      type: 'recordLoop',
      bar: 2,
      durationBars: 1,
      source: 'Source',
      loop: 'Loop A',
      onFinish: 'play',
    }],
    bars: 3,
  });
  const fake = new FakeLive({ tempo: 118 });
  await provision(fake, compiled);
  const onTransportTick = fake.onTransportTick.bind(fake);
  let registrations = 0;
  fake.onTransportTick = async (listener) => {
    registrations += 1;
    // engine.start registers its frame-tick listener first; starve only it.
    if (registrations !== 1) return onTransportTick(listener);
    let lastServicedBeat = Number.NEGATIVE_INFINITY;
    return onTransportTick(async (tickTransport) => {
      if (tickTransport.beats < lastServicedBeat + 2.5) return;
      lastServicedBeat = tickTransport.beats;
      await listener(tickTransport);
    });
  };
  const hud = new HudEventLog();
  const engine = new PerformanceEngine({ adapter: fake, compiled, hud });
  await engine.start();
  for (let step = 0; step < 24; step += 1) await fake.advanceBeats(0.25);

  // Count-in bar [0,4), Part [4,16), record target 8 — lead-in bar [4,8).
  const passageStartBeat = 4;
  const enables = fake.timeline.filter(({ kind, enabled }) => kind === 'metronome' && enabled === true);
  assert.equal(enables.length, 1);
  assert.ok(
    enables[0].beat > passageStartBeat - 1,
    `metronome enable at beat ${enables[0].beat} would click in the bar before the lead-in`,
  );
  assert.ok(
    enables[0].beat < passageStartBeat,
    `metronome enable at beat ${enables[0].beat} missed the lead-in downbeat`,
  );
  const hudOn = hud.events.filter(({ type }) => type === 'captureMetronomeOn');
  assert.equal(hudOn.length, 1);
  assert.equal(hudOn[0].startBeat, passageStartBeat);
  assert.equal(hudOn[0].endBeat, 12);
  assert.deepEqual(engine.scheduler.errors, []);
  await engine.panic();
});

test('a hold-block rebuild dropping a future capture passage cancels its staged metronome enable', async () => {
  const show = normalizePlan({
    schemaVersion: 1,
    name: 'Hold-blocked staged enable',
    songs: [{
      id: 'hold-blocked-enable',
      name: 'Hold-blocked enable',
      bpm: 118,
      timeSig: { num: 4, den: 4 },
      captureMetronome: 'allRecords',
      sources: [{ alias: 'Source', type: 'audio', loops: ['Loop A'] }],
      assets: [],
      parts: [
        {
          id: 'hold',
          name: 'Hold',
          bars: 1,
          actions: [{ id: 'hold-end', type: 'holdAtEnd', bar: 1 }],
        },
        {
          id: 'capture',
          name: 'Capture',
          bars: 2,
          actions: [{
            id: 'record-after-hold',
            type: 'recordLoop',
            bar: 1,
            durationBars: 1,
            source: 'Source',
            loop: 'Loop A',
            onFinish: 'play',
          }],
        },
      ],
      arrangement: ['hold', 'capture'],
      transition: { mode: 'wait' },
    }],
  });
  const compiled = compileSong(show.songs[0]);
  const fake = new FakeLive({ tempo: 118 });
  await provision(fake, compiled);
  const engine = new PerformanceEngine({ adapter: fake, compiled });
  await engine.start();
  // The future capture passage [4,12) staged its metronome enable at 3.5.
  assert.equal(engine.stagedCaptureMetronomeEnables.size, 1);

  // The first tick applies the hold block; the rebuild that drops the
  // passage must also cancel its staged enable.
  await fake.advanceBeats(0.25);
  assert.equal(engine.stagedCaptureMetronomeEnables.size, 0);
  for (let step = 0; step < 23; step += 1) await fake.advanceBeats(0.25);

  assert.equal(await fake.getMetronome(), false);
  assert.equal(
    fake.timeline.some(({ kind, enabled }) => kind === 'metronome' && enabled === true),
    false,
  );
  await engine.panic();
});

test('capture metronome can be kept through the show or explicitly disabled', async () => {
  const actions = [{
    id: 'record',
    type: 'recordLoop',
    bar: 1,
    durationBars: 1,
    source: 'Source',
    loop: 'Loop A',
    onFinish: 'play',
  }];
  const keepCompiled = simpleCompiled({ actions, bars: 2, captureMetronome: 'always' });
  const keepFake = new FakeLive({ tempo: 118 });
  await provision(keepFake, keepCompiled);
  const keepEngine = new PerformanceEngine({ adapter: keepFake, compiled: keepCompiled });
  await keepEngine.start();
  await drive(keepFake, () => keepFake.timeline.some(({ kind }) => kind === 'recordComplete'), {
    engine: keepEngine,
  });
  assert.equal(await keepFake.getMetronome(), true);
  await keepEngine.panic();
  assert.equal(await keepFake.getMetronome(), false);

  const offCompiled = simpleCompiled({ actions, bars: 2, captureMetronome: 'off' });
  const offFake = new FakeLive({ tempo: 118 });
  await offFake.setMetronome(true);
  await provision(offFake, offCompiled);
  const offEngine = new PerformanceEngine({ adapter: offFake, compiled: offCompiled });
  await offEngine.start();
  assert.equal(await offFake.getMetronome(), false);
});

test('Panic mid-ramp clears work, stops controlled tracks, and preserves transport and thru', async () => {
  const compiled = simpleCompiled({
    actions: [
      { id: 'monitor', type: 'monitorOn', bar: 1, durationBars: 3, source: 'Source' },
      { id: 'ramp', type: 'rampParam', bar: 1, durationBars: 4, target: 'Filter Macro', from: 0, to: 1 },
    ],
    bars: 4,
  });
  const fake = new FakeLive({ tempo: 118, directMonitoring: false });
  await provision(fake, compiled);
  const engine = new PerformanceEngine({ adapter: fake, compiled });
  await engine.start();
  await drive(fake, () => engine.scheduler.activeRamps.length === 1, { engine });
  assert.equal((await fake.findTracks()).find((track) => track.name === 'Source').thru, true);
  const result = await engine.panic();
  assert.equal(engine.state, 'Panic');
  assert.equal(result.transportPlaying, true);
  assert.deepEqual(engine.scheduler.activeRamps, []);
  assert.equal((await fake.findTracks()).find((track) => track.name === 'Source').thru, true);
  assert.equal(fake.transportListeners.size, 0);
});

test('runtime bindings can target M9 song-scoped provisioned track names', () => {
  const compiled = simpleCompiled({
    actions: [{
      id: 'record',
      type: 'recordLoop',
      bar: 1,
      durationBars: 1,
      source: 'Source',
      loop: 'Loop A',
      onFinish: 'play',
    }],
    bars: 1,
  });
  const bindings = createRuntimeBindings(compiled, {
    voiceTrack: (source, voice) => `ARR-scenario-${source}-V${voice}`,
    scratchTrack: (source) => `ARR-scenario-${source}-Scratch`,
  });

  assert.equal(bindings.loops.Source['Loop A'].track, 'ARR-scenario-Source-V1');
});

test('capture lanes are pre-armed and a scheduled Stop Button disarms only its lane', async () => {
  const compiled = simpleCompiled({
    actions: [
      {
        id: 'record',
        type: 'recordLoop',
        bar: 1,
        durationBars: 1,
        source: 'Source',
        loop: 'Loop A',
        onFinish: 'play',
      },
      { id: 'stop', type: 'stopLoop', bar: 2, source: 'Source', loop: 'Loop A' },
    ],
    bars: 2,
  });
  const fake = new FakeLive({ tempo: 118 });
  await provision(fake, compiled);
  const engine = new PerformanceEngine({ adapter: fake, compiled });
  await engine.start();
  await drive(fake, () => fake.pending.some(({ kind }) => kind === 'trackStop'), { engine });

  assert.equal((await fake.inspectTrack('ARR-Source-V1')).armed, false);
});

test('same-target timed actions are staged before a slow Stop read-back', async () => {
  const compiled = simpleCompiled({
    actions: [
      {
        id: 'record',
        type: 'recordLoop',
        bar: 1,
        durationBars: 1,
        source: 'Source',
        loop: 'Loop A',
        onFinish: 'play',
      },
      { id: 'stop', type: 'stopLoop', bar: 2, source: 'Source', loop: 'Loop A' },
      { id: 'monitor-off', type: 'monitorOff', bar: 2, source: 'Source' },
    ],
    bars: 2,
  });
  const fake = new FakeLive({ tempo: 118, directMonitoring: false });
  await provision(fake, compiled);
  await fake.setThru('Source', true);

  const originalQueueStop = fake.queueStopTrack.bind(fake);
  let releaseStop;
  const stopReadback = new Promise((resolve) => { releaseStop = resolve; });
  let reportStop;
  const stopCalled = new Promise((resolve) => { reportStop = resolve; });
  fake.queueStopTrack = async (...args) => {
    const result = await originalQueueStop(...args);
    reportStop();
    await stopReadback;
    return result;
  };

  const engine = new PerformanceEngine({ adapter: fake, compiled });
  await engine.start();
  assert.equal(fake.transportListeners.size, 3);
  await fake.advanceBeats(3);
  await fake.advanceBeats(1);

  const atBeatFour = await fake.getTransport();
  const slowTick = engine.scheduler.tick({ ...atBeatFour, beats: 6 });
  await stopCalled;
  assert.deepEqual(
    engine.scheduler.timed.map(({ at, event }) => ({ at, actionId: event.actionId })),
    [{ at: 8, actionId: 'monitor-off' }],
  );

  await engine.scheduler.processTimed({ ...atBeatFour, beats: 8 });
  // The capture window (lead-in through record end) spans beats 0-8 and holds
  // the gate open over the planned monitor-off; the engine drops that overlay
  // half a beat past the window end (boundary clearance keeps gate writes
  // off the launch-critical bar instants). Drive beats past that point.
  await engine.updateCaptureMonitor({ ...atBeatFour, beats: 8.5 });
  assert.equal((await fake.inspectTrack('Source')).thru, false);

  releaseStop();
  await slowTick;
  await engine.panic();
  assert.equal(fake.transportListeners.size, 0);
});

test('the bar-queue transport path advances while engine and timed ticks are blocked', async () => {
  const compiled = simpleCompiled({
    actions: [
      {
        id: 'record',
        type: 'recordLoop',
        bar: 1,
        durationBars: 1,
        source: 'Source',
        loop: 'Loop A',
        onFinish: 'play',
      },
      { id: 'stop', type: 'stopLoop', bar: 2, source: 'Source', loop: 'Loop A' },
      {
        id: 'record-b',
        type: 'recordLoop',
        bar: 3,
        durationBars: 1,
        source: 'Source',
        loop: 'Loop B',
        onFinish: 'play',
      },
    ],
    bars: 3,
    loops: ['Loop A', 'Loop B'],
  });
  const fake = new FakeLive({ tempo: 118 });
  await provision(fake, compiled);
  const engine = new PerformanceEngine({ adapter: fake, compiled });
  await engine.start();

  const originalQueueStop = fake.queueStopTrack.bind(fake);
  let releaseStop;
  const stopReadback = new Promise((resolve) => { releaseStop = resolve; });
  let reportStop;
  const stopCalled = new Promise((resolve) => { reportStop = resolve; });
  fake.queueStopTrack = async (...args) => {
    const result = await originalQueueStop(...args);
    reportStop();
    await stopReadback;
    return result;
  };

  const originalProcessTimed = engine.scheduler.processTimed.bind(engine.scheduler);
  let releaseTimed;
  const timedReadback = new Promise((resolve) => { releaseTimed = resolve; });
  let reportTimed;
  const timedCalled = new Promise((resolve) => { reportTimed = resolve; });
  engine.scheduler.processTimed = async (...args) => {
    reportTimed();
    await timedReadback;
    return originalProcessTimed(...args);
  };

  const [engineListener, queueListener, timedListener] = [...fake.transportListeners];
  const transport = await fake.getTransport();
  await queueListener({ ...transport, beats: 0.25 });
  await new Promise((resolve) => setImmediate(resolve));
  await queueListener({ ...transport, beats: 0.5 });
  const slowTick = engineListener({ ...transport, beats: 4.5 });
  await stopCalled;
  assert.equal((await fake.inspectTrack('ARR-Source-V1')).armed, false);
  assert.equal((await fake.getSlot(
    'ARR-Source-V1',
    engine.bindings.loops.Source['Loop A'].stopSlot ?? 0,
  )).hasClip, false);
  const slowTimedTick = timedListener({ ...transport, beats: 4.5 });
  await timedCalled;
  await queueListener({ ...transport, beats: 8.5 });
  await new Promise((resolve) => setImmediate(resolve));
  await queueListener({ ...transport, beats: 8.75 });
  const recordBTriggered = (await fake.getSlot('ARR-Source-V1', 2)).isTriggered;
  const recordBDispatched = engine.scheduler.dispatched.has('part:1:record-b');
  releaseTimed();
  releaseStop();
  await Promise.all([slowTick, slowTimedTick]);
  assert.equal(recordBTriggered, true);
  assert.equal(recordBDispatched, true);
  assert.deepEqual(engine.scheduler.errors, []);
  await engine.panic();
});

test('the bar-queue listener remains available while an earlier launch read-back is pending', async () => {
  const compiled = simpleCompiled({
    actions: [
      {
        id: 'record-a',
        type: 'recordLoop',
        bar: 1,
        durationBars: 1,
        source: 'Source',
        loop: 'Loop A',
        onFinish: 'play',
      },
      {
        id: 'record-b',
        type: 'recordLoop',
        bar: 2,
        durationBars: 1,
        source: 'Source',
        loop: 'Loop B',
        onFinish: 'play',
      },
    ],
    bars: 2,
    loops: ['Loop A', 'Loop B'],
  });
  const fake = new FakeLive({ tempo: 118 });
  await provision(fake, compiled);
  const engine = new PerformanceEngine({ adapter: fake, compiled });
  await engine.start();

  const originalFireSlot = fake.fireSlot.bind(fake);
  const calls = [];
  let releaseFirst;
  const firstReadback = new Promise((resolve) => { releaseFirst = resolve; });
  let reportFirst;
  const firstCalled = new Promise((resolve) => { reportFirst = resolve; });
  fake.fireSlot = async (...args) => {
    calls.push(args[1]);
    const result = await originalFireSlot(...args);
    if (args[1] === 1) {
      reportFirst();
      await firstReadback;
    }
    return result;
  };

  const [, queueListener] = [...fake.transportListeners];
  const transport = await fake.getTransport();
  assert.equal(queueListener({ ...transport, beats: 0.25 }), undefined);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(queueListener({ ...transport, beats: 0.5 }), undefined);
  await firstCalled;
  assert.equal(queueListener({ ...transport, beats: 4.25 }), undefined);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(queueListener({ ...transport, beats: 4.5 }), undefined);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(calls, [1, 2]);
  assert.equal(engine.scheduler.dispatched.has('part:1:record-b'), true);

  releaseFirst();
  await Promise.all([...engine.queueTickWork]);
  assert.deepEqual(engine.scheduler.errors, []);
  await engine.panic();
});

test('atomic record dispatch queues the first capture on its first lookahead observation', async () => {
  const compiled = simpleCompiled({
    actions: [{
      id: 'first-record',
      type: 'recordLoop',
      bar: 1,
      durationBars: 1,
      source: 'Source',
      loop: 'Loop A',
      onFinish: 'play',
    }],
    bars: 2,
  });
  const fake = new FakeLive({ tempo: 240 });
  await provision(fake, compiled);
  const originalArmAndFireSlots = fake.armAndFireSlots.bind(fake);
  let launchRequests;
  fake.armAndFireSlots = async (requests) => {
    launchRequests = structuredClone(requests);
    return originalArmAndFireSlots(requests);
  };
  const engine = new PerformanceEngine({ adapter: fake, compiled });
  await engine.start();

  const [, queueListener] = [...fake.transportListeners];
  const transport = await fake.getTransport();
  queueListener({ ...transport, beats: 0.625 });
  await Promise.all([...engine.queueTickWork]);

  const assignment = engine.bindings.loops.Source['Loop A'];
  assert.equal((await fake.getSlot(assignment.track, assignment.slot)).isTriggered, true);
  assert.equal(launchRequests.length, 1);
  assert.equal(launchRequests[0].options.targetBeat, 4);
  assert.equal(engine.scheduler.dispatched.has('part:1:first-record'), true);
  assert.equal(engine.scheduler.recordPreparations.size, 0);
  assert.deepEqual(engine.scheduler.errors, []);
  await engine.panic();
});

test('the independent queue listener prequeues final Stop Buttons while the main tick is blocked', async () => {
  const compiled = simpleCompiled({ actions: [], bars: 2 });
  const fake = new FakeLive({ tempo: compiled.song.bpm });
  await provision(fake, compiled);
  let reportFinalStop;
  const finalStopQueued = new Promise((resolve) => { reportFinalStop = resolve; });
  const engine = new PerformanceEngine({
    adapter: fake,
    compiled,
    onFinalBoundaryApproach: async (event) => reportFinalStop(event),
  });
  await engine.start();
  await fake.advanceBeats(4);

  let releaseMainTick;
  const blocked = new Promise((resolve) => { releaseMainTick = resolve; });
  engine.tick = async () => blocked;
  fake.transport.beats = engine.scheduler.partEndBeat(0) - 1;
  const emitted = fake.emitTransport();
  const event = await Promise.race([
    finalStopQueued,
    new Promise((_, reject) => setTimeout(() => reject(new Error('final Stop Button prequeue blocked')), 50)),
  ]);
  releaseMainTick();
  await emitted;

  assert.equal(event.boundaryBeat, engine.scheduler.partEndBeat(0));
  assert.equal(engine.finalBoundaryStopQueued, true);
});

test('bulk playback omits a clip whose finite recording auto-plays at that boundary', async () => {
  const show = normalizePlan({
    schemaVersion: 1,
    name: 'Auto-play handoff',
    songs: [{
      id: 'handoff',
      name: 'Handoff',
      bpm: 118,
      timeSig: { num: 4, den: 4 },
      sources: [
        { alias: 'Earlier', type: 'audio', loops: ['Earlier A'] },
        { alias: 'Handoff', type: 'midi', loops: ['Handoff A'] },
      ],
      assets: [],
      parts: [{
        id: 'part',
        name: 'Part',
        bars: 4,
        actions: [
          { id: 'earlier-record', type: 'recordLoop', bar: 1, durationBars: 1, source: 'Earlier', loop: 'Earlier A', onFinish: 'play' },
          { id: 'handoff-record', type: 'recordLoop', bar: 2, durationBars: 1, source: 'Handoff', loop: 'Handoff A', onFinish: 'play' },
          { id: 'earlier-play', type: 'playLoop', bar: 3, source: 'Earlier', loop: 'Earlier A' },
          { id: 'handoff-play', type: 'playLoop', bar: 3, source: 'Handoff', loop: 'Handoff A' },
        ],
      }],
      arrangement: ['part'],
      transition: { mode: 'wait' },
    }],
  });
  const compiled = compileSong(show.songs[0]);
  const fake = new FakeLive({ tempo: 118 });
  await provision(fake, compiled);
  const bulkRequests = [];
  fake.fireSlots = async (requests) => {
    bulkRequests.push(requests.map(({ track, slot }) => ({ track, slot })));
    return Promise.all(requests.map(({ track, slot, options }) => (
      fake.fireSlot(track, slot, options)
    )));
  };
  const hud = new HudEventLog();
  const engine = new PerformanceEngine({ adapter: fake, compiled, hud });

  await engine.start();
  await drive(fake, () => bulkRequests.length === 1, { engine });

  assert.deepEqual(bulkRequests, [[{ track: 'ARR-Earlier-V1', slot: 1 }]]);
  assert.equal(hud.events.some(({ actionId, readback }) => (
    actionId === 'handoff-play' && readback?.autoPlayHandoff === true
  )), true);
  assert.deepEqual(engine.scheduler.errors, []);
  await engine.panic();
});

test('resumed completed capture uses the explicit single play dispatch', async () => {
  const compiled = simpleCompiled({
    bars: 3,
    actions: [
      { id: 'record', type: 'recordLoop', bar: 1, durationBars: 1, source: 'Source', loop: 'Loop A', onFinish: 'play' },
      { id: 'play', type: 'playLoop', bar: 2, source: 'Source', loop: 'Loop A' },
    ],
  });
  const fake = new FakeLive({ tempo: compiled.song.bpm });
  await provision(fake, compiled);
  const bindings = createRuntimeBindings(compiled);
  const assignment = seedCompletedLoop(fake, bindings, 'Source', 'Loop A');
  fake.timeline.length = 0;
  const hud = new HudEventLog();
  const engine = new PerformanceEngine({
    adapter: fake,
    compiled,
    bindings,
    hud,
    completedCaptureActionIds: ['record'],
  });

  await engine.start();
  await drive(fake, () => hud.events.some(({ type, actionId }) => (
    type === 'actionQueued' && actionId === 'play'
  )), { engine });
  await Promise.all([...engine.queueTickWork]);

  assert.equal(fake.timeline.some(({ kind, track, slot }) => (
    kind === 'slotQueued' && track === assignment.track && slot === assignment.slot
  )), true, JSON.stringify({
    runtimeError: engine.runtimeError,
    lastTrackLaunch: engine.scheduler.lastTrackLaunch.get(assignment.track),
    timeline: fake.timeline,
    hud: hud.events,
  }));
  assert.equal(hud.events.some(({ actionId, readback }) => (
    actionId === 'play' && readback?.autoPlayHandoff === true
  )), false);
  await engine.panic();
});

test('resumed completed captures use the explicit bulk play dispatch', async () => {
  const show = normalizePlan({
    schemaVersion: 1,
    name: 'Resumed bulk playback',
    songs: [{
      id: 'resumed',
      name: 'Resumed',
      bpm: 118,
      timeSig: { num: 4, den: 4 },
      captureMetronome: 'off',
      sources: [
        { alias: 'Tone', type: 'audio', loops: ['Tone A'] },
        { alias: 'Keys', type: 'midi', loops: ['Keys A'] },
      ],
      assets: [],
      parts: [{
        id: 'part',
        name: 'Part',
        bars: 3,
        actions: [
          { id: 'record-tone', type: 'recordLoop', bar: 1, durationBars: 1, source: 'Tone', loop: 'Tone A', onFinish: 'play' },
          { id: 'record-keys', type: 'recordLoop', bar: 1, durationBars: 1, source: 'Keys', loop: 'Keys A', onFinish: 'play' },
          { id: 'play-tone', type: 'playLoop', bar: 2, source: 'Tone', loop: 'Tone A' },
          { id: 'play-keys', type: 'playLoop', bar: 2, source: 'Keys', loop: 'Keys A' },
        ],
      }],
      arrangement: ['part'],
      transition: { mode: 'wait' },
    }],
  });
  const compiled = compileSong(show.songs[0]);
  const fake = new FakeLive({ tempo: compiled.song.bpm });
  await provision(fake, compiled);
  const bindings = createRuntimeBindings(compiled);
  const tone = seedCompletedLoop(fake, bindings, 'Tone', 'Tone A');
  const keys = seedCompletedLoop(fake, bindings, 'Keys', 'Keys A');
  const bulkRequests = [];
  fake.fireSlots = async (requests) => {
    bulkRequests.push(requests.map(({ track, slot }) => ({ track, slot })));
    return Promise.all(requests.map(({ track, slot, options }) => (
      fake.fireSlot(track, slot, options)
    )));
  };
  const engine = new PerformanceEngine({
    adapter: fake,
    compiled,
    bindings,
    completedCaptureActionIds: ['record-tone', 'record-keys'],
  });

  await engine.start();
  await drive(fake, () => bulkRequests.length === 1, { engine });

  assert.deepEqual(bulkRequests, [[
    { track: tone.track, slot: tone.slot },
    { track: keys.track, slot: keys.slot },
  ]]);
  assert.deepEqual(engine.scheduler.errors, []);
  await engine.panic();
});

test('same-beat Source recordings are armed first and fired without serial read-back delay', async () => {
  const show = normalizePlan({
    schemaVersion: 1,
    name: 'Simultaneous Sources',
    songs: [{
      id: 'simultaneous',
      name: 'Simultaneous',
      bpm: 118,
      timeSig: { num: 4, den: 4 },
      sources: [
        { alias: 'Tone', type: 'audio', loops: ['Tone 1'] },
        { alias: 'Keys', type: 'midi', loops: ['Keys 1'] },
      ],
      assets: [],
      parts: [{
        id: 'capture',
        name: 'Capture',
        bars: 1,
        actions: [
          { id: 'tone', type: 'recordLoop', bar: 1, durationBars: 1, source: 'Tone', loop: 'Tone 1', onFinish: 'play' },
          { id: 'keys', type: 'recordLoop', bar: 1, durationBars: 1, source: 'Keys', loop: 'Keys 1', onFinish: 'play' },
        ],
      }],
      arrangement: ['capture'],
      transition: { mode: 'wait' },
    }],
  });
  const compiled = compileSong(show.songs[0]);
  const fake = new FakeLive({ tempo: 118 });
  await provision(fake, compiled);

  const originalFireSlot = fake.fireSlot.bind(fake);
  let releaseFirst;
  const firstReadback = new Promise((resolve) => { releaseFirst = resolve; });
  let reportSecond;
  const secondIssued = new Promise((resolve) => { reportSecond = resolve; });
  const calls = [];
  fake.fireSlot = async (...args) => {
    calls.push(args[0]);
    const callNumber = calls.length;
    if (callNumber === 2) reportSecond();
    const result = await originalFireSlot(...args);
    if (callNumber === 1) await firstReadback;
    return result;
  };

  const hud = new HudEventLog();
  const engine = new PerformanceEngine({ adapter: fake, compiled, hud });
  await engine.start();
  const [, queueListener] = [...fake.transportListeners];
  const transport = await fake.getTransport();
  queueListener({ ...transport, beats: 0.375 });
  const issuedTogether = await Promise.race([
    secondIssued.then(() => true),
    new Promise((resolve) => setTimeout(() => resolve(false), 50)),
  ]);
  releaseFirst();
  await Promise.all([...engine.queueTickWork]);

  assert.equal(issuedTogether, true);
  assert.deepEqual(calls.sort(), ['ARR-Keys-V1', 'ARR-Tone-V1']);
  assert.deepEqual(hud.events.filter(({ type, phase }) => (
    type === 'recordingLaneArm' && phase === 'dispatch'
  )).map(({ actionId }) => actionId).sort(), ['keys', 'tone']);
});

test('single loop dispatch uses the same record, play, and stop batch seams', async () => {
  const scheduler = Object.create(Scheduler.prototype);
  const calls = [];
  scheduler.dispatch = async (event) => calls.push(`legacy:${event.kind}`);
  scheduler.dispatchRecordBatch = async () => calls.push('batch:recordLoop');
  scheduler.dispatchPlayBatch = async () => calls.push('batch:playLoop');
  scheduler.dispatchStopBatch = async () => calls.push('batch:stopLoop');

  for (const kind of ['recordLoop', 'playLoop', 'stopLoop']) {
    await scheduler.dispatchKindBatch([{ event: { kind }, targetBeat: 4 }]);
  }

  assert.deepEqual(calls, [
    'batch:recordLoop',
    'batch:playLoop',
    'batch:stopLoop',
  ]);
});

test('scheduler HUD assignments use the fixed binding display label', () => {
  const scheduler = Object.create(Scheduler.prototype);
  scheduler.bindings = {
    sources: {
      Keys: {
        track: 'ARR-S1-MIDI',
        sourceBankLabel: 'All Ins / All Channels',
      },
    },
    assets: {},
  };
  assert.deepEqual(scheduler.hudAssignment({ kind: 'monitorOn', source: 'Keys' }), {
    source: 'Keys',
    sourceBankLabel: 'All Ins / All Channels',
    laneLabel: 'Keys · All Ins / All Channels',
    track: 'ARR-S1-MIDI',
  });
});

test('dispatch HUD timestamps use the authoritative scheduler observation without transport I/O', async () => {
  const scheduler = Object.create(Scheduler.prototype);
  let transportReads = 0;
  scheduler.adapter = {
    getTransport: async () => { transportReads += 1; throw new Error('unexpected transport read'); },
    armAndFireSlots: async () => [{ armed: true, isTriggered: true }],
  };
  scheduler.bindings = {
    loops: { Source: { Loop: { track: 'ARR-L1-Audio', slot: 0, stopSlot: 8 } } },
  };
  scheduler.barBeats = 4;
  scheduler.currentRunRecordingKeys = new Set();
  scheduler.eventLookaheadBeats = () => 0.5;
  scheduler.hudAssignment = () => ({});
  scheduler.dispatchGuardedLaunches = async (_launches, operation) => operation([{}]);
  const events = [];
  scheduler.hud = { emit: (type, detail, beat) => events.push({ type, detail, beat }) };

  await scheduler.dispatchRecordBatch([{
    event: {
      actionId: 'record', kind: 'recordLoop', partId: 'part', occurrence: 1,
      source: 'Source', loop: 'Loop', durationBars: 1,
    },
    targetBeat: 4,
    queuedBeat: 3.625,
  }]);

  assert.equal(transportReads, 0);
  assert.equal(events.find(({ type }) => type === 'actionQueued').beat, 3.625);
});

test('same-beat loop stops are disarmed first and queued without serial read-back delay', async () => {
  const show = normalizePlan({
    schemaVersion: 1,
    name: 'Simultaneous Stops',
    songs: [{
      id: 'simultaneous-stops',
      name: 'Simultaneous Stops',
      bpm: 118,
      timeSig: { num: 4, den: 4 },
      sources: [
        { alias: 'Tone', type: 'audio', loops: ['Tone 1'] },
        { alias: 'Keys', type: 'midi', loops: ['Keys 1'] },
      ],
      assets: [],
      parts: [{
        id: 'capture',
        name: 'Capture and Stop',
        bars: 3,
        actions: [
          { id: 'record-tone', type: 'recordLoop', bar: 1, durationBars: 1, source: 'Tone', loop: 'Tone 1', onFinish: 'play' },
          { id: 'record-keys', type: 'recordLoop', bar: 1, durationBars: 1, source: 'Keys', loop: 'Keys 1', onFinish: 'play' },
          { id: 'stop-tone', type: 'stopLoop', bar: 3, source: 'Tone', loop: 'Tone 1' },
          { id: 'stop-keys', type: 'stopLoop', bar: 3, source: 'Keys', loop: 'Keys 1' },
        ],
      }],
      arrangement: ['capture'],
      transition: { mode: 'wait' },
    }],
  });
  const compiled = compileSong(show.songs[0]);
  const fake = new FakeLive({ tempo: 118 });
  await provision(fake, compiled);
  const engine = new PerformanceEngine({ adapter: fake, compiled });
  await engine.start();
  await fake.advanceBeats(3);
  await new Promise((resolve) => setImmediate(resolve));
  await fake.advanceBeats(0.125);
  await fake.advanceBeats(4.875);

  const originalQueueStop = fake.queueStopTrack.bind(fake);
  let releaseFirst;
  const firstReadback = new Promise((resolve) => { releaseFirst = resolve; });
  let reportSecond;
  const secondIssued = new Promise((resolve) => { reportSecond = resolve; });
  const calls = [];
  fake.queueStopTrack = async (...args) => {
    calls.push(args[0]);
    const callNumber = calls.length;
    if (callNumber === 2) reportSecond();
    const result = await originalQueueStop(...args);
    if (callNumber === 1) await firstReadback;
    return result;
  };

  const advance = fake.advanceBeats(3);
  const issuedTogether = await Promise.race([
    secondIssued.then(() => true),
    new Promise((resolve) => setTimeout(() => resolve(false), 50)),
  ]);
  releaseFirst();
  await advance;

  assert.equal(issuedTogether, true);
  assert.deepEqual(calls.sort(), ['ARR-Keys-V1', 'ARR-Tone-V1']);
});

test('same-beat loop plays are fired without serial read-back delay', async () => {
  const show = normalizePlan({
    schemaVersion: 1,
    name: 'Simultaneous Plays',
    songs: [{
      id: 'simultaneous-plays',
      name: 'Simultaneous Plays',
      bpm: 118,
      timeSig: { num: 4, den: 4 },
      sources: [
        { alias: 'Tone', type: 'audio', loops: ['Tone 1'] },
        { alias: 'Keys', type: 'midi', loops: ['Keys 1'] },
      ],
      assets: [],
      parts: [{
        id: 'capture',
        name: 'Capture and Play',
        bars: 3,
        actions: [
          { id: 'record-tone', type: 'recordLoop', bar: 1, durationBars: 1, source: 'Tone', loop: 'Tone 1', onFinish: 'store' },
          { id: 'record-keys', type: 'recordLoop', bar: 1, durationBars: 1, source: 'Keys', loop: 'Keys 1', onFinish: 'store' },
          { id: 'play-tone', type: 'playLoop', bar: 3, source: 'Tone', loop: 'Tone 1' },
          { id: 'play-keys', type: 'playLoop', bar: 3, source: 'Keys', loop: 'Keys 1' },
        ],
      }],
      arrangement: ['capture'],
      transition: { mode: 'wait' },
    }],
  });
  const compiled = compileSong(show.songs[0]);
  const fake = new FakeLive({ tempo: 118 });
  await provision(fake, compiled);
  const engine = new PerformanceEngine({ adapter: fake, compiled });
  await engine.start();
  await fake.advanceBeats(3);
  await fake.advanceBeats(5);

  const originalFireSlot = fake.fireSlot.bind(fake);
  let releaseFirst;
  const firstReadback = new Promise((resolve) => { releaseFirst = resolve; });
  let reportSecond;
  const secondIssued = new Promise((resolve) => { reportSecond = resolve; });
  const calls = [];
  fake.fireSlot = async (...args) => {
    calls.push({ track: args[0], idempotentIfPlaying: args[2]?.idempotentIfPlaying });
    const callNumber = calls.length;
    if (callNumber === 2) reportSecond();
    const result = await originalFireSlot(...args);
    if (callNumber === 1) await firstReadback;
    return result;
  };

  const advance = fake.advanceBeats(3);
  const issuedTogether = await Promise.race([
    secondIssued.then(() => true),
    new Promise((resolve) => setTimeout(() => resolve(false), 50)),
  ]);
  releaseFirst();
  await advance;

  assert.equal(issuedTogether, true);
  assert.deepEqual(calls.sort((a, b) => a.track.localeCompare(b.track)), [
    { track: 'ARR-Keys-V1', idempotentIfPlaying: true },
    { track: 'ARR-Tone-V1', idempotentIfPlaying: true },
  ]);
});

test('disjoint same-beat play and Stop calls do not await either read-back', async () => {
  const show = normalizePlan({
    schemaVersion: 1,
    name: 'Mixed Boundary Operations',
    songs: [{
      id: 'mixed-boundary',
      name: 'Mixed Boundary',
      bpm: 118,
      timeSig: { num: 4, den: 4 },
      sources: [
        { alias: 'Tone', type: 'audio', loops: ['Tone 1'] },
        { alias: 'Keys', type: 'midi', loops: ['Keys 1'] },
      ],
      assets: [],
      parts: [{
        id: 'part',
        name: 'Part',
        bars: 3,
        actions: [
          { id: 'record-tone', type: 'recordLoop', bar: 1, durationBars: 1, source: 'Tone', loop: 'Tone 1', onFinish: 'store' },
          { id: 'record-keys', type: 'recordLoop', bar: 1, durationBars: 1, source: 'Keys', loop: 'Keys 1', onFinish: 'store' },
          { id: 'stop-tone', type: 'stopLoop', bar: 3, source: 'Tone', loop: 'Tone 1' },
          { id: 'play-keys', type: 'playLoop', bar: 3, source: 'Keys', loop: 'Keys 1' },
        ],
      }],
      arrangement: ['part'],
      transition: { mode: 'wait' },
    }],
  });
  const compiled = compileSong(show.songs[0]);
  const fake = new FakeLive({ tempo: 118 });
  await provision(fake, compiled);
  const engine = new PerformanceEngine({ adapter: fake, compiled });
  await engine.start();
  await fake.advanceBeats(3);
  await new Promise((resolve) => setImmediate(resolve));
  await fake.advanceBeats(0.125);
  await fake.advanceBeats(4.875);

  const originalQueueStop = fake.queueStopTrack.bind(fake);
  const originalFireSlot = fake.fireSlot.bind(fake);
  let releaseStop;
  const slowStop = new Promise((resolve) => { releaseStop = resolve; });
  let releasePlay;
  const slowPlay = new Promise((resolve) => { releasePlay = resolve; });
  let reportStop;
  const stopIssued = new Promise((resolve) => { reportStop = resolve; });
  let reportPlay;
  const playIssued = new Promise((resolve) => { reportPlay = resolve; });
  fake.queueStopTrack = async (...args) => {
    reportStop();
    const result = await originalQueueStop(...args);
    await slowStop;
    return result;
  };
  fake.fireSlot = async (...args) => {
    if (args[0] !== 'ARR-Keys-V1') return originalFireSlot(...args);
    reportPlay();
    const result = await originalFireSlot(...args);
    await slowPlay;
    return result;
  };

  const advance = fake.advanceBeats(0.5);
  const bothIssuedBeforeReadback = await Promise.race([
    Promise.all([playIssued, stopIssued]).then(() => true),
    new Promise((resolve) => setTimeout(() => resolve(false), 50)),
  ]);
  releasePlay();
  releaseStop();
  await advance;

  assert.equal(bothIssuedBeforeReadback, true);
  assert.deepEqual(engine.scheduler.errors, []);
});

test('same-track play supersedes a same-beat Stop Button without a stale relaunch', async () => {
  const compiled = simpleCompiled({
    loops: ['Loop A', 'Loop B'],
    bars: 5,
    actions: [
      { id: 'record-a', type: 'recordLoop', bar: 1, durationBars: 1, source: 'Source', loop: 'Loop A', onFinish: 'store' },
      { id: 'record-b', type: 'recordLoop', bar: 2, durationBars: 1, source: 'Source', loop: 'Loop B', onFinish: 'play' },
      { id: 'stop-b', type: 'stopLoop', bar: 4, source: 'Source', loop: 'Loop B' },
      { id: 'play-a', type: 'playLoop', bar: 4, source: 'Source', loop: 'Loop A' },
    ],
  });
  assert.equal(
    compiled.voiceMap.Source['Loop A'].voice,
    compiled.voiceMap.Source['Loop B'].voice,
    'fixture must exercise one shared physical lane',
  );
  const fake = new FakeLive({ tempo: 118 });
  await provision(fake, compiled);
  const queuedStops = [];
  const originalQueueStop = fake.queueStopTrack.bind(fake);
  fake.queueStopTrack = async (...args) => {
    queuedStops.push(args[0]);
    return originalQueueStop(...args);
  };
  const hud = new HudEventLog();
  const engine = new PerformanceEngine({ adapter: fake, compiled, hud });

  await engine.start();
  await drive(fake, () => hud.events.some(({ type, actionId }) => (
    type === 'actionQueued' && actionId === 'play-a'
  )), { engine });

  assert.deepEqual(queuedStops, []);
  assert.equal(hud.events.some(({ actionId, readback }) => (
    actionId === 'stop-b'
    && readback?.supersededBySameTrackPlay === true
    && readback?.actionId === 'play-a'
  )), true);
  assert.deepEqual(engine.scheduler.errors, []);
  await engine.panic();
});

test('fallback batching never re-dispatches a handled same-track Stop Button', async () => {
  const show = normalizePlan({
    schemaVersion: 1,
    name: 'Fallback stop batching',
    songs: [{
      id: 'fallback',
      name: 'Fallback',
      bpm: 118,
      timeSig: { num: 4, den: 4 },
      captureMetronome: 'off',
      sources: [
        { alias: 'Shared', type: 'audio', loops: ['A', 'B'] },
        { alias: 'Other', type: 'midi', loops: ['C'] },
      ],
      assets: [],
      parts: [{
        id: 'part',
        name: 'Part',
        bars: 5,
        actions: [
          // S3b: the Stops at bar 4 are the ends of the B and C blocks.
          { id: 'record-a', type: 'recordLoop', bar: 1, durationBars: 1, source: 'Shared', loop: 'A' },
          { id: 'record-c', type: 'recordLoop', bar: 1, durationBars: 1, source: 'Other', loop: 'C' },
          { id: 'play-c', type: 'playLoop', bar: 2, durationBars: 2, source: 'Other', loop: 'C' },
          { id: 'record-b', type: 'recordLoop', bar: 2, durationBars: 1, source: 'Shared', loop: 'B' },
          { id: 'play-b', type: 'playLoop', bar: 3, durationBars: 1, source: 'Shared', loop: 'B' },
          { id: 'play-a', type: 'playLoop', bar: 4, durationBars: 1, source: 'Shared', loop: 'A' },
        ],
      }],
      arrangement: ['part'],
      transition: { mode: 'wait' },
    }],
  });
  const compiled = compileSong(show.songs[0]);
  assert.equal(compiled.voiceMap.Shared.A.voice, compiled.voiceMap.Shared.B.voice);
  const fake = new FakeLive({ tempo: compiled.song.bpm });
  await provision(fake, compiled);
  const queuedStops = [];
  const queueStopTrack = fake.queueStopTrack.bind(fake);
  fake.queueStopTrack = async (...args) => {
    queuedStops.push(args[0]);
    return queueStopTrack(...args);
  };
  const hud = new HudEventLog();
  const engine = new PerformanceEngine({ adapter: fake, compiled, hud });

  await engine.start();
  await drive(fake, () => hud.events.some(({ type, actionId }) => (
    type === 'actionQueued' && actionId === 'play-a'
  )), { engine });
  await Promise.all([...engine.queueTickWork]);

  assert.equal(queuedStops.includes('ARR-Shared-V1'), false);
  assert.equal(
    engine.scheduler.lastTrackLaunch.get('ARR-Shared-V1')?.actionId,
    'play-a',
    JSON.stringify({
      runtimeError: engine.runtimeError,
      lastTrackLaunch: [...engine.scheduler.lastTrackLaunch.entries()],
      queuedStops,
      hud: hud.events.filter(({ actionId }) => ['play-b:finite-stop', 'play-a', 'play-c:finite-stop'].includes(actionId)),
    }),
  );
  assert.equal(hud.events.filter(({ type, actionId }) => (
    type === 'actionQueued' && actionId === 'play-b:finite-stop'
  )).length, 1);
  assert.equal(hud.events.some(({ type, actionId, readback }) => (
    type === 'actionQueued'
    && actionId === 'play-b:finite-stop'
    && readback?.supersededBySameTrackLaunch === true
    && readback?.actionId === 'play-a'
  )), true);
  assert.equal(hud.events.some(({ type, actionId }) => (
    type === 'actionQueued' && actionId === 'play-c:finite-stop'
  )), true);
  assert.deepEqual(engine.scheduler.errors, []);
  await engine.panic();
});

test('a slipped same-lane Asset launch is stopped and reported before its successor can replace it', async () => {
  const show = normalizePlan({
    schemaVersion: 1,
    name: 'Same-lane Asset slip',
    songs: [{
      id: 'asset-slip',
      name: 'Asset slip',
      bpm: 240,
      timeSig: { num: 4, den: 4 },
      sources: [],
      assets: [
        { alias: 'Intro', kind: 'clip', quantization: 'bar' },
        { alias: 'Main', kind: 'clip', quantization: 'bar' },
      ],
      parts: [{
        id: 'part',
        name: 'Part',
        bars: 3,
        actions: [
          { id: 'intro', type: 'launchClip', bar: 1, durationBars: 1, asset: 'Intro' },
          { id: 'intro-stop', type: 'stopAsset', bar: 2, asset: 'Intro' },
          { id: 'main', type: 'launchClip', bar: 2, durationBars: 1, asset: 'Main' },
        ],
      }],
      arrangement: ['part'],
      transition: { mode: 'wait' },
    }],
  });
  const compiled = compileSong(show.songs[0]);
  const fake = new FakeLive({ tempo: 240 });
  await fake.createAudioTrack('ARR-A1');
  for (const slotIndex of [0, 1]) {
    const slot = fake.slot('ARR-A1', slotIndex);
    slot.hasClip = true;
    slot.hasStopButton = false;
  }
  const bindings = createRuntimeBindings(compiled);
  bindings.assets = {
    Intro: { track: 'ARR-A1', slot: 0, stopSlot: 2, kind: 'clip', quantization: 'bar' },
    Main: { track: 'ARR-A1', slot: 1, stopSlot: 2, kind: 'clip', quantization: 'bar' },
  };
  const originalFireSlot = fake.fireSlot.bind(fake);
  let slipped = false;
  fake.fireSlot = async (track, slot, options) => {
    if (track !== 'ARR-A1' || slot !== 0 || slipped) {
      return originalFireSlot(track, slot, options);
    }
    slipped = true;
    const originalQuantizedBeat = fake.quantizedBeat;
    fake.quantizedBeat = (quantization) => (
      originalQuantizedBeat.call(fake, quantization) + fake.barLengthBeats
    );
    try {
      return await originalFireSlot(track, slot, options);
    } finally {
      fake.quantizedBeat = originalQuantizedBeat;
    }
  };
  const hud = new HudEventLog();
  const engine = new PerformanceEngine({ adapter: fake, compiled, bindings, hud });

  await engine.start();
  await fake.advanceBeats(0.625);
  await Promise.all([...engine.queueTickWork]);
  assert.equal((await fake.getSlot('ARR-A1', 0)).isTriggered, true);
  await fake.advanceBeats(4);
  await new Promise((resolve) => setImmediate(resolve));
  await Promise.all([...engine.queueTickWork]);

  assert.equal(engine.runtimeError?.code, 'slot.previous_launch_unconfirmed');
  assert.equal((await fake.getSlot('ARR-A1', 0)).isTriggered, false);
  assert.equal((await fake.getSlot('ARR-A1', 1)).isTriggered, false);
  assert.equal(fake.timeline.some(({ kind, slot }) => (
    kind === 'slotQueued' && slot === 1
  )), false);
  assert.equal(hud.events.some(({ actionId, readback }) => (
    actionId === 'intro-stop'
    && readback?.supersededBySameTrackLaunch === true
    && readback?.actionId === 'main'
  )), true);
  await engine.panic();
});

test('a collapsed same-lane Clip stop is restored when its successor launch fails', async () => {
  const show = normalizePlan({
    schemaVersion: 1,
    name: 'Same-lane Asset successor failure',
    songs: [{
      id: 'asset-successor-failure',
      name: 'Asset successor failure',
      bpm: 240,
      timeSig: { num: 4, den: 4 },
      sources: [],
      assets: [
        { alias: 'Intro', kind: 'clip', quantization: 'bar' },
        { alias: 'Main', kind: 'clip', quantization: 'bar' },
      ],
      parts: [{
        id: 'part',
        name: 'Part',
        bars: 3,
        actions: [
          { id: 'intro', type: 'launchClip', bar: 1, durationBars: 1, asset: 'Intro' },
          { id: 'intro-stop', type: 'stopAsset', bar: 2, asset: 'Intro' },
          { id: 'main', type: 'launchClip', bar: 2, durationBars: 1, asset: 'Main' },
        ],
      }],
      arrangement: ['part'],
      transition: { mode: 'wait' },
    }],
  });
  const compiled = compileSong(show.songs[0]);
  const fake = new FakeLive({ tempo: 240 });
  await fake.createAudioTrack('ARR-A1');
  for (const slotIndex of [0, 1]) {
    const slot = fake.slot('ARR-A1', slotIndex);
    slot.hasClip = true;
    slot.hasStopButton = false;
  }
  const bindings = createRuntimeBindings(compiled);
  bindings.assets = {
    Intro: { track: 'ARR-A1', slot: 0, stopSlot: 2, kind: 'clip', quantization: 'bar' },
    Main: { track: 'ARR-A1', slot: 1, stopSlot: 2, kind: 'clip', quantization: 'bar' },
  };
  const originalFireSlot = fake.fireSlot.bind(fake);
  fake.fireSlot = async (track, slot, options) => {
    if (track === 'ARR-A1' && slot === 1) {
      throw new AdapterError('slot.trigger_readback', 'successor launch lacked a read-back');
    }
    return originalFireSlot(track, slot, options);
  };
  const hud = new HudEventLog();
  const engine = new PerformanceEngine({ adapter: fake, compiled, bindings, hud });

  await engine.start();
  await fake.advanceBeats(0.625);
  await Promise.all([...engine.queueTickWork]);
  await fake.advanceBeats(3.375);
  assert.equal((await fake.getSlot('ARR-A1', 0)).isPlaying, true);
  await fake.advanceBeats(0.625);
  await new Promise((resolve) => setImmediate(resolve));
  await Promise.all([...engine.queueTickWork]);

  assert.equal(engine.runtimeError?.code, 'slot.trigger_readback', JSON.stringify({
    beats: (await fake.getTransport()).beats,
    dispatched: [...engine.scheduler.dispatched],
    runtimeError: engine.runtimeError,
    timeline: fake.timeline.slice(-12),
  }));
  assert.equal(engine.runtimeError?.details?.supersededStopRecovery?.[0]?.mode, 'requeued');
  assert.equal((await fake.getSlot('ARR-A1', 2)).isTriggered, true);
  assert.equal((await fake.getSlot('ARR-A1', 0)).isPlaying, true);
  await fake.advanceBeats(3.375);
  assert.equal((await fake.getSlot('ARR-A1', 0)).isPlaying, false);
  assert.equal((await fake.getSlot('ARR-A1', 1)).isTriggered, false);
  assert.equal(hud.events.some(({ actionId, readback }) => (
    actionId === 'intro-stop'
    && readback?.supersededBySameTrackLaunch === true
    && readback?.actionId === 'main'
  )), true);
  await engine.panic();
});

test('a tick arriving half a beat after the lookahead threshold still queues the exact bar', async () => {
  const compiled = simpleCompiled({
    actions: [{
      id: 'record',
      type: 'recordLoop',
      bar: 1,
      durationBars: 1,
      source: 'Source',
      loop: 'Loop A',
      onFinish: 'play',
    }],
    bars: 1,
  });
  const fake = new FakeLive({ tempo: 118 });
  await provision(fake, compiled);
  const engine = new PerformanceEngine({ adapter: fake, compiled });
  await engine.start();
  const targetBeat = 4;
  const lateTick = targetBeat - LOOKAHEAD_BEATS + 0.5;
  await fake.advanceBeats(lateTick);
  await fake.advanceBeats(0.125);
  assert.equal((await fake.getSlot('ARR-Source-V1', 1)).isTriggered, true);
  await fake.advanceBeats(targetBeat - lateTick - 0.125);
  assert.equal((await fake.getSlot('ARR-Source-V1', 1)).isRecording, true);
  assert.deepEqual(engine.scheduler.errors, []);
});

test('bar-quantized adapter launch uses the safe interior of its preceding bar as latency headroom', async () => {
  const compiled = simpleCompiled({
    actions: [{
      id: 'record',
      type: 'recordLoop',
      bar: 1,
      durationBars: 1,
      source: 'Source',
      loop: 'Loop A',
      onFinish: 'play',
    }],
    bars: 1,
  });
  const fake = new FakeLive({ tempo: 118 });
  await provision(fake, compiled);
  const engine = new PerformanceEngine({ adapter: fake, compiled });
  await engine.start();

  await fake.advanceBeats(0.125);
  assert.equal((await fake.getSlot('ARR-Source-V1', 1)).isTriggered, false);
  await fake.advanceBeats(0.125);
  assert.equal((await fake.getSlot('ARR-Source-V1', 1)).isTriggered, false);
  await fake.advanceBeats(0.125);
  assert.equal((await fake.getSlot('ARR-Source-V1', 1)).isTriggered, true);
  assert.deepEqual(fake.timeline.filter(({ kind }) => kind === 'slotQueued').map(({ beat, at }) => ({
    beat,
    at,
  })), [{ beat: 0.375, at: 4 }]);
  assert.deepEqual(engine.scheduler.errors, []);
});

test('a high-tempo deferred record lead guarantees the delivery headroom in seconds', () => {
  const compiled = simpleCompiled({
    actions: [{
      id: 'fast-record',
      type: 'recordLoop',
      bar: 4,
      durationBars: 1,
      source: 'Source',
      loop: 'Loop A',
      onFinish: 'play',
    }],
    bars: 5,
  });
  compiled.song.bpm = 180;
  const fake = new FakeLive({ tempo: 180 });
  fake.capabilities = Object.freeze({
    ...fake.capabilities,
    deferredBarRecordLaunch: true,
  });
  const engine = new PerformanceEngine({ adapter: fake, compiled });
  const event = engine.scheduler.events.find(({ actionId }) => actionId === 'fast-record');
  // Four bars at the supported 180 BPM ceiling is only 5.3 seconds of
  // Node-to-Max delivery headroom; the ten-song run proved a congested
  // delivery can exceed that, so the lead must cover at least eight
  // wall-clock seconds (24 beats at 180 BPM) minus the ordinary
  // post-boundary clearance.
  const clearanceBeats = Math.min(4 - 0.125, Math.max(0.25, 180 * 150 / 60_000));
  assert.equal(engine.scheduler.eventLookaheadBeats(event), 24 - clearanceBeats);
});

test('a deferred record bridge receives the command three bars before its Live launch window', async () => {
  const compiled = simpleCompiled({
    actions: [{
      id: 'deferred-record',
      type: 'recordLoop',
      bar: 4,
      durationBars: 1,
      source: 'Source',
      loop: 'Loop A',
      onFinish: 'play',
    }],
    bars: 5,
  });
  const fake = new FakeLive({ tempo: 118 });
  fake.capabilities = Object.freeze({
    ...fake.capabilities,
    deferredBarRecordLaunch: true,
  });
  await provision(fake, compiled);
  let launchRequests;
  fake.armAndFireSlots = async (requests) => {
    launchRequests = structuredClone(requests);
    return requests.map(({ track, slot }) => ({
      track,
      slot,
      armed: true,
      launchAccepted: true,
      requestedAtBeat: fake.transport.beats,
    }));
  };
  const engine = new PerformanceEngine({ adapter: fake, compiled });
  await engine.start();

  const [, queueListener] = [...fake.transportListeners];
  const transport = await fake.getTransport();
  queueListener({ ...transport, beats: 0.625 });
  await Promise.all([...engine.queueTickWork]);

  assert.equal(launchRequests.length, 1);
  assert.equal(launchRequests[0].options.targetBeat, 16);
  assert.equal(launchRequests[0].options.deferToBarWindow, true);
  assert.equal(engine.scheduler.dispatched.has('part:1:deferred-record'), true);
  assert.deepEqual(engine.scheduler.errors, []);
  await engine.panic();
});

test('exact-time work is staged in the preceding bar but remains dormant until its target', async () => {
  const compiled = simpleCompiled({
    actions: [{ id: 'monitor', type: 'monitorOn', bar: 2, source: 'Source' }],
    bars: 2,
  });
  const fake = new FakeLive({ tempo: 118, directMonitoring: false });
  await provision(fake, compiled);
  const engine = new PerformanceEngine({ adapter: fake, compiled });
  await engine.start();

  await fake.advanceBeats(4.375);
  assert.deepEqual(
    engine.scheduler.timed.map(({ at, event }) => ({ at, actionId: event.actionId })),
    [{ at: 8, actionId: 'monitor' }],
  );
  assert.equal((await fake.inspectTrack('Source')).thru, false);
  await fake.advanceBeats(3.625);
  assert.equal((await fake.inspectTrack('Source')).thru, true);
  assert.deepEqual(engine.scheduler.errors, []);
});

test('ordinary runtime warnings fire exactly warningBars before their action', async () => {
  const compiled = simpleCompiled({
    actions: [{ id: 'cue', type: 'cue', bar: 3, text: 'Prepare', warningBars: 2 }],
    bars: 3,
  });
  const fake = new FakeLive({ tempo: 118 });
  await provision(fake, compiled);
  const hud = new HudEventLog();
  const engine = new PerformanceEngine({ adapter: fake, compiled, hud });
  await engine.start();
  await drive(fake, () => hud.events.some((event) => event.type === 'cue'), { engine });
  const warning = hud.events.find((event) => event.type === 'warning');
  const cue = hud.events.find((event) => event.type === 'cue');
  assert.equal(cue.beat - warning.beat, 2 * engine.scheduler.barBeats);
  assert.equal(warning.warningBars, 2);
});

test('manual parameter override holds until the next explicit automation block', async () => {
  const compiled = simpleCompiled({
    actions: [
      { id: 'set', type: 'setParam', bar: 1, target: 'Filter Macro', value: 0.2 },
      { id: 'ramp', type: 'rampParam', bar: 3, durationBars: 1, target: 'Filter Macro', from: 0.2, to: 1 },
    ],
    bars: 4,
  });
  const fake = new FakeLive({ tempo: 118 });
  await provision(fake, compiled);
  const engine = new PerformanceEngine({ adapter: fake, compiled });
  await engine.start();
  await drive(fake, async () => {
    try {
      return await fake.getParam('Filter Macro') === 0.2;
    } catch {
      return false;
    }
  }, { engine });
  assert.equal(await engine.manualParamChange('Filter Macro', 0.6), 0.6);
  assert.equal(engine.scheduler.manualOverrides.get('Filter Macro'), 0.6);
  await drive(fake, () => engine.scheduler.activeRamps.length === 1, { engine });
  assert.equal(engine.scheduler.manualOverrides.has('Filter Macro'), false);
  await drive(fake, async () => await fake.getParam('Filter Macro') === 1, { engine });
  assert.equal(await fake.getParam('Filter Macro'), 1);
});

test('two consecutive bridge timeouts escalate to onBridgeFailure exactly once', async () => {
  const compiled = await northernCompiled();
  const fake = new FakeLive({ tempo: compiled.song.bpm });
  await provision(fake, compiled);
  const failures = [];
  const hud = new HudEventLog();
  const engine = new PerformanceEngine({
    adapter: fake,
    compiled,
    hud,
    onBridgeFailure: async (error) => failures.push(error.code),
  });
  const timeout = () => new AdapterError('adapter.timeout', 'Live adapter command timed out');
  const transport = { beats: 12 };
  engine.captureRuntimeError(timeout(), transport, 'engine.tick', 'tick failed');
  assert.deepEqual(failures, []);
  engine.captureRuntimeError(timeout(), transport, 'engine.tick', 'tick failed');
  assert.deepEqual(failures, ['adapter.timeout']);
  engine.captureRuntimeError(timeout(), transport, 'engine.tick', 'tick failed');
  assert.deepEqual(failures, ['adapter.timeout'], 'escalation fires once per engine');
  const errorEvents = hud.events.filter(({ type }) => type === 'error');
  assert.equal(errorEvents.length, 3, 'HUD error cues still emitted');
});

test('a non-timeout error between timeouts resets the bridge escalation streak', async () => {
  const compiled = await northernCompiled();
  const fake = new FakeLive({ tempo: compiled.song.bpm });
  await provision(fake, compiled);
  const failures = [];
  const engine = new PerformanceEngine({
    adapter: fake,
    compiled,
    hud: new HudEventLog(),
    onBridgeFailure: async (error) => failures.push(error.code),
  });
  const transport = { beats: 4 };
  engine.captureRuntimeError(
    new AdapterError('adapter.timeout', 'timed out'),
    transport,
    'engine.tick',
    'tick failed',
  );
  engine.captureRuntimeError(
    new AdapterError('slot.stop_button', 'reserved slot'),
    transport,
    'engine.tick',
    'tick failed',
  );
  engine.captureRuntimeError(
    new AdapterError('adapter.timeout', 'timed out'),
    transport,
    'engine.tick',
    'tick failed',
  );
  assert.deepEqual(failures, [], 'non-consecutive timeouts must not escalate');
});

test('adapter.unhealthy escalates immediately', async () => {
  const compiled = await northernCompiled();
  const fake = new FakeLive({ tempo: compiled.song.bpm });
  await provision(fake, compiled);
  const failures = [];
  const engine = new PerformanceEngine({
    adapter: fake,
    compiled,
    hud: new HudEventLog(),
    onBridgeFailure: async (error) => failures.push(error.code),
  });
  engine.captureRuntimeError(
    new AdapterError('adapter.unhealthy', 'bridge unresponsive'),
    { beats: 30 },
    'engine.tick',
    'tick failed',
  );
  assert.deepEqual(failures, ['adapter.unhealthy']);
});

function bankSourceBindings(compiled, banks) {
  const bindings = createRuntimeBindings(compiled);
  bindings.sources = Object.fromEntries(Object.entries(banks).map(([source, bank]) => [source, {
    sourceBankId: bank.sourceBankId,
    track: bank.track,
    captureInputRouting: 'Ext. In',
    captureInputSubRouting: bank.captureInputSubRouting ?? '1',
    idleInputRouting: 'No Input',
  }]));
  return bindings;
}

test('capture windows open each recording Source input gate for lead-in through record end', async () => {
  const show = normalizePlan({
    schemaVersion: 1,
    name: 'Capture monitoring',
    songs: [{
      id: 'capture-monitoring',
      name: 'Capture monitoring',
      bpm: 118,
      timeSig: { num: 4, den: 4 },
      captureMetronome: 'allRecords',
      sources: [
        { alias: 'Source', type: 'audio', loops: ['Loop A'] },
        { alias: 'Other', type: 'audio', loops: ['Other A'] },
      ],
      assets: [],
      parts: [{
        id: 'part',
        name: 'Part',
        bars: 4,
        actions: [
          {
            id: 'record-source',
            type: 'recordLoop',
            bar: 1,
            durationBars: 1,
            source: 'Source',
            loop: 'Loop A',
            onFinish: 'play',
          },
          {
            id: 'record-other',
            type: 'recordLoop',
            bar: 3,
            durationBars: 1,
            source: 'Other',
            loop: 'Other A',
            onFinish: 'play',
          },
        ],
      }],
      arrangement: ['part'],
      transition: { mode: 'wait' },
    }],
  });
  const compiled = compileSong(show.songs[0]);
  const fake = new FakeLive({ tempo: 118 });
  await provision(fake, compiled);
  await fake.createAudioTrack('ARR-Source-Bank');
  await fake.createAudioTrack('ARR-Other-Bank');
  const bindings = bankSourceBindings(compiled, {
    Source: { sourceBankId: 'source-audio-1', track: 'ARR-Source-Bank' },
    Other: { sourceBankId: 'source-audio-2', track: 'ARR-Other-Bank', captureInputSubRouting: '2' },
  });
  const hud = new HudEventLog();
  let monotonicMs = 100;
  const engine = new PerformanceEngine({
    adapter: fake,
    compiled,
    bindings,
    hud,
    monotonicNow: () => {
      const value = monotonicMs;
      monotonicMs += 5;
      return value;
    },
  });
  await engine.start();
  await drive(fake, () => engine.state === 'Complete', { engine });

  const gatesFor = (track) => fake.timeline.filter((entry) => (
    entry.kind === 'inputGate' && entry.track === track
  )).map(({ beat, enabled, inputRouting }) => ({ beat, enabled, inputRouting }));
  // Each open is requested one full bar before its one-bar capture lead-in.
  // The first request is already in the past at Start, so it opens in the
  // immediate first pass; restores keep their half-beat launch clearance.
  assert.deepEqual(gatesFor('ARR-Source-Bank'), [
    { beat: 0, enabled: true, inputRouting: 'Ext. In' },
    { beat: 8.5, enabled: false, inputRouting: 'No Input' },
  ]);
  assert.deepEqual(gatesFor('ARR-Other-Bank'), [
    { beat: 4, enabled: true, inputRouting: 'Ext. In' },
    { beat: 16.5, enabled: false, inputRouting: 'No Input' },
  ]);
  assert.deepEqual(hud.events.filter(({ type }) => type.startsWith('captureMonitor')), [
    {
      type: 'captureMonitorOpen', beat: 0, source: 'Source',
      requestedAtMs: 100, completedAtMs: 105, durationMs: 5,
    },
    {
      type: 'captureMonitorOpen', beat: 4, source: 'Other',
      requestedAtMs: 110, completedAtMs: 115, durationMs: 5,
    },
    {
      type: 'captureMonitorRestore', beat: 8.5, source: 'Source',
      requestedAtMs: 120, completedAtMs: 125, durationMs: 5,
    },
    {
      type: 'captureMonitorRestore', beat: 16.5, source: 'Other',
      requestedAtMs: 130, completedAtMs: 135, durationMs: 5,
    },
  ]);
});

// S3R walk (maintainer, 2026-09-11): a MIDI Source's capture gate opens one bar
// before its take (at its lead-in), not two: one keyboard feeds every MIDI
// Source, and a gate write (~0.25 s) is too slow to hand over on a downbeat,
// so back-to-back MIDI takes overlap by that bar and the editor says so.
// Audio still opens a bar before its lead-in.
// H3 (Series H, the maintainer 2026-09-15) replaced S3R's bar-early MIDI open: a MIDI
// Source opens a dotted 1/8 note before its take and closes a 1/32 after it,
// so back-to-back takes share the one keyboard for 0.875 beat — opening after
// the outgoing take's hit on beat 4, never a whole bar.
test('H3: a MIDI capture gate opens a dotted 1/8 note before its take', async () => {
  const show = normalizePlan({
    schemaVersion: 1,
    name: 'MIDI handoff',
    songs: [{
      id: 'midi-handoff',
      name: 'MIDI handoff',
      bpm: 118,
      timeSig: { num: 4, den: 4 },
      captureMetronome: 'allRecords',
      sources: [
        { alias: 'Bass', type: 'midi', loops: ['Bass A'] },
        { alias: 'Keys', type: 'midi', loops: ['Keys A'] },
      ],
      assets: [],
      parts: [{
        id: 'part',
        name: 'Part',
        bars: 4,
        actions: [
          { id: 'record-bass', type: 'recordLoop', bar: 2, durationBars: 1, source: 'Bass', loop: 'Bass A', onFinish: 'play' },
          { id: 'record-keys', type: 'recordLoop', bar: 3, durationBars: 1, source: 'Keys', loop: 'Keys A', onFinish: 'play' },
        ],
      }],
      arrangement: ['part'],
      transition: { mode: 'wait' },
    }],
  });
  const compiled = compileSong(show.songs[0]);
  const fake = new FakeLive({ tempo: 118 });
  await provision(fake, compiled);
  await fake.createMidiTrack('ARR-Bass-Bank');
  await fake.createMidiTrack('ARR-Keys-Bank');
  const bindings = bankSourceBindings(compiled, {
    Bass: { sourceBankId: 'source-midi-1', track: 'ARR-Bass-Bank' },
    Keys: { sourceBankId: 'source-midi-2', track: 'ARR-Keys-Bank' },
  });
  const hud = new HudEventLog();
  const engine = new PerformanceEngine({ adapter: fake, compiled, bindings, hud });
  await engine.start();
  await drive(fake, () => engine.state === 'Complete', { engine, step: 0.0625 });

  const gatesFor = (track) => fake.timeline.filter((entry) => (
    entry.kind === 'inputGate' && entry.track === track
  )).map(({ beat, enabled }) => ({ beat, enabled }));
  // Bass records beats 8–12, Keys 12–16: each opens a dotted 1/8 before its
  // take and closes a 1/32 after it, so both are live from 11.25 to 12.125.
  assert.deepEqual(gatesFor('ARR-Bass-Bank'), [
    { beat: 7.25, enabled: true },
    { beat: 12.125, enabled: false },
  ]);
  assert.deepEqual(gatesFor('ARR-Keys-Bank'), [
    { beat: 11.25, enabled: true },
    { beat: 16.125, enabled: false },
  ]);
});

test('capture monitoring leaves a plan that already monitors the recording Source open', async () => {
  const compiled = simpleCompiled({
    actions: [
      { id: 'monitor', type: 'monitorOn', bar: 1, source: 'Source' },
      {
        id: 'record',
        type: 'recordLoop',
        bar: 1,
        durationBars: 1,
        source: 'Source',
        loop: 'Loop A',
        onFinish: 'play',
      },
    ],
    bars: 2,
  });
  const fake = new FakeLive({ tempo: 118 });
  await provision(fake, compiled);
  await fake.createAudioTrack('ARR-Source-Bank');
  const bindings = bankSourceBindings(compiled, {
    Source: { sourceBankId: 'source-audio-1', track: 'ARR-Source-Bank' },
  });
  const engine = new PerformanceEngine({ adapter: fake, compiled, bindings });
  await engine.start();
  await drive(fake, () => engine.state === 'Complete', { engine });

  const gates = fake.timeline.filter(({ kind }) => kind === 'inputGate');
  assert.equal(gates[0]?.beat, 0);
  assert.equal(gates[0]?.enabled, true);
  assert.equal(gates.every(({ enabled }) => enabled === true), true);
  assert.equal((await fake.inspectTrack('ARR-Source-Bank')).inputRouting, 'Ext. In');
});

test('finite planned monitoring ends beneath a capture overlay and restores the current desired Off', async () => {
  const compiled = simpleCompiled({
    actions: [
      { id: 'finite-monitor', type: 'monitorOn', bar: 1, durationBars: 1, source: 'Source' },
      {
        id: 'record', type: 'recordLoop', bar: 1, durationBars: 2,
        source: 'Source', loop: 'Loop A', onFinish: 'play',
      },
    ],
    bars: 4,
  });
  const fake = new FakeLive({ tempo: 118 });
  await provision(fake, compiled);
  await fake.createAudioTrack('ARR-Source-Bank');
  const bindings = bankSourceBindings(compiled, {
    Source: { sourceBankId: 'source-audio-1', track: 'ARR-Source-Bank' },
  });
  const engine = new PerformanceEngine({ adapter: fake, compiled, bindings });
  await engine.start();
  await drive(fake, () => engine.state === 'Complete', { engine });

  const syntheticOff = compiled.parts[0].events.find(({ synthetic }) => (
    synthetic === 'finiteMonitorOff'
  ));
  assert.equal(syntheticOff.songBar, 2);
  assert.equal(engine.monitor.desired.get('Source'), false);
  assert.deepEqual(fake.timeline.filter(({ kind }) => kind === 'inputGate').map((event) => ({
    enabled: event.enabled, beat: event.beat,
  })), [
    { enabled: true, beat: 0 },
    { enabled: false, beat: 12.5 },
  ]);
});

test('Hold defers a finite monitor interval end until Continue shifts its downstream Part', async () => {
  const show = normalizePlan({
    schemaVersion: 1,
    name: 'Held finite monitor',
    songs: [{
      id: 'held-finite-monitor', name: 'Held finite monitor', bpm: 118,
      timeSig: { num: 4, den: 4 }, captureMetronome: 'off',
      sources: [{ alias: 'Source', type: 'audio', loops: [] }], assets: [],
      parts: [
        {
          id: 'hold', name: 'Hold', bars: 1,
          actions: [
            { id: 'monitor', type: 'monitorOn', bar: 1, durationBars: 2, source: 'Source' },
            { id: 'hold-end', type: 'holdAtEnd', bar: 1 },
          ],
        },
        { id: 'tail', name: 'Tail', bars: 2, actions: [] },
      ],
      arrangement: ['hold', 'tail'], transition: { mode: 'wait' },
    }],
  });
  const compiled = compileSong(show.songs[0]);
  const fake = new FakeLive({ tempo: 118 });
  await provision(fake, compiled);
  const engine = new PerformanceEngine({ adapter: fake, compiled });
  await engine.start();
  await drive(fake, () => engine.state === 'Holding', { engine, autoContinue: false });
  assert.equal((await fake.findTracks()).find(({ name }) => name === 'Source').thru, true);
  await fake.advanceBeats(4);
  assert.equal((await fake.findTracks()).find(({ name }) => name === 'Source').thru, true);

  await engine.continue();
  await drive(fake, () => engine.state === 'Complete', { engine, autoContinue: false });
  assert.equal((await fake.findTracks()).find(({ name }) => name === 'Source').thru, false);
});

test('Skip reconciles into an active finite monitor interval and its synthetic Off still closes it', async () => {
  const show = normalizePlan({
    schemaVersion: 1,
    name: 'Skipped finite monitor',
    songs: [{
      id: 'skipped-finite-monitor', name: 'Skipped finite monitor', bpm: 118,
      timeSig: { num: 4, den: 4 }, captureMetronome: 'off',
      sources: [{ alias: 'Source', type: 'audio', loops: [] }], assets: [],
      parts: [
        {
          id: 'intro', name: 'Intro', bars: 2,
          actions: [{ id: 'monitor', type: 'monitorOn', bar: 1, durationBars: 3, source: 'Source' }],
        },
        { id: 'tail', name: 'Tail', bars: 2, actions: [] },
      ],
      arrangement: ['intro', 'tail'], transition: { mode: 'wait' },
    }],
  });
  const compiled = compileSong(show.songs[0]);
  const fake = new FakeLive({ tempo: 118 });
  await provision(fake, compiled);
  const engine = new PerformanceEngine({ adapter: fake, compiled });
  await engine.start();
  await drive(fake, () => fake.timeline.some(({ kind, enabled }) => kind === 'thru' && enabled), {
    engine, autoContinue: false,
  });
  await engine.skip();
  assert.equal((await fake.findTracks()).find(({ name }) => name === 'Source').thru, true);
  await drive(fake, () => engine.state === 'Complete', { engine, autoContinue: false });
  assert.equal((await fake.findTracks()).find(({ name }) => name === 'Source').thru, false);
});

test('Hold keeps the capture gate closed and Continue re-opens it for the shifted lead-in', async () => {
  const show = normalizePlan({
    schemaVersion: 1,
    name: 'Held capture monitoring',
    songs: [{
      id: 'held-capture-monitoring',
      name: 'Held capture monitoring',
      bpm: 118,
      timeSig: { num: 4, den: 4 },
      captureMetronome: 'allRecords',
      sources: [{ alias: 'Source', type: 'audio', loops: ['Loop A'] }],
      assets: [],
      parts: [
        {
          id: 'hold',
          name: 'Hold',
          bars: 1,
          actions: [{ id: 'hold-end', type: 'holdAtEnd', bar: 1 }],
        },
        {
          id: 'capture',
          name: 'Capture',
          bars: 2,
          actions: [{
            id: 'record-after-hold',
            type: 'recordLoop',
            bar: 1,
            durationBars: 1,
            source: 'Source',
            loop: 'Loop A',
            onFinish: 'play',
          }],
        },
      ],
      arrangement: ['hold', 'capture'],
      transition: { mode: 'wait' },
    }],
  });
  const compiled = compileSong(show.songs[0]);
  const fake = new FakeLive({ tempo: 118 });
  await provision(fake, compiled);
  await fake.createAudioTrack('ARR-Source-Bank');
  const bindings = bankSourceBindings(compiled, {
    Source: { sourceBankId: 'source-audio-1', track: 'ARR-Source-Bank' },
  });
  const engine = new PerformanceEngine({ adapter: fake, compiled, bindings });
  await engine.start();
  await drive(fake, () => engine.state === 'Holding', { engine, autoContinue: false });
  await fake.advanceBeats(2);

  assert.equal(fake.timeline.some(({ kind }) => kind === 'inputGate'), false);

  const continuedAt = (await fake.getTransport()).beats;
  assert.equal(await engine.continue(), 'Running');
  const recording = engine.scheduler.events.find(({ actionId }) => actionId === 'record-after-hold');
  const targetBeat = engine.scheduler.eventTargetBeat(recording);
  await drive(fake, () => engine.state === 'Complete', { engine, autoContinue: false });

  const gates = fake.timeline.filter(({ kind }) => kind === 'inputGate')
    .map(({ beat, enabled }) => ({ beat, enabled }));
  assert.deepEqual(gates, [
    { beat: continuedAt, enabled: true },
    { beat: targetBeat + engine.scheduler.barBeats + 0.5, enabled: false },
  ]);
});

test('skip, panic, and dispose cancel a staged capture-monitor open', async () => {
  const makeEngine = async () => {
    const compiled = simpleCompiled({
      actions: [{
        id: 'late-record', type: 'recordLoop', bar: 4, durationBars: 1,
        source: 'Source', loop: 'Loop A', onFinish: 'play',
      }],
      bars: 4,
    });
    const fake = new FakeLive({ tempo: 118 });
    await provision(fake, compiled);
    await fake.createAudioTrack('ARR-Source-Bank');
    const bindings = bankSourceBindings(compiled, {
      Source: { sourceBankId: 'source-audio-1', track: 'ARR-Source-Bank' },
    });
    return { fake, engine: new PerformanceEngine({ adapter: fake, compiled, bindings }) };
  };

  for (const terminal of ['panic', 'dispose']) {
    const { fake, engine } = await makeEngine();
    await engine.start();
    await engine[terminal]();
    await fake.advanceBeats(12);
    assert.equal(
      fake.timeline.some(({ kind }) => kind === 'inputGate'),
      false,
      `${terminal} allowed a cancelled capture-monitor write`,
    );
  }

  const skipShow = normalizePlan({
    schemaVersion: 1,
    name: 'Skip staged capture monitor',
    songs: [{
      id: 'skip-staged-monitor', name: 'Skip staged monitor', bpm: 118,
      timeSig: { num: 4, den: 4 }, captureMetronome: 'off',
      sources: [{ alias: 'Source', type: 'audio', loops: ['Loop A'] }],
      assets: [],
      parts: [
        {
          id: 'capture', name: 'Capture', bars: 4,
          actions: [{
            id: 'late-record', type: 'recordLoop', bar: 4, durationBars: 1,
            source: 'Source', loop: 'Loop A', onFinish: 'play',
          }],
        },
        { id: 'next', name: 'Next', bars: 2, actions: [] },
      ],
      arrangement: ['capture', 'next'], transition: { mode: 'wait' },
    }],
  });
  const compiled = compileSong(skipShow.songs[0]);
  const fake = new FakeLive({ tempo: 118 });
  await provision(fake, compiled);
  await fake.createAudioTrack('ARR-Source-Bank');
  const bindings = bankSourceBindings(compiled, {
    Source: { sourceBankId: 'source-audio-1', track: 'ARR-Source-Bank' },
  });
  const engine = new PerformanceEngine({ adapter: fake, compiled, bindings });
  await engine.start();
  await drive(fake, () => engine.state === 'Running', { engine, autoContinue: false });
  await engine.skip();
  await fake.advanceBeats(12);
  assert.equal(
    fake.timeline.some(({ kind, enabled }) => kind === 'inputGate' && enabled),
    false,
    'skip allowed the outgoing Part capture-monitor write',
  );
});

test('Skip reconcile respects a capture window that spans the skip target', async () => {
  const show = normalizePlan({
    schemaVersion: 1,
    name: 'Skip into capture monitoring',
    songs: [{
      id: 'skip-into-capture',
      name: 'Skip into capture',
      bpm: 118,
      timeSig: { num: 4, den: 4 },
      captureMetronome: 'allRecords',
      sources: [{ alias: 'Source', type: 'audio', loops: ['Loop A'] }],
      assets: [],
      parts: [
        { id: 'intro', name: 'Intro', bars: 2, actions: [] },
        {
          id: 'capture',
          name: 'Capture',
          bars: 2,
          actions: [{
            id: 'record',
            type: 'recordLoop',
            bar: 1,
            durationBars: 1,
            source: 'Source',
            loop: 'Loop A',
            onFinish: 'play',
          }],
        },
      ],
      arrangement: ['intro', 'capture'],
      transition: { mode: 'wait' },
    }],
  });
  const compiled = compileSong(show.songs[0]);
  const fake = new FakeLive({ tempo: 118 });
  await provision(fake, compiled);
  await fake.createAudioTrack('ARR-Source-Bank');
  const bindings = bankSourceBindings(compiled, {
    Source: { sourceBankId: 'source-audio-1', track: 'ARR-Source-Bank' },
  });
  const engine = new PerformanceEngine({ adapter: fake, compiled, bindings });
  await engine.start();
  await drive(fake, async () => (
    engine.state === 'Running' && (await fake.getTransport()).beats >= 8
  ), { engine, autoContinue: false });

  // The lead-in bar for the next Part's capture starts on this exact boundary.
  assert.equal((await fake.inspectTrack('ARR-Source-Bank')).inputRouting, 'Ext. In');
  await engine.skip();
  assert.equal((await fake.inspectTrack('ARR-Source-Bank')).inputRouting, 'Ext. In');
  assert.equal(fake.timeline.some(({ kind, enabled }) => (
    kind === 'inputGate' && enabled === false
  )), false);

  await drive(fake, () => engine.state === 'Complete', { engine, autoContinue: false });
  const closes = fake.timeline.filter(({ kind, enabled }) => kind === 'inputGate' && !enabled);
  assert.deepEqual(closes.map(({ beat }) => beat), [16.5]);
  assert.equal((await fake.inspectTrack('ARR-Source-Bank')).inputRouting, 'No Input');
});

test('Panic clears capture overlays without restoring planned monitor state', async () => {
  const compiled = simpleCompiled({
    actions: [{
      id: 'record',
      type: 'recordLoop',
      bar: 1,
      durationBars: 2,
      source: 'Source',
      loop: 'Loop A',
      onFinish: 'play',
    }],
    bars: 4,
  });
  const fake = new FakeLive({ tempo: 118 });
  await provision(fake, compiled);
  await fake.createAudioTrack('ARR-Source-Bank');
  const bindings = bankSourceBindings(compiled, {
    Source: { sourceBankId: 'source-audio-1', track: 'ARR-Source-Bank' },
  });
  const hud = new HudEventLog();
  const engine = new PerformanceEngine({ adapter: fake, compiled, bindings, hud });
  await engine.start();
  await drive(fake, () => fake.timeline.some(({ kind, enabled }) => (
    kind === 'inputGate' && enabled
  )), { engine });

  await engine.panic();

  assert.equal(engine.monitor.captureOpen.size, 0);
  // Panic must not leave a live input routed hot: the capture-opened gate
  // physically closes (best-effort), with no restore ceremony on the HUD.
  assert.equal(fake.timeline.some(({ kind, enabled }) => (
    kind === 'inputGate' && enabled === false
  )), true);
  assert.equal(hud.events.some(({ type }) => type === 'captureMonitorRestore'), false);
  assert.equal((await fake.inspectTrack('ARR-Source-Bank')).inputRouting, 'No Input');
});

test('dispose releases transport listeners, cancels scheduling, and is idempotent from any state', async () => {
  const compiled = simpleCompiled({ actions: [], bars: 2, captureMetronome: 'off' });
  const fake = new FakeLive({ tempo: 118 });
  await provision(fake, compiled);

  const idle = new PerformanceEngine({ adapter: fake, compiled });
  idle.dispose();
  idle.dispose();
  assert.equal(fake.transportListeners.size, 0);

  const engine = new PerformanceEngine({ adapter: fake, compiled });
  await engine.start();
  assert.equal(fake.transportListeners.size, 3);
  engine.dispose();
  assert.equal(fake.transportListeners.size, 0);
  assert.equal(engine.scheduler.cancelled, true);
  engine.dispose();
  assert.equal(fake.transportListeners.size, 0);
});

test('the scheduler runs one full tick pass per transport frame, not one per listener', async () => {
  const { fake, engine } = await makeNorthernEngine();
  const before = engine.scheduler.diagnostics().decisionMetrics.count;
  const frames = 6;
  for (let i = 0; i < frames; i += 1) await fake.advanceBeats(0.25);
  const after = engine.scheduler.diagnostics().decisionMetrics.count;
  assert.equal(
    after - before,
    frames,
    'each transport frame must record exactly one scheduler decision',
  );
  await engine.dispose();
});

test('the capture window end emits captureComplete at its boundary with no nearby events', async () => {
  // Live-smoke Finding B: a fixed-length capture's END is not a scheduled
  // event boundary, so without this the HUD shows RECORDING to the end of
  // the song. captureMetronome 'off' proves the event does not ride the
  // capture-click path.
  const compiled = simpleCompiled({
    actions: [{
      id: 'take-a', type: 'recordLoop', bar: 2, durationBars: 2,
      source: 'Source', loop: 'Loop A',
    }, {
      id: 'play-a', type: 'playLoop', bar: 4, durationBars: 2, source: 'Source', loop: 'Loop A',
    }],
    bars: 8,
    captureMetronome: 'off',
  });
  const fake = new FakeLive({ tempo: 118 });
  await provision(fake, compiled);
  const hud = new HudEventLog();
  const engine = new PerformanceEngine({ adapter: fake, compiled, hud });
  await engine.start();
  const record = engine.scheduler.events.find(({ actionId }) => actionId === 'take-a');
  const captureEndBeat = engine.scheduler.eventTargetBeat(record)
    + record.durationBars * engine.scheduler.barBeats;

  await drive(fake, () => hud.events.some(({ type }) => type === 'captureComplete'), { engine });
  assert.equal(engine.state, 'Running', 'the boundary is mid-part, not a part edge');
  assert.deepEqual(hud.events.filter(({ type }) => type === 'captureComplete'), [{
    type: 'captureComplete',
    beat: captureEndBeat,
    actionId: 'take-a',
    source: 'Source',
    loop: 'Loop A',
    onFinish: 'play',
  }]);

  await drive(fake, () => engine.state === 'Complete', { engine });
  assert.equal(
    hud.events.filter(({ type }) => type === 'captureComplete').length,
    1,
    'the completion fires exactly once',
  );
});

test('a starved frame tick carrying a stale pre-play transport cannot kill the capture metronome', async () => {
  // Live-smoke F8R (maintainer, 2026-09-01): the engine frame listener queued a
  // tick before play with transport.beats 0, and it executed only after the
  // record dispatch drained the bridge FIFO — mid lead-in. The disable
  // evaluation ran against that stale beat, saw no active passage, and
  // silenced the metronome 0.3 beats into the count.
  const compiled = simpleCompiled({
    actions: [{
      id: 'record',
      type: 'recordLoop',
      bar: 2,
      durationBars: 1,
      source: 'Source',
      loop: 'Loop A',
      onFinish: 'play',
    }],
    bars: 4,
  });
  const fake = new FakeLive({ tempo: 118 });
  await provision(fake, compiled);
  const hud = new HudEventLog();
  const engine = new PerformanceEngine({ adapter: fake, compiled, hud });
  await engine.start();
  // Count-in bar [0,4); record target beat 8; capture passage [4,12).
  await drive(fake, async () => (await fake.getMetronome()) === true, { engine });
  const live = await fake.getTransport();
  assert.ok(live.beats < 12, `metronome enabled too late, at beat ${live.beats}`);

  await engine.tick({ ...live, beats: 0, bar: 1, beat: 1 });

  assert.equal(await fake.getMetronome(), true, 'a stale tick disabled the capture metronome');
  assert.deepEqual(hud.events.filter(({ type }) => type === 'captureMetronomeOff'), []);
  await engine.panic();
});

test('the capture metronome disable is stamped at the passage end even when a stale tick evaluates it', async () => {
  const compiled = simpleCompiled({
    actions: [{
      id: 'record',
      type: 'recordLoop',
      bar: 2,
      durationBars: 1,
      source: 'Source',
      loop: 'Loop A',
      onFinish: 'play',
    }],
    bars: 4,
  });
  const fake = new FakeLive({ tempo: 118 });
  await provision(fake, compiled);
  const hud = new HudEventLog();
  const engine = new PerformanceEngine({ adapter: fake, compiled, hud });
  await engine.start();
  await drive(fake, () => hud.events.some(({ type }) => type === 'captureMetronomeOff'), { engine });
  const off = hud.events.find(({ type }) => type === 'captureMetronomeOff');
  const on = hud.events.find(({ type }) => type === 'captureMetronomeOn');
  assert.ok(off.beat >= on.endBeat, `captureMetronomeOff stamped ${off.beat}, inside passage ending ${on.endBeat}`);
  await engine.panic();
});

test('a capture name still pending at song completion is applied before teardown', async () => {
  // Live-smoke F8R (maintainer, 2026-09-01): the take stayed named "ARR-L1-Audio 3"
  // in Live. The naming poll rides the engine's frame lane — the same lane
  // real Live starved for over two beats in the ten-song run — and when the
  // song completed, cancelAll silenced it with the name still pending.
  const compiled = simpleCompiled({
    actions: [{
      id: 'record',
      type: 'recordLoop',
      bar: 1,
      durationBars: 1,
      source: 'Source',
      loop: 'Loop A',
      onFinish: 'play',
    }],
    bars: 2,
  });
  const fake = new FakeLive({ tempo: 118 });
  await provision(fake, compiled);
  const engine = new PerformanceEngine({ adapter: fake, compiled });
  await engine.start();
  // The naming lane never gets a turn for the rest of the song.
  engine.scheduler.nextCaptureNamePollBeat = Number.POSITIVE_INFINITY;
  await drive(fake, () => engine.state === 'Complete', { engine });

  const assignment = engine.bindings.loops.Source['Loop A'];
  assert.equal(fake.slot(assignment.track, assignment.slot).name, 'Loop A · take 1');
  assert.deepEqual(engine.scheduler.diagnostics().captureNameFailures, []);
});

test('a capture name that cannot be applied is recorded rather than silently dropped', async () => {
  const compiled = simpleCompiled({
    actions: [{
      id: 'record',
      type: 'recordLoop',
      bar: 1,
      durationBars: 1,
      source: 'Source',
      loop: 'Loop A',
      onFinish: 'play',
    }],
    bars: 2,
  });
  const fake = new FakeLive({ tempo: 118 });
  await provision(fake, compiled);
  fake.setClipName = async () => {
    throw new AdapterError('clip.name', 'clip naming refused');
  };
  const engine = new PerformanceEngine({ adapter: fake, compiled });
  await engine.start();
  await drive(fake, () => engine.state === 'Complete', { engine });

  const failures = engine.scheduler.diagnostics().captureNameFailures;
  assert.equal(failures.length, 1, JSON.stringify(failures));
  assert.equal(failures[0].name, 'Loop A · take 1');
  assert.equal(failures[0].code, 'clip.name');
  assert.deepEqual(engine.scheduler.errors, [], 'a cosmetic name must not fail the performance');
});

// S3c: automation is authored by Source alias, so a Source moved to another
// Source Bank entry keeps its rows; the bindings map every target the Song
// uses onto the bound track, plus the Song Bus and Main.
test('S3c: fixed bindings map alias-authored automation targets onto the bound track', async () => {
  const { planRigFromProfile } = await import('../model/migrate.js');
  const { STANDARD_RIG_PROFILE } = await import('../setup/rig-profile.js');
  const { provisionRig } = await import('../setup/provision.js');
  const automation = (id, bar, target) => ({ id, type: 'setParam', bar, target, value: 0.5, row: 0 });
  const show = normalizePlan({
    schemaVersion: 2,
    name: 'Automation targets',
    rig: planRigFromProfile(STANDARD_RIG_PROFILE),
    songs: [{
      id: 'song', name: 'Song', bpm: 120, timeSig: { num: 4, den: 4 }, captureMetronome: 'off',
      sources: [{ alias: 'Guitar', type: 'audio', sourceBankId: 'source-audio-2', loops: ['Guitar A'] }],
      assets: [],
      parts: [{
        id: 'part', name: 'Part', bars: 4,
        actions: [
          automation('volume', 1, 'Guitar/volume'),
          automation('pan', 1, 'Guitar/pan'),
          automation('send', 2, 'Guitar/send/Reverb'),
          automation('macro', 2, 'Guitar/macro/Brightness'),
          automation('bus', 3, 'Song Bus/volume'),
          automation('main', 3, 'Main/volume'),
        ],
      }],
      arrangement: [{ partId: 'part', repeats: 1 }],
      transition: { mode: 'wait' },
    }],
  });
  const compiled = compileSong(show.songs[0], { schemaVersion: 2, rig: show.rig });
  assert.deepEqual(compiled.errors, []);
  const fake = new FakeLive({ tempo: 120 });
  const setup = await provisionRig(fake, show.rig, [compiled], {
    routes: { 'source-audio-2': { inputRouting: 'Ext. In', inputSubRouting: '1' } },
  });
  const bindings = createRuntimeBindings(compiled, {
    songBank: setup.slotBanks.bySong.song,
    bindingTable: setup.bindingTable,
    rigPlan: setup.plan,
  });
  const track = bindings.sources.Guitar.track;
  assert.equal(track, 'ARR-S2-Audio');
  assert.deepEqual(bindings.params, {
    'Song Volume': 'ARR-Bus/Volume',
    'Song Bus/volume': 'ARR-Bus/volume',
    'Main/volume': 'Main/volume',
    'Guitar/volume': `${track}/volume`,
    'Guitar/pan': `${track}/pan`,
    'Guitar/send/Reverb': `${track}/send/Reverb`,
    'Guitar/macro/Brightness': `${track}/macro/Brightness`,
  });
});

// Maintainer, 2026-09-18: the five capture-click modes and the CLICK block, driven
// from core/model/click-windows.js. Two Parts of four bars; a REC at bar 2 of
// each, so the takes are beats [8,12) and [24,28) with lead-ins [4,8) and
// [20,24); the count-in is [0,4) and the Song ends at beat 36.
function twoTakeCompiled({ captureMetronome, secondPartActions = [] }) {
  const show = normalizePlan({
    schemaVersion: 1,
    name: 'Two takes',
    songs: [{
      id: 'two-takes',
      name: 'Two takes',
      bpm: 120,
      timeSig: { num: 4, den: 4 },
      captureMetronome,
      sources: [{ alias: 'Source', type: 'audio', loops: ['Take A', 'Take B'] }],
      assets: [],
      parts: [
        {
          id: 'first',
          name: 'First',
          bars: 4,
          actions: [{ id: 'rec-a', type: 'recordLoop', bar: 2, durationBars: 1, source: 'Source', loop: 'Take A' }],
        },
        {
          id: 'second',
          name: 'Second',
          bars: 4,
          actions: [
            { id: 'rec-b', type: 'recordLoop', bar: 2, durationBars: 1, source: 'Source', loop: 'Take B' },
            ...secondPartActions,
          ],
        },
      ],
      arrangement: ['first', 'second'],
      transition: { mode: 'wait' },
    }],
  });
  return compileSong(show.songs[0]);
}

async function twoTakeEngine(options) {
  const compiled = twoTakeCompiled(options);
  const fake = new FakeLive({ tempo: 120 });
  await provision(fake, compiled);
  const hud = new HudEventLog();
  const engine = new PerformanceEngine({ adapter: fake, compiled, hud });
  await engine.start();
  const metronome = () => fake.timeline
    .filter(({ kind }) => kind === 'metronome')
    .map(({ beat, enabled }) => ({ beat, enabled }));
  const reach = (beat) => drive(fake, async () => (await fake.getTransport()).beats >= beat - EPSILON, { engine });
  return { compiled, fake, hud, engine, metronome, reach };
}

test('firstRecord clicks the lead-in and the first take and stays silent for the second', async () => {
  const { fake, hud, engine, metronome, reach } = await twoTakeEngine({ captureMetronome: 'firstRecord' });
  await reach(36);
  assert.deepEqual(metronome(), [
    { beat: 0, enabled: false },
    { beat: 3.5, enabled: true },
    { beat: 12, enabled: false },
  ]);
  assert.deepEqual(hud.events.filter(({ type }) => type === 'captureMetronomeOn').map(({ startBeat, endBeat }) => ({ startBeat, endBeat })), [
    { startBeat: 4, endBeat: 12 },
  ]);
  assert.equal(fake.timeline.filter(({ kind }) => kind === 'recordComplete').length, 2, 'both takes still record');
  assert.deepEqual(engine.scheduler.errors, []);
  await engine.panic();
});

test('leadIn clicks the bar before each take and is off at the first beat of the take', async () => {
  const { engine, metronome, reach } = await twoTakeEngine({ captureMetronome: 'leadIn' });
  await reach(30);
  assert.deepEqual(metronome(), [
    { beat: 0, enabled: false },
    { beat: 3.5, enabled: true },
    { beat: 8, enabled: false },
    { beat: 19.5, enabled: true },
    { beat: 24, enabled: false },
  ]);
  assert.deepEqual(engine.scheduler.errors, []);
  await engine.panic();
});

test('allRecords clicks the lead-in and every take', async () => {
  const { engine, metronome, reach } = await twoTakeEngine({ captureMetronome: 'allRecords' });
  await reach(30);
  assert.deepEqual(metronome(), [
    { beat: 0, enabled: false },
    { beat: 3.5, enabled: true },
    { beat: 12, enabled: false },
    { beat: 19.5, enabled: true },
    { beat: 28, enabled: false },
  ]);
  await engine.panic();
});

test('always clicks from the count-in to the end of the Song, whatever Live held', async () => {
  const { fake, hud, engine, metronome, reach } = await twoTakeEngine({ captureMetronome: 'always' });
  assert.equal(await fake.getMetronome(), true, 'on before the transport starts');
  await reach(20);
  assert.equal(await fake.getMetronome(), true);
  await drive(fake, () => engine.state === 'Complete', { engine });
  assert.equal(await fake.getMetronome(), false, 'the Song\'s end turns it off');
  assert.deepEqual(metronome(), [{ beat: 0, enabled: true }, { beat: 36, enabled: false }]);
  assert.equal(hud.events.filter(({ type }) => type === 'captureMetronomeOff').length, 1);
});

test('a CLICK block forces the click on over its bars under off, with no lead-in of its own', async () => {
  const { engine, metronome, reach } = await twoTakeEngine({
    captureMetronome: 'off',
    secondPartActions: [{ id: 'click', type: 'metronome', bar: 3, durationBars: 1 }],
  });
  await reach(34);
  // Bar 3 of the second Part is Song bar 7: beats [28,32).
  assert.deepEqual(metronome(), [
    { beat: 0, enabled: false },
    { beat: 27.5, enabled: true },
    { beat: 32, enabled: false },
  ]);
  assert.deepEqual(engine.scheduler.errors, []);
  await engine.panic();
});

test('a CLICK block after the first take unions with firstRecord and the second take stays silent', async () => {
  const { fake, engine, metronome, reach } = await twoTakeEngine({
    captureMetronome: 'firstRecord',
    secondPartActions: [{ id: 'click', type: 'metronome', bar: 3, durationBars: 2 }],
  });
  await reach(26);
  assert.equal(await fake.getMetronome(), false, 'silent through the second take');
  await reach(34);
  assert.deepEqual(metronome(), [
    { beat: 0, enabled: false },
    { beat: 3.5, enabled: true },
    { beat: 12, enabled: false },
    { beat: 27.5, enabled: true },
    // The block runs to the Part's end, which is the Song's; the boundary
    // completes the Song and turns the click off there.
  ]);
  await drive(fake, () => engine.state === 'Complete', { engine });
  assert.equal(await fake.getMetronome(), false);
});

test('a stored first take keeps its place: firstRecord then opens nothing for the second', async () => {
  const compiled = twoTakeCompiled({ captureMetronome: 'firstRecord' });
  const fake = new FakeLive({ tempo: 120 });
  await provision(fake, compiled);
  seedCompletedLoop(fake, createRuntimeBindings(compiled), 'Source', 'Take A');
  const engine = new PerformanceEngine({ adapter: fake, compiled, completedCaptureActionIds: ['rec-a'] });
  await engine.start();
  await drive(fake, async () => (await fake.getTransport()).beats >= 30 - EPSILON, { engine });
  assert.deepEqual(fake.timeline.filter(({ kind, enabled }) => kind === 'metronome' && enabled), []);
  await engine.panic();
});

// The maintainer's rig walk, 2026-09-18: the bridge holds a deferred record from its
// early delivery until the bar before its target. The engine's own work at
// the previous take's end must not wait for that reply.
async function holdingDeferredFake(compiled, { holdBars = 1 } = {}) {
  const fake = new FakeLive({ tempo: 120 });
  fake.capabilities = Object.freeze({ ...fake.capabilities, deferredBarRecordLaunch: true });
  await provision(fake, compiled);
  const original = fake.armAndFireSlots.bind(fake);
  const holds = [];
  fake.armAndFireSlots = (requests) => new Promise((resolve, reject) => {
    const windowBeat = requests[0].options.targetBeat - holdBars * 4;
    const sentAtBeat = fake.transport.beats;
    const release = () => {
      holds.push({ sentAtBeat, releasedAtBeat: fake.transport.beats, targetBeat: requests[0].options.targetBeat });
      original(requests).then(resolve, reject);
    };
    if (fake.transport.beats + EPSILON >= windowBeat) {
      release();
      return;
    }
    let unsubscribe;
    void fake.onTransportTick((transport) => {
      if (transport.beats + EPSILON < windowBeat) return;
      unsubscribe?.();
      unsubscribe = null;
      release();
    }).then((off) => { unsubscribe = off; });
  });
  return { fake, holds };
}

test('a held deferred record no longer freezes the engine: the previous take completes, its gate closes and the click stops on time', async () => {
  const compiled = twoTakeCompiled({ captureMetronome: 'allRecords' });
  const { fake, holds } = await holdingDeferredFake(compiled);
  const hud = new HudEventLog();
  const engine = new PerformanceEngine({ adapter: fake, compiled, hud });
  await engine.start();
  await drive(fake, () => engine.state === 'Complete', { engine });
  // The second take (target 24) was sent 16 beats early and held until 20.
  const held = holds.find(({ targetBeat }) => targetBeat === 24);
  assert.ok(held, 'the second take went through the hold');
  assert.ok(held.sentAtBeat < 12, `sent at ${held.sentAtBeat}, before the first take ended`);
  assert.ok(held.releasedAtBeat >= 20 - EPSILON, `released at ${held.releasedAtBeat}`);
  // Engine-lane work at the first take's end (beat 12) landed at 12, not 20.
  const complete = hud.events.find(({ type, actionId }) => type === 'captureComplete' && actionId === 'rec-a');
  assert.ok(complete && Math.abs(complete.beat - 12) < 0.51, `captureComplete at ${complete?.beat}`);
  const metronome = fake.timeline.filter(({ kind }) => kind === 'metronome').map(({ beat, enabled }) => ({ beat, enabled }));
  assert.deepEqual(metronome.slice(0, 3), [
    { beat: 0, enabled: false },
    { beat: 3.5, enabled: true },
    { beat: 12, enabled: false },
  ]);
  const restore = hud.events.find(({ type, source }) => type === 'captureMonitorRestore' && source === 'Source');
  assert.ok(restore && restore.beat < 13, `gate restore at ${restore?.beat}`);
  assert.equal(fake.timeline.filter(({ kind }) => kind === 'recordComplete').length, 2, 'both takes still record');
  assert.deepEqual(engine.scheduler.errors, []);
  assert.equal(hud.events.some(({ type }) => type === 'error'), false);
});

test('a held deferred record that the bridge refuses still reaches the HUD as a runtime error', async () => {
  const compiled = twoTakeCompiled({ captureMetronome: 'off' });
  const { fake } = await holdingDeferredFake(compiled);
  const original = fake.armAndFireSlots;
  fake.armAndFireSlots = (requests) => (requests[0].options.targetBeat === 24
    ? original(requests).then(() => { throw new AdapterError('slot.launch_boundary_missed', 'too late'); })
    : original(requests));
  const hud = new HudEventLog();
  const engine = new PerformanceEngine({ adapter: fake, compiled, hud });
  await engine.start();
  await drive(fake, () => hud.events.some(({ type }) => type === 'error'), { engine, maxSteps: 200 });
  const error = hud.events.find(({ type }) => type === 'error');
  assert.equal(error.code, 'slot.launch_boundary_missed');
  assert.ok(error.beat >= 20 - EPSILON, `reported when the hold released, at ${error.beat}`);
  await engine.panic();
});
