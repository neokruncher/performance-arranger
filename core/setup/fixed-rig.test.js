import assert from 'node:assert/strict';
import test from 'node:test';
import { FakeLive } from '../adapter/fake-live.js';
import { compileSong } from '../compile/compile.js';
import { planRigFromProfile } from '../model/migrate.js';
import { confirmRepair, resolveBinding } from './binding.js';
import { STANDARD_RIG_PROFILE } from './rig-profile.js';
import {
  buildRigProvisioningPlan,
  provisionRig,
} from './provision.js';
import { preflightRig, preflightSong, resetSong } from './preflight.js';

function song(id, { asset = true } = {}) {
  return {
    id,
    name: id,
    bpm: 120,
    timeSig: { num: 4, den: 4 },
    captureMetronome: 'auto',
    sources: [{
      alias: 'Guitar',
      type: 'audio',
      sourceBankId: 'source-audio-1',
      laneIds: ['loop-audio-1'],
      loops: ['Guitar A'],
    }],
    assets: asset ? [{
      alias: 'Drums',
      kind: 'clip',
      quantization: 'bar',
      laneId: 'asset-audio-1',
      slot: 0,
      preparedId: 'asset-audio-1:0',
      label: 'Drums',
    }] : [],
    parts: [{
      id: 'part',
      name: 'Part',
      bars: 2,
      actions: [
        ...(asset ? [{
          id: 'drums', type: 'launchClip', bar: 1, asset: 'Drums', quantization: 'bar', warningBars: 2,
        }] : []),
        {
          id: 'capture',
          type: 'recordLoop',
          bar: 1,
          durationBars: 1,
          source: 'Guitar',
          loop: 'Guitar A',
          onFinish: 'play',
          quantization: 'bar',
          warningBars: 2,
        },
        {
          id: 'stop',
          type: 'stopLoop',
          bar: 2,
          source: 'Guitar',
          loop: 'Guitar A',
          quantization: 'bar',
          warningBars: 2,
        },
      ],
    }],
    arrangement: [{ partId: 'part', repeats: 1 }],
    transition: { mode: 'wait' },
  };
}

function compiledSongs(count = 2) {
  return Array.from({ length: count }, (_, index) => (
    compileSong(song(`song-${index + 1}`), { schemaVersion: 2, rig })
  ));
}

const rig = planRigFromProfile(STANDARD_RIG_PROFILE);
const routes = {
  'loop-audio-1': { outputRouting: 'ARR-S1-Audio' },
  'source-audio-1': {
    inputRouting: 'Ext. In',
    inputSubRouting: '1',
    outputRouting: 'ARR-Bus',
  },
  'asset-audio-1': { outputRouting: 'ARR-Bus' },
};

test('one or ten songs request the same fixed physical tracks and deterministic row banks', () => {
  const one = buildRigProvisioningPlan(rig, compiledSongs(1), { routes });
  const ten = buildRigProvisioningPlan(rig, compiledSongs(10), { routes });
  assert.equal(one.tracks.length, 35);
  assert.equal(ten.tracks.length, 35);
  assert.deepEqual(
    ten.tracks.map(({ alias, expectedName, type }) => ({ alias, expectedName, type })),
    one.tracks.map(({ alias, expectedName, type }) => ({ alias, expectedName, type })),
  );
  assert.equal(one.requiredScenes, 9);
  assert.equal(ten.requiredScenes, 30);
  assert.deepEqual(
    one.tracks.slice(-rig.loopLanes.length).map(({ expectedName }) => expectedName),
    rig.loopLanes.map(({ trackAlias }) => trackAlias),
  );
  assert.deepEqual(ten.slotBanks.bySong['song-2'].captureSlots, [{
    source: 'Guitar',
    loop: 'Guitar A',
    laneId: 'loop-audio-1',
    localSlot: 0,
    slot: 3,
  }]);
  assert.equal(ten.slotBanks.bySong['song-10'].stopRow, 29);
  assert.equal(ten.slotBanks.bySong['song-10'].stopSlots['asset-audio-8'], undefined);
  assert.deepEqual(
    ten.tracks.find(({ alias }) => alias === 'asset-audio-8').stopSlots,
    [8],
  );
});

