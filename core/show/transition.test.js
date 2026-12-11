import assert from 'node:assert/strict';
import test from 'node:test';
import { FakeLive } from '../adapter/fake-live.js';
import { HudEventLog } from '../sched/events.js';
import { TransitionCoordinator } from './transition.js';

async function createFixedTransitionFixture({ params, targets, bpm = 120 }) {
  const fake = new FakeLive({ bulkTrackVolume: true, numericReadback: 'float32' });
  await fake.createAudioTrack('ARR-Bus');
  fake.defineParam('ARR-Bus/Volume', { value: 1, min: 0, max: 1 });
  for (const target of Object.values(targets)) {
    if (target !== 'ARR-Bus/Volume') fake.defineParam(target, { value: 1, min: 0, max: 1 });
  }
  return {
    fake,
    incoming: {
      songId: 'next',
      bindingStatus: 'ready',
      compiled: {
        song: { bpm, timeSig: { num: 4, den: 4 } },
        parts: [{ entryState: { sources: {}, params } }],
      },
      bindings: {
        mode: 'fixed',
        songId: 'next',
        rig: {
          sourceBank: [],
          loopLanes: [],
          assetLanes: [],
          songBus: { track: 'ARR-Bus' },
        },
        sources: {},
        assets: {},
        loops: {},
        bank: { captureSlots: [], rerecordSlots: [] },
        params: targets,
      },
    },
  };
}

async function executeFixedTransition(fake, incoming) {
  const transition = new TransitionCoordinator({ adapter: fake, hud: new HudEventLog() });
  return transition.execute({
    outgoing: null,
    incoming,
    beat: 0,
    startIncoming: async () => 'started',
  });
}

test('fixed transition accepts float32-rounded Song Volume bulk read-back', async () => {
  const { fake, incoming } = await createFixedTransitionFixture({
    params: { 'Song Volume': 0.85 },
    targets: { 'Song Volume': 'ARR-Bus/Volume' },
  });
  assert.equal(await executeFixedTransition(fake, incoming), 'started');
  assert.equal(Math.fround(0.85), 0.8500000238418579);
});

test('fixed transition accepts a float32-rounded non-volume parameter read-back', async () => {
  const { fake, incoming } = await createFixedTransitionFixture({
    params: { Tone: 0.85 },
    targets: { Tone: 'ARR-Bus/Tone' },
  });
  assert.equal(await executeFixedTransition(fake, incoming), 'started');
  assert.equal(Math.fround(0.85), 0.8500000238418579);
});

test('fixed transition rejects a material numeric read-back mismatch', async () => {
  const { fake, incoming } = await createFixedTransitionFixture({
    params: { Tone: 0.85 },
    targets: { Tone: 'ARR-Bus/Tone' },
  });
  const setParam = fake.setParam.bind(fake);
  fake.setParam = async (...args) => {
    await setParam(...args);
    return 0.75;
  };
  await assert.rejects(executeFixedTransition(fake, incoming), (error) => (
    error.code === 'transition.failed'
    && error.details.cause.code === 'transition.param_readback'
  ));
});

test('fixed transition accepts a float32-rounded fractional tempo read-back', async () => {
  const { fake, incoming } = await createFixedTransitionFixture({
    bpm: 118.1,
    params: {},
    targets: {},
  });
  assert.equal(await executeFixedTransition(fake, incoming), 'started');
  assert.equal(Math.fround(118.1), 118.0999984741211);
});

// S2c: a Song's sound is a Rack chain the transition selects on the Source's
// track, read back, before the count-in — the first note is the new sound.
async function createSoundTransitionFixture({ sound, chains = ['Keys', 'Pad'], rack = true }) {
  const fake = new FakeLive({ bulkTrackVolume: true });
  await fake.createAudioTrack('ARR-Bus');
  fake.defineParam('ARR-Bus/Volume', { value: 1, min: 0, max: 1 });
  await fake.createMidiTrack('ARR-S1-MIDI');
  if (rack) fake.defineInstrumentRack('ARR-S1-MIDI', { chains });
  return {
    fake,
    incoming: {
      songId: 'next',
      bindingStatus: 'ready',
      compiled: {
        song: {
          bpm: 120,
          timeSig: { num: 4, den: 4 },
          sounds: [{ source: 'Lead', sound }],
        },
        parts: [{ entryState: { sources: {}, params: {} } }],
      },
      bindings: {
        mode: 'fixed',
        songId: 'next',
        rig: {
          sourceBank: [],
          loopLanes: [],
          assetLanes: [],
          songBus: { track: 'ARR-Bus' },
        },
        sources: {
          Lead: { sourceBankId: 'source-midi-1', track: 'ARR-S1-MIDI', laneIds: [] },
        },
        assets: {},
        loops: {},
        bank: { captureSlots: [], rerecordSlots: [] },
        params: {},
      },
    },
  };
}

