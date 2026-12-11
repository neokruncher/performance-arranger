import assert from 'node:assert/strict';
import test from 'node:test';
import { FakeLive } from '../adapter/fake-live.js';
import { compileSong } from '../compile/compile.js';
import { representativeFixedPoolShow } from '../fixtures/representative-12-bars.js';
import { planRigFromProfile } from '../model/migrate.js';
import { normalizePlan } from '../model/normalize.js';
import { provisionRig } from '../setup/provision.js';
import { STANDARD_RIG_PROFILE } from '../setup/rig-profile.js';
import { ShowEngine } from './show.js';

// Series CY3, decision 6: Stop does its work once. ShowEngine.stop() runs
// Panic — one Set-wide stop, one bulk disarm — and the transition's finish
// after it must not re-stop, re-disarm, re-read the capture slots, or rewrite
// Source Bank entries the Song never touched.
test('Stop makes one Set-wide stop and idles only the Sources the Song used', async () => {
  const show = representativeFixedPoolShow({ bpm: 240 });
  const compiled = compileSong(show.songs[0], { schemaVersion: 2, rig: show.rig });
  assert.deepEqual(compiled.errors, []);
  const fake = new FakeLive({ tempo: 240, directMonitoring: true, bulkTrackVolume: true });
  const setup = await provisionRig(fake, show.rig, [compiled], {
    printEnabled: false,
    routes: {
      'source-audio-1': { inputRouting: 'Ext. In' },
      'source-midi-1': { inputRouting: 'All Ins' },
      'source-midi-2': { inputRouting: 'All Ins' },
    },
  });
  const asset = compiled.assetBindings.Drums;
  await fake.createAssetSlot('twelve-bars:Drums', {
    track: setup.bindingTable[asset.laneId].expectedName,
    slot: asset.slot,
    filePath: '/fixtures/r5-drums.wav',
  });
  fake.defineParam('ARR-Bus/Volume', { value: 1, min: 0, max: 1 });
  const engine = new ShowEngine({ adapter: fake, show, fixedSetup: setup });
  await engine.start();
  // Mid-take: the Guitar records on ARR-L1-Audio from beat 12 to 16.
  for (let step = 0; step < 200 && !fake.slot('ARR-L1-Audio', 0).isRecording; step += 1) {
    await fake.advanceBeats(0.25);
  }
  assert.equal(fake.slot('ARR-L1-Audio', 0).isRecording, true);

  const calls = [];
  for (const method of ['stopAllClipsNow', 'stopTracksNow', 'stopTrackNow', 'getSlots', 'getSlot', 'configureTracks', 'armTracks']) {
    const original = fake[method].bind(fake);
    fake[method] = async (...args) => {
      calls.push([method, args]);
      return original(...args);
    };
  }
  await engine.stop();
  assert.equal(engine.state, 'Complete');

  const named = (method) => calls.filter(([name]) => name === method);
  assert.equal(named('stopAllClipsNow').length, 1, 'one Set-wide stop');
  assert.deepEqual(named('stopTrackNow'), [], 'no per-track stop after Panic');
  assert.deepEqual(named('stopTracksNow'), []);
  assert.deepEqual(named('getSlots'), [], 'no capture guard read after Panic');
  assert.deepEqual(named('getSlot'), []);
  // The Fake's armTracks arms each track through arm(); one call is Panic's.
  assert.equal(named('armTracks').length, 1, 'one bulk disarm, Panic\'s');
  const configured = named('configureTracks').flatMap(([, [specs]]) => specs);
  assert.deepEqual(
    configured.map(({ name }) => name).sort(),
    ['ARR-S1-Audio', 'ARR-S1-MIDI', 'ARR-S2-MIDI'],
    'the Song\'s three Sources, not all twelve',
  );
  for (const spec of configured) assert.equal(spec.muted, true, spec.name);
  assert.equal(engine.transition.prequeuedStops.size, 0);

  for (const track of fake.tracks.keys()) {
    for (const [index, slot] of fake.track(track).slots) {
      assert.deepEqual(
        [slot.isPlaying, slot.isRecording, slot.isTriggered],
        [false, false, false],
        `${track} slot ${index} still active after Stop`,
      );
    }
  }
});

// CY3 review ruling (2026-09-22): a Stop that lands inside a Song transition —
// after the incoming Song's routing pass, before the cache advances — must
// idle the incoming Song's Sources too, or they stay routed and unmuted.
function waitSong(number, source) {
  return {
    id: `song-${number}`,
    name: `Song ${number}`,
    bpm: 120,
    timeSig: { num: 4, den: 4 },
    captureMetronome: 'off',
    sources: [source],
    assets: [],
    parts: [{
      id: 'cycle',
      name: 'Cycle',
      bars: 2,
      actions: [{ id: 'monitor-on', type: 'monitorOn', bar: 1, durationBars: 2, source: source.alias }],
    }],
    arrangement: [{ partId: 'cycle', repeats: 1 }],
    transition: { mode: 'wait' },
  };
}