test('explicit setup routes override persisted capture aliases for a harness Rig', () => {
  const preparedRig = structuredClone(rig);
  Object.assign(preparedRig.sourceBank.find(({ id }) => id === 'source-audio-1'), {
    inputRouting: 'Old Input',
    captureInputRouting: 'Old Input',
  });
  const plan = buildRigProvisioningPlan(preparedRig, compiledSongs(1), {
    routes: {
      'source-audio-1': { inputRouting: 'Ext. In', inputSubRouting: '1' },
    },
  });
  const source = plan.tracks.find(({ alias }) => alias === 'source-audio-1');
  assert.equal(source.captureInputRouting, 'Ext. In');
  assert.equal(source.captureInputSubRouting, '1');
  assert.equal(source.inputRouting, 'No Input');
});

test('Asset lanes prepare with No Input while Loop lanes stay armable', async () => {
  const plan = buildRigProvisioningPlan(rig, compiledSongs(1), { routes });
  // Live removes the arm switch on a No-Input track (proven live in F7R),
  // so prepared Loop lanes must NOT declare No Input — they prepare on
  // Live's armable defaults (self-repairing a lane a previous run parked)
  // and song-entry routing parks the unbound ones instead.
  assert.equal(plan.tracks.find(({ alias }) => alias === 'loop-audio-1').inputRouting, 'Ext. In');
  assert.equal(plan.tracks.find(({ alias }) => alias === 'loop-midi-1').inputRouting, 'All Ins');
  assert.equal(plan.tracks.find(({ alias }) => alias === 'asset-audio-1').inputRouting, 'No Input');
  assert.equal('inputRouting' in plan.tracks.find(({ role }) => role === 'Control'), false);

  const overridden = buildRigProvisioningPlan(rig, compiledSongs(1), {
    routes: {
      ...routes,
      'loop-audio-1': { ...routes['loop-audio-1'], inputRouting: 'Ext. In' },
    },
  });
  assert.equal(overridden.tracks.find(({ alias }) => alias === 'loop-audio-1').inputRouting, 'Ext. In');

  const fake = new FakeLive();
  await provisionRig(fake, rig, compiledSongs(1), { routes });
  assert.equal((await fake.inspectTrack('ARR-L1-Audio')).inputRouting, 'Ext. In');
  assert.equal((await fake.inspectTrack('ARR-A1')).inputRouting, 'No Input');
});

test('fixed-rig provisioning is idempotent and caches exact bindings', async () => {
  const fake = new FakeLive();
  const compiled = compiledSongs();
  const first = await provisionRig(fake, rig, compiled, { routes, mode: 'Idle' });
  const second = await provisionRig(fake, rig, compiled, { routes, mode: 'Idle' });

  assert.equal(first.created.length, 35);
  assert.deepEqual(first.reused, []);
  assert.deepEqual(second.created, []);
  assert.deepEqual(second.reused, first.created);
  assert.equal((await fake.findTracks()).length, 35);
  assert.equal(fake.sceneCount, 9);
  assert.equal(Object.keys(second.bindingTable).length, 35);
  assert.equal(second.bindingTable['loop-audio-1'].expectedName, 'ARR-L1-Audio');
  assert.equal((await fake.inspectTrack('ARR-S1-Audio')).thru, false);
  assert.equal((await fake.inspectTrack('ARR-S1-Audio')).muted, true);
  assert.equal((await fake.inspectTrack('ARR-S1-Audio')).monitoringState, 'in');
  assert.equal((await fake.inspectTrack('ARR-S1-Audio')).inputRouting, 'No Input');
  assert.equal((await fake.inspectTrack('ARR-L1-Audio')).outputRouting, 'ARR-S1-Audio');
  assert.equal(first.plan.tracks.find(({ alias }) => alias === 'source-audio-1').captureInputRouting, 'Ext. In');
  assert.equal(first.plan.tracks.find(({ alias }) => alias === 'source-audio-1').captureInputSubRouting, '1');
  assert.equal((await fake.inspectTrack('ARR-Bus')).monitoringState, 'in');
  assert.equal((await fake.inspectTrack('ARR-Bus')).inputRouting, 'No Input');
  assert.equal((await fake.inspectTrack('ARR-Bus')).outputRouting, 'Main');
  await assert.rejects(
    provisionRig(fake, rig, compiled, { routes, mode: 'Performance' }),
    (error) => error.code === 'provision.mode',
  );
});