async function executeSoundTransition(fake, incoming) {
  const transition = new TransitionCoordinator({ adapter: fake, hud: new HudEventLog() });
  return transition.execute({
    outgoing: null,
    incoming,
    beat: 0,
    startIncoming: async () => {
      await fake.play();
      return 'started';
    },
  });
}

test('a Song sound is selected on the Rack and read back before the transport plays', async () => {
  const { fake, incoming } = await createSoundTransitionFixture({ sound: 'Pad' });
  assert.equal(await executeSoundTransition(fake, incoming), 'started');
  const kinds = fake.timeline.map(({ kind }) => kind);
  const write = kinds.indexOf('rackChain');
  const play = kinds.indexOf('transportPlay');
  assert.ok(write >= 0, 'the chain mutes must be written');
  assert.ok(play > write, 'the sound write must precede the transport start');
  assert.deepEqual(fake.timeline[write], {
    beat: 0, kind: 'rackChain', track: 'ARR-S1-MIDI', chain: 'Pad', muted: [true, false], selector: 0,
  });
  assert.equal((await fake.rackChains('ARR-S1-MIDI')).selector.value, 0);
  assert.deepEqual(fake.audibleChains('ARR-S1-MIDI'), ['Pad'], 'the Fake ear hears exactly the sound');
});

test('a sound the Rack no longer holds fails the transition before the transport plays', async () => {
  const { fake, incoming } = await createSoundTransitionFixture({ sound: 'Organ' });
  await assert.rejects(executeSoundTransition(fake, incoming), (error) => (
    error.code === 'transition.failed'
    && error.details.cause.code === 'rack.chain_missing'
    && error.details.cause.details.track === 'ARR-S1-MIDI'
    && error.details.cause.details.chain === 'Organ'
  ));
  assert.equal(fake.timeline.some(({ kind }) => kind === 'transportPlay'), false);
});

test('a sound read-back on another chain, a wrong mute pattern, or a moved selector fails the transition', async () => {
  const { fake, incoming } = await createSoundTransitionFixture({ sound: 'Pad' });
  const setRackChain = fake.setRackChain.bind(fake);
  fake.setRackChain = async (...args) => ({ ...await setRackChain(...args), chain: 'Keys' });
  await assert.rejects(executeSoundTransition(fake, incoming), (error) => (
    error.code === 'transition.failed'
    && error.details.cause.code === 'transition.sound_readback'
    && error.details.cause.details.source === 'Lead'
    && error.details.cause.details.sound === 'Pad'
  ));
  assert.equal(fake.timeline.some(({ kind }) => kind === 'transportPlay'), false);
});

for (const [label, tamper] of [
  ['both chains unmuted', (readback) => ({ ...readback, muted: [false, false] })],
  ['the selector left off 0', (readback) => ({ ...readback, selector: 1 })],
]) {
  test(`a sound write that reads back with ${label} fails the transition`, async () => {
    const { fake, incoming } = await createSoundTransitionFixture({ sound: 'Pad' });
    const setRackChain = fake.setRackChain.bind(fake);
    fake.setRackChain = async (...args) => tamper(await setRackChain(...args));
    await assert.rejects(executeSoundTransition(fake, incoming), (error) => (
      error.code === 'transition.failed' && error.details.cause.code === 'transition.sound_readback'
    ));
    assert.equal(fake.timeline.some(({ kind }) => kind === 'transportPlay'), false);
  });
}

// S2d: a Song's key is the Set's scale (`Root Scale` as the control bar shows
// it), written at the transition after the sounds and before the count-in,
// read back; a Song with no key leaves the Set alone.
async function createKeyTransitionFixture({ key }) {
  const { fake, incoming } = await createSoundTransitionFixture({ sound: 'Keys' });
  incoming.compiled.song.sounds = [];
  if (key) incoming.compiled.song.key = key;
  return { fake, incoming };
}