test('Stop inside a transition idles the Sources of both Songs', async () => {
  const show = normalizePlan({
    schemaVersion: 2,
    name: 'Stop mid-transition',
    rig: planRigFromProfile(STANDARD_RIG_PROFILE),
    songs: [
      waitSong(1, { alias: 'Guitar', type: 'audio', sourceBankId: 'source-audio-1', loops: ['Guitar A'] }),
      waitSong(2, { alias: 'Keys', type: 'midi', sourceBankId: 'source-midi-1', loops: ['Keys A'] }),
    ],
  });
  const compiled = show.songs.map((song) => compileSong(song, { schemaVersion: 2, rig: show.rig }));
  for (const song of compiled) assert.deepEqual(song.errors, []);
  const fake = new FakeLive({ tempo: 120, bulkTrackVolume: true });
  const setup = await provisionRig(fake, show.rig, compiled, {
    printEnabled: false,
    routes: {
      'source-audio-1': { inputRouting: 'Ext. In', inputSubRouting: '1' },
      'source-midi-1': { inputRouting: 'All Ins', inputSubRouting: 'All Channels' },
    },
  });
  const engine = new ShowEngine({ adapter: fake, show, fixedSetup: setup });
  await engine.start();
  for (let step = 0; step < 400 && !engine.waiting; step += 1) await fake.advanceBeats(0.5);
  assert.equal(engine.waiting, true);

  // Hold the transition right after the incoming Song's routing pass lands.
  const configureTracks = fake.configureTracks.bind(fake);
  let routed = false;
  let release;
  const held = new Promise((resolve) => { release = resolve; });
  const recorded = [];
  let recording = false;
  fake.configureTracks = async (specs) => {
    const result = await configureTracks(specs);
    if (recording) recorded.push(...specs);
    if (!routed && engine.state === 'Transitioning' && specs.some(({ name }) => name === 'ARR-S1-MIDI')) {
      routed = true;
      await held;
    }
    return result;
  };
  const continuing = engine.continue().catch((error) => error);
  for (let spin = 0; spin < 1_000 && !routed; spin += 1) await new Promise((resolve) => setImmediate(resolve));
  assert.equal(routed, true, 'the incoming routing pass never ran');
  assert.equal(engine.cache.current.songId, 'song-1', 'Stop lands before the cache advances');
  assert.equal(engine.transitionPending, true);
  assert.equal((await fake.inspectTrack('ARR-S1-MIDI')).muted, false, 'the incoming Source is live');

  recording = true;
  await engine.stop();
  recording = false;
  assert.equal(engine.state, 'Complete');
  assert.deepEqual(
    [...new Set(recorded.map(({ name }) => name))].sort(),
    ['ARR-S1-Audio', 'ARR-S1-MIDI'],
    'the outgoing and the incoming Song\'s Sources, nothing else',
  );
  for (const track of ['ARR-S1-Audio', 'ARR-S1-MIDI']) {
    const state = await fake.inspectTrack(track);
    assert.equal(state.muted, true, `${track} muted after Stop`);
    assert.equal(state.inputRouting, 'No Input', `${track} idle after Stop`);
  }
  release();
  await continuing;
});

// Maintainer, 2026-09-25/30: a lane's mute is its loop track's mute, read back, and
// Stop and Panic both clear it. Refused before Start.
for (const ending of ['stop', 'panic']) {
  test(`a lane mute mutes the Source's loop lane and ${ending} clears it`, async () => {
    const show = representativeFixedPoolShow({ bpm: 240 });
    const compiled = compileSong(show.songs[0], { schemaVersion: 2, rig: show.rig });
    const fake = new FakeLive({ tempo: 240, directMonitoring: true, bulkTrackVolume: true });
    const setup = await provisionRig(fake, show.rig, [compiled], {
      printEnabled: false,
      routes: {
        'source-audio-1': { inputRouting: 'Ext. In' },
        'source-midi-1': { inputRouting: 'All Ins' },
        'source-midi-2': { inputRouting: 'All Ins' },
      },
    });
    const asset = compiled.assetBindings.Drums;
    await fake.createAssetSlot('twelve-bars:Drums', {
      track: setup.bindingTable[asset.laneId].expectedName,
      slot: asset.slot,
      filePath: '/fixtures/r5-drums.wav',
    });
    fake.defineParam('ARR-Bus/Volume', { value: 1, min: 0, max: 1 });
    const engine = new ShowEngine({ adapter: fake, show, fixedSetup: setup });
    const [source, { laneIds }] = Object.entries(compiled.sourceBindings)
      .find(([, binding]) => binding.laneIds.includes('loop-audio-1'));
    await assert.rejects(engine.setLaneMute(source, true), { code: 'show.lane_mute_state' });
    await engine.start();
    await fake.advanceBeats(1);
    assert.deepEqual(laneIds, ['loop-audio-1']);

    assert.deepEqual(await engine.setLaneMute(source, true), {
      source, muted: true, tracks: ['ARR-L1-Audio'],
    });
    assert.equal((await fake.inspectTrack('ARR-L1-Audio')).muted, true);
    assert.deepEqual(engine.snapshot().laneMutes, [source]);
    await engine.setLaneMute(source, false);
    assert.equal((await fake.inspectTrack('ARR-L1-Audio')).muted, false);
    assert.deepEqual(engine.snapshot().laneMutes, []);
    await assert.rejects(engine.setLaneMute('Nobody', true), { code: 'show.lane_mute_source' });

    await engine.setLaneMute(source, true);
    await engine[ending]();
    assert.equal((await fake.inspectTrack('ARR-L1-Audio')).muted, false, `${ending} un-mutes the lane`);
    assert.deepEqual(engine.snapshot().laneMutes, []);
  });
}