// S2a: a Set provisioned under the eight-Source profile gains exactly the two
// new MIDI Sources on its first bind — one MIDI track created each, inside
// the one bulk provisioning call production makes (T5) — and nothing else is
// created, deleted, or re-indexed. No template `.als` changes carry the
// growth; provisioning does.
test('a Set holding the old eight Sources gains exactly four MIDI tracks on first bind', async () => {
  const fake = new FakeLive();
  const compiled = compiledSongs();
  const grown = ['source-midi-5', 'source-midi-6', 'source-midi-7', 'source-midi-8'];
  const eightSourceRig = {
    ...rig,
    id: 'eight-source-legacy',
    sourceBank: rig.sourceBank.filter(({ id }) => !grown.includes(id)),
  };
  const before = await provisionRig(fake, eightSourceRig, compiled, { routes, mode: 'Idle' });
  assert.equal(before.created.length, 31);
  const namesBefore = (await fake.findTracks()).map(({ name }) => name);

  const mutations = { provisionTracks: 0, audio: 0, midi: 0 };
  const provisionTracks = fake.provisionTracks.bind(fake);
  fake.provisionTracks = async (...args) => {
    mutations.provisionTracks += 1;
    return provisionTracks(...args);
  };
  const createTrack = fake.createTrack.bind(fake);
  fake.createTrack = async (name, type, ...rest) => {
    mutations[type] += 1;
    return createTrack(name, type, ...rest);
  };
  const grownSet = await provisionRig(fake, rig, compiled, { routes, mode: 'Idle' });

  assert.deepEqual(grownSet.created, ['ARR-S5-MIDI', 'ARR-S6-MIDI', 'ARR-S7-MIDI', 'ARR-S8-MIDI']);
  assert.deepEqual(mutations, { provisionTracks: 1, audio: 0, midi: 4 });
  assert.equal(grownSet.reused.length, 31);
  assert.deepEqual(fake.timeline.filter(({ kind }) => kind === 'trackDeleted'), []);
  const namesAfter = (await fake.findTracks()).map(({ name }) => name);
  assert.deepEqual(namesAfter.slice(0, 31), namesBefore, 'existing tracks keep their order');
  assert.deepEqual(namesAfter.slice(31), ['ARR-S5-MIDI', 'ARR-S6-MIDI', 'ARR-S7-MIDI', 'ARR-S8-MIDI']);
  for (const [alias, binding] of Object.entries(before.bindingTable)) {
    assert.equal(grownSet.bindingTable[alias].lastIndex, binding.lastIndex, `${alias} index moved`);
  }
  for (const alias of grown) {
    const track = await fake.inspectTrack(grownSet.bindingTable[alias].expectedName);
    assert.equal(track.type, 'midi');
    assert.equal(track.inputRouting, 'No Input');
    assert.equal(track.monitoringState, 'in');
    assert.equal(track.muted, true);
  }
});

test('fixed-rig bulk provisioning carries every reserved row and exact route read-back', async () => {
  const fake = new FakeLive();
  const batches = [];
  fake.provisionTracks = async (specs) => {
    batches.push(structuredClone(specs));
    const existing = new Set((await fake.findTracks()).map(({ name }) => name));
    return Promise.all(specs.map(async (spec) => {
      const created = !existing.has(spec.name);
      if (created) {
        await (spec.type === 'audio'
          ? fake.createAudioTrack(spec.name)
          : fake.createMidiTrack(spec.name));
      }
      const track = await fake.configureTrack(spec.name, spec);
      const armed = await fake.arm(spec.name, spec.armed);
      return {
        created,
        track: { ...track, armed },
        slots: await Promise.all(spec.stopSlots.map((slot) => fake.getSlot(spec.name, slot))),
        ...(spec.thru === undefined ? {} : { thru: fake.track(spec.name).thru }),
      };
    }));
  };
  const setup = await provisionRig(fake, rig, compiledSongs(), { routes });
  assert.equal(batches.length, 1);
  assert.equal(batches[0].length, 35);
  assert.deepEqual(batches[0].find(({ name }) => name === 'ARR-L1-Audio').stopSlots, [2, 5]);
  assert.equal(batches[0].find(({ name }) => name === 'ARR-S1-Audio').inputRouting, 'No Input');
  assert.equal(batches[0].find(({ name }) => name === 'ARR-S1-Audio').monitorState, 'in');
  assert.equal(setup.plan.tracks.find(({ alias }) => alias === 'source-audio-1').captureInputSubRouting, '1');
  assert.equal(setup.created.length, 35);
  assert.equal(setup.bindingTable['song-bus'].expectedName, 'ARR-Bus');
});