test('a Song key is written to the Set and read back before the transport plays', async () => {
  const { fake, incoming } = await createKeyTransitionFixture({ key: { root: 'A', scale: 'Minor Pentatonic' } });
  assert.equal(await executeSoundTransition(fake, incoming), 'started');
  const kinds = fake.timeline.map(({ kind }) => kind);
  const write = kinds.indexOf('setScale');
  const play = kinds.indexOf('transportPlay');
  assert.ok(write >= 0, 'the Set scale must be written');
  assert.ok(play > write, 'the scale write must precede the transport start');
  assert.deepEqual(fake.timeline[write], { beat: 0, kind: 'setScale', rootNote: 9, scale: 'Minor Pentatonic', scaleMode: true });
  assert.deepEqual(await fake.getSetScale(), { root: 'A', rootNote: 9, scale: 'Minor Pentatonic', scaleMode: true });
});

// T7 (the proof audit): Push lays its pads out in key only while Scale mode
// is on, and S2d never wrote it. A key whose read-back leaves it off fails
// the transition before the transport plays.
test('a Set scale read-back with Scale mode off fails the transition before the transport plays', async () => {
  const { fake, incoming } = await createKeyTransitionFixture({ key: { root: 'A', scale: 'Minor Pentatonic' } });
  const setSetScale = fake.setSetScale.bind(fake);
  fake.setSetScale = async (...args) => ({ ...await setSetScale(...args), scaleMode: false });
  await assert.rejects(executeSoundTransition(fake, incoming), (error) => (
    error.code === 'transition.failed'
    && error.details.cause.code === 'transition.key_readback'
  ));
  assert.equal(fake.timeline.some(({ kind }) => kind === 'transportPlay'), false);
});

test('a Song with no key leaves the Set scale alone', async () => {
  const { fake, incoming } = await createKeyTransitionFixture({ key: undefined });
  await fake.setSetScale({ root: 'F#', scale: 'Dorian' });
  const before = fake.timeline.length;
  assert.equal(await executeSoundTransition(fake, incoming), 'started');
  assert.equal(fake.timeline.slice(before).some(({ kind }) => kind === 'setScale'), false);
  assert.deepEqual([(await fake.getSetScale()).root, (await fake.getSetScale()).scale], ['F#', 'Dorian']);
});

test('a Set scale read-back on another key fails the transition before the transport plays', async () => {
  const { fake, incoming } = await createKeyTransitionFixture({ key: { root: 'A', scale: 'Minor Pentatonic' } });
  const setSetScale = fake.setSetScale.bind(fake);
  fake.setSetScale = async (...args) => ({ ...await setSetScale(...args), root: 'C', rootNote: 0 });
  await assert.rejects(executeSoundTransition(fake, incoming), (error) => (
    error.code === 'transition.failed'
    && error.details.cause.code === 'transition.key_readback'
    && error.details.cause.details.key.scale === 'Minor Pentatonic'
  ));
  assert.equal(fake.timeline.some(({ kind }) => kind === 'transportPlay'), false);
});

// T5 (2026-09-10): a Song transition configures its tracks through the bulk
// `configureTracks` production takes; FakeLive implements it now, with the
// bridge's compact read-back, and the per-track fallback runs only when a
// test removes it.
test('a fixed transition configures its tracks in one bulk call on FakeLive, and falls back only when asked', async () => {
  const { fake, incoming } = await createFixedTransitionFixture({
    params: { 'Song Volume': 0.85 },
    targets: { 'Song Volume': 'ARR-Bus/Volume' },
  });
  const requests = [];
  const configureTracks = fake.configureTracks.bind(fake);
  fake.configureTracks = async (specs) => {
    requests.push(specs.map(({ name }) => name));
    const readbacks = await configureTracks(specs);
    assert.deepEqual(Object.keys(readbacks.find(({ name }) => name === 'ARR-Bus')).sort(), [
      'inputRouting', 'monitoringState', 'muted', 'name', 'thru', 'volume',
    ]);
    return readbacks;
  };
  assert.equal(await executeFixedTransition(fake, incoming), 'started');
  assert.deepEqual(requests, [['ARR-Bus']]);

  const fallback = await createFixedTransitionFixture({
    params: { 'Song Volume': 0.85 },
    targets: { 'Song Volume': 'ARR-Bus/Volume' },
  });
  fallback.fake.configureTracks = undefined;
  assert.equal(await executeFixedTransition(fallback.fake, fallback.incoming), 'started');
});

