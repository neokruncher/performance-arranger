import assert from 'node:assert/strict';
import test from 'node:test';
import { FakeLive } from '../adapter/fake-live.js';
import { compileSong } from '../compile/compile.js';
import { normalizePlan } from '../model/normalize.js';
import { planRigFromProfile } from '../model/migrate.js';
import { HudEventLog } from '../sched/events.js';
import { PerformanceEngine } from '../sched/state-machine.js';
import { provisionRig } from '../setup/provision.js';
import { STANDARD_RIG_PROFILE } from '../setup/rig-profile.js';
import { ShowEngine } from '../show/show.js';

test('planned assets use bar quantization while a manual one-shot leaves the plan unchanged', async () => {
  const show = normalizePlan({
    schemaVersion: 1,
    name: 'Assets',
    songs: [{
      id: 'assets',
      name: 'Assets',
      bpm: 120,
      timeSig: { num: 4, den: 4 },
      sources: [],
      assets: [
        { alias: 'Drums', kind: 'clip', quantization: 'bar' },
        { alias: 'Hit', kind: 'oneShot', quantization: 'beat' },
      ],
      parts: [{
        id: 'part',
        name: 'Part',
        bars: 2,
        actions: [{ id: 'drums', type: 'launchClip', bar: 2, asset: 'Drums' }],
      }],
      arrangement: ['part'],
      transition: { mode: 'wait' },
    }],
  });
  const compiled = compileSong(show.songs[0]);
  const fake = new FakeLive({ tempo: 120 });
  await fake.createAssetSlot('Drums', { kind: 'clip', quantization: 'bar' });
  await fake.createAssetSlot('Hit', { kind: 'oneShot', quantization: 'beat' });
  const hud = new HudEventLog();
  const engine = new PerformanceEngine({ adapter: fake, compiled, hud });
  const planBefore = JSON.stringify(compiled);
  await engine.start();
  await fake.advanceBeats(6);
  const dispatchedBefore = [...engine.scheduler.dispatched];
  await engine.triggerAsset('Hit');
  assert.deepEqual([...engine.scheduler.dispatched], dispatchedBefore);
  assert.equal(JSON.stringify(compiled), planBefore);

  await fake.advanceBeats(2);
  const queued = fake.timeline.filter((event) => event.kind === 'slotQueued');
  const landings = queued
    .map(({ track, at, quantization }) => ({ track, at, quantization }))
    .sort((left, right) => left.at - right.at);
  assert.deepEqual(landings, [
    { track: 'ARR-Asset-Hit', at: 7, quantization: 'beat' },
    { track: 'ARR-Asset-Drums', at: 8, quantization: 'bar' },
  ]);
  for (const event of hud.events.filter(({ type }) => ['assetQueued', 'manualAsset'].includes(type))) {
    assert.equal(event.beat, event.readback.requestedAtBeat);
    assert.equal(event.readback.isTriggered, true);
  }
  assert.equal((await fake.getAssetSlot('Hit')).state.isPlaying, true);
  assert.equal((await fake.getAssetSlot('Drums')).state.isPlaying, true);
});

test('prerecorded Clip regions launch exact global slots and stop through each lane Stop row', async () => {
  const show = normalizePlan({
    schemaVersion: 2,
    name: 'Prerecorded Clips',
    rig: planRigFromProfile(STANDARD_RIG_PROFILE),
    warningBars: 0,
    songs: [{
      id: 'song',
      name: 'Song',
      bpm: 240,
      timeSig: { num: 4, den: 4 },
      captureMetronome: 'off',
      sources: [],
      assets: [
        { alias: 'Intro', kind: 'clip', quantization: 'bar', preparedId: 'asset-audio-1:0', laneId: 'asset-audio-1', slot: 0, label: 'Intro' },
        { alias: 'Main', kind: 'clip', quantization: 'bar', preparedId: 'asset-audio-1:1', laneId: 'asset-audio-1', slot: 1, label: 'Main' },
        { alias: 'Pad', kind: 'clip', quantization: 'bar', preparedId: 'asset-audio-2:0', laneId: 'asset-audio-2', slot: 0, label: 'Pad' },
      ],
      parts: [{
        id: 'part',
        name: 'Part',
        bars: 4,
        actions: [
          { id: 'intro', type: 'launchClip', bar: 1, durationBars: 1, asset: 'Intro', quantization: 'bar', warningBars: 0 },
          { id: 'main', type: 'launchClip', bar: 2, durationBars: 2, asset: 'Main', quantization: 'bar', warningBars: 0 },
          { id: 'pad', type: 'launchClip', bar: 1, durationBars: 3, asset: 'Pad', quantization: 'bar', warningBars: 0 },
        ],
      }],
      arrangement: [{ partId: 'part', repeats: 1 }],
      transition: { mode: 'wait' },
    }],
  });
  const compiled = compileSong(show.songs[0], { schemaVersion: 2, rig: show.rig });
  assert.deepEqual(compiled.errors, []);
  const fake = new FakeLive({ tempo: 240 });
  const setup = await provisionRig(fake, show.rig, [compiled], { printEnabled: false });
  const launchBatches = [];
  fake.fireSlots = async (requests) => {
    launchBatches.push(structuredClone(requests));
    return Promise.all(requests.map(({ track, slot, options }) => (
      fake.fireSlot(track, slot, options)
    )));
  };
  for (const { alias, laneId, slot } of [
    { alias: 'Intro', ...compiled.assetBindings.Intro },
    { alias: 'Main', ...compiled.assetBindings.Main },
    { alias: 'Pad', ...compiled.assetBindings.Pad },
  ]) {
    await fake.createAssetSlot(alias, {
      track: setup.bindingTable[laneId].expectedName,
      slot,
      filePath: `/fixtures/${alias.toLowerCase()}.wav`,
    });
  }
  const engine = new ShowEngine({ adapter: fake, show, fixedSetup: setup });
  await engine.start();
  for (let index = 0; index < 72; index += 1) await fake.advanceBeats(0.25);
  assert.deepEqual(engine.currentEngine.scheduler.errors, []);
  assert.deepEqual(launchBatches, [[
    { track: 'ARR-A1', slot: 0, options: { quantization: 'bar', targetBeat: 4 } },
    { track: 'ARR-A2', slot: 0, options: { quantization: 'bar', targetBeat: 4 } },
  ]]);
  assert.deepEqual(fake.timeline.filter(({ kind, at }) => (
    kind === 'slotQueued' && at <= 16
  )).map((event) => ({
    track: event.track, slot: event.slot, at: event.at,
  })), [
    { track: 'ARR-A1', slot: 0, at: 4 },
    { track: 'ARR-A2', slot: 0, at: 4 },
    { track: 'ARR-A1', slot: 1, at: 8 },
  ]);
  assert.deepEqual(fake.timeline.filter(({ kind, at }) => (
    kind === 'stopQueued' && at <= 16
  )).map((event) => ({
    track: event.track, slot: event.slot, at: event.at,
  })), [
    { track: 'ARR-A1', slot: 8, at: 16 },
    { track: 'ARR-A2', slot: 8, at: 16 },
  ]);
});