test('fixed-rig provisioning rejects a setter read-back mismatch', async () => {
  const fake = new FakeLive();
  const configureTrack = fake.configureTrack.bind(fake);
  fake.configureTrack = async (...args) => ({
    ...await configureTrack(...args),
    muted: 'stale',
  });
  await assert.rejects(
    provisionRig(fake, rig, compiledSongs(1), { routes }),
    (error) => error.code === 'provision.readback',
  );
});

async function preparedFixture() {
  const fake = new FakeLive();
  const compiled = compiledSongs();
  const setup = await provisionRig(fake, rig, compiled, { routes });
  fake.defineDevice('ARR-S1-Audio', {
    name: 'Prepared Guitar',
    className: 'AudioEffectGroupDevice',
    parameters: [{ originalName: 'Device On', value: 1 }],
  });
  const asset = compiled[0].assetBindings.Drums;
  await fake.createAssetSlot('song-1:Drums', {
    track: 'ARR-A1',
    slot: asset.slot,
    filePath: '/fixtures/drums.wav',
  });
  await fake.setClipName('ARR-A1', asset.slot, 'Drums');
  return { fake, compiled, setup };
}

test('rig and song preflight prove prepared devices, routes, slots, and next-song cache', async () => {
  const { fake, compiled, setup } = await preparedFixture();
  const rigResult = await preflightRig(fake, setup, {
    requiredDevices: [{
      trackId: 'source-audio-1',
      name: 'Prepared Guitar',
      className: 'AudioEffectGroupDevice',
    }],
    requiredParameters: [{
      trackId: 'source-audio-1',
      name: 'Prepared Guitar',
      originalName: 'Device On',
    }],
  });
  assert.equal(rigResult.ok, true);

  const songResult = await preflightSong(fake, compiled[0], setup, {
    requiredAssets: [{ asset: 'Drums', name: 'Drums', filePath: '/fixtures/drums.wav' }],
    expectedRoutes: {
      'loop-audio-1': { outputRouting: 'ARR-S1-Audio' },
      'source-audio-1': {
        inputRouting: 'No Input',
        outputRouting: 'ARR-Bus',
        monitorState: 'in',
        muted: true,
      },
      'song-bus': {
        inputRouting: 'No Input',
        outputRouting: 'Main',
        monitorState: 'in',
        muted: false,
      },
    },
    requireNextSong: true,
    nextSongId: 'song-2',
  });
  assert.equal(songResult.ok, true);
  assert.deepEqual(songResult.issues, []);
});

test('song preflight rejects the known-incompatible raw Push capture route', async () => {
  const { fake, compiled, setup } = await preparedFixture();
  const source = setup.plan.tracks.find(({ alias }) => alias === 'source-audio-1');
  source.captureInputRouting = 'Push2 Input';
  const result = await preflightSong(fake, compiled[0], setup);
  assert.equal(result.ok, false);
  assert.deepEqual(result.issues.filter(({ code }) => code === 'capture.routing_incompatible'), [{
    code: 'capture.routing_incompatible',
    message: 'Source capture input route is known to be incompatible',
    details: {
      source: 'Guitar', sourceBankId: 'source-audio-1', inputRouting: 'Push2 Input',
    },
  }]);
});

test('rig preflight requires Loop lanes, not idle Source Bank tracks, to be armable', async () => {
  const { fake, setup } = await preparedFixture();
  fake.track('ARR-S1-Audio').canBeArmed = false;
  assert.equal((await preflightRig(fake, setup)).ok, true);

  fake.track('ARR-L1-Audio').canBeArmed = false;
  const result = await preflightRig(fake, setup);
  assert.equal(result.ok, false);
  assert.equal(result.issues.some(({ code, details }) => (
    code === 'track.unarmable' && details.track === 'ARR-L1-Audio'
  )), true);
});