// K7 (maintainer, 2026-09-15: "Current selection"): a Source with no sound set
// writes nothing to its Rack. The T6 ruling (2026-09-10) played the first
// chain, which muted the layers of a layered Rack — Live cannot tell layers
// from alternatives, because it exposes no chain zones.
test('a Source with no sound leaves every chain of its Rack as it was', async () => {
  const { fake, incoming } = await createSoundTransitionFixture({ sound: null, chains: ['Keys', 'Pad', 'Lead'] });
  fake.rack('ARR-S1-MIDI').device.chainMutes = [false, true, false];
  assert.equal(await executeSoundTransition(fake, incoming), 'started');
  assert.deepEqual(fake.rack('ARR-S1-MIDI').device.chainMutes, [false, true, false]);
  assert.equal(fake.timeline.some(({ kind }) => kind === 'rackChain'), false);
});

test('a Source with no sound and no Rack, or an empty Rack, is left alone', async () => {
  const bare = await createSoundTransitionFixture({ sound: null, rack: false });
  assert.equal(await executeSoundTransition(bare.fake, bare.incoming), 'started');
  const empty = await createSoundTransitionFixture({ sound: null, chains: [] });
  assert.equal(await executeSoundTransition(empty.fake, empty.incoming), 'started');
  for (const { fake } of [bare, empty]) {
    assert.equal(fake.timeline.some(({ kind }) => kind === 'rackChain'), false);
  }
});

// K4 (Series K; the maintainer's worked examples, 2026-09-15): a Song Source's variation
// is recalled on its track's Rack after the sounds and before the key, the
// index read back, and — when the saved Set holds as many variations as Live
// — every mapped macro compared with the saved values. A Source with no
// variation leaves the kit as it is; naming one recalls it again every Song.
const KIT_VALUES = [[0, 0, 0, 0], [17, 20, 22, 25], [127, 127, 0, 127]];
const SAVED_KIT = {
  className: 'DrumGroupDevice',
  variations: KIT_VALUES.map((macroValues, index) => ({ name: ['909', '808', 'ER'][index], macroValues })),
  mappedMacros: [0, 1, 2, 3],
};

async function createVariationFixture({ variations, sound, key, saved = SAVED_KIT, drumValues = KIT_VALUES }) {
  // The first Rack on the track is the one both a sound and a variation act
  // on (decision 6): an Instrument Rack with chains when the Song names a
  // sound, a Drum Rack otherwise.
  const { fake, incoming } = await createSoundTransitionFixture({ sound: sound ?? 'Keys', rack: false });
  incoming.compiled.song.sounds = sound ? [{ source: 'Lead', sound }] : [];
  incoming.compiled.song.variations = variations;
  if (key) incoming.compiled.song.key = key;
  const rack = { macros: ['Kick', 'Rim', 'Snare', 'Clap'], variations: drumValues, mappedMacros: [0, 1, 2, 3] };
  if (sound) fake.defineInstrumentRack('ARR-S1-MIDI', { chains: ['Keys', 'Pad'], ...rack });
  else fake.defineDrumRack('ARR-S1-MIDI', rack);
  const reads = [];
  const savedVariations = async (tracks) => {
    reads.push(tracks);
    return new Map(tracks.map((track) => [track, saved]));
  };
  return { fake, incoming, savedVariations, reads };
}

async function executeVariationTransition(fake, incoming, savedVariations) {
  const transition = new TransitionCoordinator({ adapter: fake, hud: new HudEventLog(), savedVariations });
  return transition.execute({
    outgoing: null,
    incoming,
    beat: 0,
    startIncoming: async () => {
      await fake.play();
      return 'started';
    },
  });
}

test('example 1: a Song with no variation leaves the kit as the last Song left it', async () => {
  const { fake, incoming, savedVariations, reads } = await createVariationFixture({ variations: [{ source: 'Lead', variation: 1 }] });
  assert.equal(await executeVariationTransition(fake, incoming, savedVariations), 'started');
  incoming.compiled.song.variations = [];
  assert.equal(await executeVariationTransition(fake, incoming, savedVariations), 'started');
  assert.equal(fake.timeline.filter(({ kind }) => kind === 'rackVariation').length, 1);
  assert.deepEqual((await fake.rackVariations('ARR-S1-MIDI')).macros.map(({ value }) => value), [17, 20, 22, 25]);
  assert.equal(reads.length, 1, 'no saved-Set read for a Song that recalls nothing');
});