test('preflight reports occupied capture, missing asset, broken route, stop row, and cache', async () => {
  const { fake, compiled, setup } = await preparedFixture();
  const bank = setup.slotBanks.bySong['song-1'];
  fake.slot('ARR-L1-Audio', bank.captureSlots[0].slot).hasClip = true;
  fake.slot('ARR-A1', compiled[0].assetBindings.Drums.slot).hasClip = false;
  fake.slot('ARR-L2-Audio', bank.stopRow).hasStopButton = false;
  fake.track('ARR-L1-Audio').outputRouting = 'Wrong';
  fake.track('ARR-S1-Audio').monitoringState = 'auto';
  fake.track('ARR-Bus').muted = true;

  const result = await preflightSong(fake, compiled[0], setup, {
    expectedRoutes: {
      'loop-audio-1': { outputRouting: 'ARR-S1-Audio' },
      'source-audio-1': { monitorState: 'in' },
      'song-bus': { muted: false },
    },
    requireNextSong: true,
    nextSongId: 'song-2',
    cachedSongIds: ['song-1'],
  });
  const codes = result.issues.map(({ code }) => code);
  for (const code of [
    'clip.missing',
    'next_song.missing',
    'routing.output',
    'slot.capture_occupied',
    'slot.stop_button',
    'track.monitor',
    'track.mute',
  ]) assert.equal(codes.includes(code), true, `missing ${code}`);

  const resetPreparation = await preflightSong(fake, compiled[0], setup, {
    allowOccupiedCaptureSlots: true,
  });
  assert.equal(
    resetPreparation.issues.some(({ code }) => code === 'slot.capture_occupied'),
    false,
  );
  assert.equal(resetPreparation.issues.some(({ code }) => code === 'clip.missing'), true);
  assert.equal(resetPreparation.issues.some(({ code }) => code === 'slot.stop_button'), true);
});

test('fixed-rig rename remains a repair candidate until explicitly confirmed', async () => {
  const { fake, setup } = await preparedFixture();
  const index = setup.bindings.findIndex(({ alias }) => alias === 'loop-audio-1');
  const binding = setup.bindings[index];
  const track = fake.track(binding.expectedName);
  track.name = 'ARR-Loop-Audio-Renamed';
  fake.tracks = new Map([...fake.tracks].map(([name, current]) => (
    name === binding.expectedName ? [track.name, track] : [name, current]
  )));

  const repair = await preflightRig(fake, setup);
  assert.equal(repair.issues.some(({ code }) => code === 'binding.repair_required'), true);
  setup.bindings[index] = confirmRepair(resolveBinding(binding, await fake.findTracks()));
  assert.equal((await preflightRig(fake, setup)).ok, true);
});

// The maintainer's rig walk, 2026-09-19: a record trigger left on an EMPTY capture slot
// by a Stop right after its fire recorded the lane from beat 0 of the next
// run. Restart Song clears it and reads it back quiet, take or no take.
test('Reset Song clears a record trigger left on an empty capture slot', async () => {
  const { fake, compiled, setup } = await preparedFixture();
  const capture = setup.slotBanks.bySong['song-1'].captureSlots[0];
  fake.slot('ARR-L1-Audio', capture.slot).isTriggered = true;
  const reset = await resetSong(fake, compiled[0], setup);
  assert.deepEqual(reset.deleted.map(({ laneId, slot, clearedTrigger }) => ({ laneId, slot, clearedTrigger })), [{
    laneId: 'loop-audio-1', slot: capture.slot, clearedTrigger: true,
  }]);
  assert.equal((await fake.getSlot('ARR-L1-Audio', capture.slot)).isTriggered, false);
  assert.ok(fake.timeline.some(({ kind, track }) => kind === 'trackStoppedNow' && track === 'ARR-L1-Audio'));
});

// Series TV: a variant slot is declared like a capture slot, so Reset Song
// deletes a variant clip with the take, and nothing in reset.js knows it.
function transposedSong(id) {
  const base = song(id, { asset: false });
  return {
    ...base,
    sources: [...base.sources, {
      alias: 'Bass', type: 'midi', sourceBankId: 'source-midi-1', laneIds: ['loop-midi-1'], loops: ['Bass A'],
    }],
    parts: [{
      id: 'part',
      name: 'Part',
      bars: 6,
      actions: [
        { id: 'take', type: 'recordLoop', bar: 1, durationBars: 1, source: 'Bass', loop: 'Bass A', quantization: 'bar', warningBars: 1 },
        {
          id: 'fifth', type: 'playLoop', bar: 3, durationBars: 2, source: 'Bass', loop: 'Bass A',
          transpose: { unit: 'semitones', amount: 7 }, quantization: 'bar', warningBars: 0,
        },
      ],
    }],
  };
}

test('Reset Song deletes a variant clip with the take', async () => {
  const fake = new FakeLive();
  const compiled = [compileSong(transposedSong('song-1'), { schemaVersion: 2, rig })];
  assert.deepEqual(compiled[0].errors, []);
  const setup = await provisionRig(fake, rig, compiled, { routes });
  const bank = setup.slotBanks.bySong['song-1'];
  const [variant] = bank.variantSlots;
  assert.equal(variant.variantKey, 'semitones+7');
  const track = setup.bindingTable['loop-midi-1'].expectedName;
  fake.slot(track, bank.captureSlots.find(({ loop }) => loop === 'Bass A').slot).hasClip = true;
  await fake.createMidiClip(track, variant.slot, { lengthBeats: 4, name: variant.name });
  const reset = await resetSong(fake, compiled[0], setup);
  assert.deepEqual(reset.deleted.map(({ laneId, slot }) => ({ laneId, slot })).sort((a, b) => a.slot - b.slot), [
    { laneId: 'loop-midi-1', slot: bank.captureSlots.find(({ loop }) => loop === 'Bass A').slot },
    { laneId: 'loop-midi-1', slot: variant.slot },
  ]);
  assert.equal((await fake.getSlot(track, variant.slot)).hasClip, false);
});

test('Reset Song re-resolves exact bindings, deletes only mutable captures, and never assets', async () => {
  const { fake, compiled, setup } = await preparedFixture();
  const bank = setup.slotBanks.bySong['song-1'];
  const capture = bank.captureSlots[0];
  const asset = compiled[0].assetBindings.Drums;
  fake.slot('ARR-L1-Audio', capture.slot).hasClip = true;

  const reset = await resetSong(fake, compiled[0], setup);
  assert.deepEqual(reset.deleted.map(({ laneId, slot }) => ({ laneId, slot })), [{
    laneId: 'loop-audio-1', slot: capture.slot,
  }]);
  assert.equal((await fake.getSlot('ARR-L1-Audio', capture.slot)).hasClip, false);
  assert.equal((await fake.getSlot('ARR-A1', asset.slot)).hasClip, true);
  await assert.rejects(
    resetSong(fake, compiled[0], setup, { mode: 'Performance' }),
    (error) => error.code === 'reset.mode',
  );

  const binding = setup.bindingTable['loop-audio-1'];
  const track = fake.track(binding.expectedName);
  track.name = 'ARR-Loop-Audio-Renamed';
  fake.tracks = new Map([...fake.tracks].map(([name, current]) => (
    name === binding.expectedName ? [track.name, track] : [name, current]
  )));
  fake.slot(track.name, capture.slot).hasClip = true;
  await assert.rejects(
    resetSong(fake, compiled[0], setup),
    (error) => error.code === 'binding.repair_required',
  );
});

// S2c: a Source whose sound the Rack no longer holds is marked the way a
// vanished capture route is, naming the track and the chain, so the failure
// panel can print both.
function soundSong(id, sound) {
  const base = song(id, { asset: false });
  return {
    ...base,
    sources: [...base.sources, {
      alias: 'Keys',
      type: 'midi',
      sourceBankId: 'source-midi-1',
      laneIds: ['loop-midi-1'],
      loops: ['Keys A'],
      sound,
    }],
  };
}

async function soundFixture(sound) {
  const fake = new FakeLive();
  const compiled = [compileSong(soundSong('song-1', sound), { schemaVersion: 2, rig })];
  const setup = await provisionRig(fake, rig, compiled, { routes });
  return { fake, compiled, setup };
}