test('example 2: naming the same variation again recalls it again, resetting a tweak', async () => {
  const { fake, incoming, savedVariations } = await createVariationFixture({ variations: [{ source: 'Lead', variation: 1 }] });
  assert.equal(await executeVariationTransition(fake, incoming, savedVariations), 'started');
  fake.track('ARR-S1-MIDI').devices[0].macros[0].value = 99;
  assert.equal(await executeVariationTransition(fake, incoming, savedVariations), 'started');
  assert.equal(fake.timeline.filter(({ kind }) => kind === 'rackVariation').length, 2);
  assert.equal((await fake.rackVariations('ARR-S1-MIDI')).macros[0].value, 17);
});

test('example 3: a variation the Rack does not have fails the transition before the transport plays', async () => {
  const { fake, incoming, savedVariations } = await createVariationFixture({ variations: [{ source: 'Lead', variation: 9 }] });
  await assert.rejects(executeVariationTransition(fake, incoming, savedVariations), (error) => (
    error.code === 'transition.failed' && error.details.cause.code === 'rack.variation_missing'
  ));
  assert.equal(fake.timeline.some(({ kind }) => kind === 'transportPlay'), false);
});

test('example 4: the chain first, then the variation, then the key', async () => {
  const { fake, incoming, savedVariations } = await createVariationFixture({
    sound: 'Pad', variations: [{ source: 'Lead', variation: 0 }], key: { root: 'A', scale: 'Minor' },
  });
  assert.equal(await executeVariationTransition(fake, incoming, savedVariations), 'started');
  const kinds = fake.timeline.map(({ kind }) => kind).filter((kind) => ['rackChain', 'rackVariation', 'setScale', 'transportPlay'].includes(kind));
  assert.deepEqual(kinds, ['rackChain', 'rackVariation', 'setScale', 'transportPlay']);
});

test('example 5: a saved Set with a different count reads back the index alone', async () => {
  const stale = { ...SAVED_KIT, variations: SAVED_KIT.variations.slice(0, 2) };
  const { fake, incoming, savedVariations } = await createVariationFixture({
    variations: [{ source: 'Lead', variation: 2 }], saved: stale, drumValues: [[0, 0, 0, 0], [17, 20, 22, 25], [1, 2, 3, 4]],
  });
  assert.equal(await executeVariationTransition(fake, incoming, savedVariations), 'started');
  assert.deepEqual((await fake.rackVariations('ARR-S1-MIDI')).macros.map(({ value }) => value), [1, 2, 3, 4]);
});

test('a recall whose mapped macros miss the saved values fails the transition, and so does a wrong index', async () => {
  const drifted = await createVariationFixture({
    variations: [{ source: 'Lead', variation: 1 }], drumValues: [[0, 0, 0, 0], [17, 20, 99, 25], [127, 127, 0, 127]],
  });
  await assert.rejects(executeVariationTransition(drifted.fake, drifted.incoming, drifted.savedVariations), (error) => (
    error.code === 'transition.failed'
    && error.details.cause.code === 'transition.variation_readback'
    && JSON.stringify(error.details.cause.details.mismatched) === JSON.stringify([{ index: 2, expected: 22, actual: 99 }])
  ));
  const wrongIndex = await createVariationFixture({ variations: [{ source: 'Lead', variation: 1 }] });
  const recall = wrongIndex.fake.recallRackVariation.bind(wrongIndex.fake);
  wrongIndex.fake.recallRackVariation = async (...args) => ({ ...await recall(...args), selectedVariationIndex: 0 });
  await assert.rejects(executeVariationTransition(wrongIndex.fake, wrongIndex.incoming, wrongIndex.savedVariations), (error) => (
    error.details.cause.code === 'transition.variation_readback'
  ));
  assert.equal(wrongIndex.fake.timeline.some(({ kind }) => kind === 'transportPlay'), false);
});

test('with no saved-Set reader the recall reads back the index alone', async () => {
  const { fake, incoming } = await createVariationFixture({
    variations: [{ source: 'Lead', variation: 1 }], drumValues: [[0, 0, 0, 0], [5, 5, 5, 5], [127, 127, 0, 127]],
  });
  assert.equal(await executeVariationTransition(fake, incoming, undefined), 'started');
});