test('song preflight marks a sound the Rack does not hold as sound_missing', async () => {
  const { fake, compiled, setup } = await soundFixture('Keys');
  const noRack = await preflightSong(fake, compiled[0], setup);
  assert.deepEqual(noRack.issues.filter(({ code }) => code === 'sound_missing'), [{
    code: 'sound_missing',
    message: 'the Rack on the Source track holds no chain by this name',
    details: {
      source: 'Keys', sourceBankId: 'source-midi-1', track: 'ARR-S1-MIDI', sound: 'Keys', chains: [],
    },
  }]);

  fake.defineInstrumentRack('ARR-S1-MIDI', { chains: ['Pad'] });
  const wrongChains = await preflightSong(fake, compiled[0], setup);
  assert.equal(wrongChains.ok, false);
  assert.deepEqual(
    wrongChains.issues.filter(({ code }) => code === 'sound_missing').map(({ details }) => details),
    [{
      source: 'Keys', sourceBankId: 'source-midi-1', track: 'ARR-S1-MIDI', sound: 'Keys', chains: ['Pad'],
    }],
  );
});

test('song preflight accepts a sound the Rack holds and ignores a Source without one', async () => {
  const { fake, compiled, setup } = await soundFixture('Keys');
  fake.defineInstrumentRack('ARR-S1-MIDI', { chains: ['Keys', 'Pad'] });
  const result = await preflightSong(fake, compiled[0], setup);
  assert.deepEqual(result.issues, []);
  assert.equal(result.ok, true);

  const bare = await soundFixture(undefined);
  const untouched = await preflightSong(bare.fake, bare.compiled[0], bare.setup);
  assert.deepEqual(untouched.issues.filter(({ code }) => code === 'sound_missing'), []);
});

// T5 (2026-09-10): production provisions through one bulk `provisionTracks`
// and preflight reads through `inspectTracks`, and FakeLive implemented
// neither, so every offline provision and preflight ran the per-track
// fallback Live never runs. The Fake now takes the bulk branch by default;
// the fallback runs only where a test asks for it by removing the calls.
function countCalls(fake, methods) {
  const calls = Object.fromEntries(methods.map((method) => [method, 0]));
  for (const method of methods) {
    const original = fake[method]?.bind(fake);
    if (!original) continue;
    fake[method] = async (...args) => {
      calls[method] += 1;
      return original(...args);
    };
  }
  return calls;
}

test('provisionRig and preflightRig take the bulk calls on FakeLive, with bridge-shaped read-backs', async () => {
  const fake = new FakeLive();
  const calls = countCalls(fake, ['provisionTracks', 'createAudioTrack', 'createMidiTrack', 'findTracks', 'inspectTracks', 'inspectTrack']);
  const setup = await provisionRig(fake, rig, compiledSongs(), { routes, mode: 'Idle' });
  assert.equal(calls.provisionTracks, 1);
  assert.deepEqual([calls.createAudioTrack, calls.createMidiTrack, calls.findTracks], [0, 0, 0], 'no per-track fallback');
  assert.equal(setup.created.length, 35);
  const source = setup.tracks.find(({ name }) => name === 'ARR-S1-Audio');
  assert.equal(source.outputRouting, 'ARR-Bus');
  assert.equal(source.inputRouting, 'No Input', 'a Source waits gated until a capture opens it');
  assert.equal(source.armed, false);
  assert.ok(Number.isInteger(source.index));
  // The Fake's bulk calls read through its own inspectTrack, so only calls
  // made OUTSIDE a bulk call count as one-at-a-time reads.
  let inBulk = 0;
  let direct = 0;
  const inspectTracks = fake.inspectTracks;
  fake.inspectTracks = async (...args) => {
    inBulk += 1;
    try { return await inspectTracks(...args); } finally { inBulk -= 1; }
  };
  const inspectTrack = fake.inspectTrack;
  fake.inspectTrack = async (...args) => {
    if (inBulk === 0) direct += 1;
    return inspectTrack(...args);
  };
  const before = calls.inspectTracks;
  assert.ok((await preflightRig(fake, setup)).ok);
  assert.ok(calls.inspectTracks > before, 'preflight reads tracks in bulk');
  assert.equal(direct, 0, 'and never one at a time');
});

test('the per-track fallback binds the same Rig when an adapter lacks the bulk calls', async () => {
  const bulk = await provisionRig(new FakeLive(), rig, compiledSongs(), { routes, mode: 'Idle' });
  const fake = new FakeLive();
  fake.provisionTracks = undefined;
  fake.inspectTracks = undefined;
  const calls = countCalls(fake, ['createAudioTrack', 'createMidiTrack', 'inspectTrack']);
  const perTrack = await provisionRig(fake, rig, compiledSongs(), { routes, mode: 'Idle' });
  assert.equal(calls.createAudioTrack + calls.createMidiTrack, 35);
  assert.deepEqual(
    perTrack.bindings.map(({ alias, expectedName, lastIndex }) => [alias, expectedName, lastIndex]),
    bulk.bindings.map(({ alias, expectedName, lastIndex }) => [alias, expectedName, lastIndex]),
  );
  assert.ok((await preflightRig(fake, perTrack)).ok);
  assert.ok(calls.inspectTrack > 0);
});

// S3c: a target the Set does not have is refused at drop, and flagged by
// preflight if it disappears later — named by the Source, in words.
test('song preflight reports an automation target the Set no longer has, in words', async () => {
  const base = song('song-1', { asset: false });
  const automation = (id, bar, target) => ({
    id, type: 'setParam', bar, target, value: 0.5, row: 0, quantization: 'bar', warningBars: 0,
  });
  base.parts[0].actions.push(
    automation('send-kept', 1, 'Guitar/send/A-Reverb'),
    automation('send-gone', 1, 'Guitar/send/Verb'),
    automation('macro-gone', 2, 'Guitar/macro/Brightness'),
    automation('main', 2, 'Main/volume'),
  );
  const fake = new FakeLive();
  fake.defineReturnTrack('A-Reverb');
  const compiled = [compileSong(base, { schemaVersion: 2, rig })];
  const setup = await provisionRig(fake, rig, compiled, { routes });
  const result = await preflightSong(fake, compiled[0], setup);
  assert.deepEqual(result.issues.filter(({ code }) => code === 'param.missing').map(({ message, details }) => ({
    message, target: details.target,
  })), [
    { message: 'Guitar · Send · Verb: the Set has no return named Verb', target: 'Guitar/send/Verb' },
    { message: 'Guitar · Macro · Brightness: the Rack has no macro named Brightness', target: 'Guitar/macro/Brightness' },
  ]);
});

// K4: a Song that names a variation the Source's Rack does not have is marked
// variation_missing (no Rack, or an index past its count), and a Rack whose
// macros are mapped to nothing — a recall would move nothing — is marked
// variation_unmapped, worded the way sound_missing is.
async function variationFixture(variation) {
  const fake = new FakeLive();
  const songShape = soundSong('song-1', undefined);
  songShape.sources.at(-1).variation = variation;
  const compiled = [compileSong(songShape, { schemaVersion: 2, rig })];
  const setup = await provisionRig(fake, rig, compiled, { routes });
  return { fake, compiled, setup };
}

test('song preflight marks a missing or unmapped variation, and accepts one the Rack holds', async () => {
  const { fake, compiled, setup } = await variationFixture(2);
  const variationIssues = async () => (await preflightSong(fake, compiled[0], setup)).issues
    .filter(({ code }) => code.startsWith('variation_'));
  assert.deepEqual(await variationIssues(), [{
    code: 'variation_missing',
    message: 'the Rack on the Source track has no variation at this index',
    details: { source: 'Keys', sourceBankId: 'source-midi-1', track: 'ARR-S1-MIDI', variation: 2, variationCount: 0 },
  }]);

  fake.defineDrumRack('ARR-S1-MIDI', { variations: [[1], [2]], mappedMacros: [] });
  assert.deepEqual((await variationIssues()).map(({ code, details }) => [code, details.variationCount]), [
    ['variation_missing', 2],
    ['variation_unmapped', 2],
  ]);

  fake.track('ARR-S1-MIDI').devices = [];
  fake.defineDrumRack('ARR-S1-MIDI', { variations: [[1], [2], [3]], mappedMacros: [0] });
  assert.deepEqual(await variationIssues(), []);
  const bare = await variationFixture(undefined);
  assert.deepEqual((await preflightSong(bare.fake, bare.compiled[0], bare.setup)).issues
    .filter(({ code }) => code.startsWith('variation_')), []);
});
