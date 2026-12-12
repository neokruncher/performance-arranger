import assert from 'node:assert/strict';
import test from 'node:test';
import { AdapterError, assertLiveAdapter } from './adapter.js';
import {
  CONFORMANCE_SKIP_ALLOWLIST,
  runConformance,
  unlistedSkips,
  validateSkipAllowlist,
} from './conformance.js';
import { FakeLive } from './fake-live.js';
import { KIT_HOST_TRACK, KIT_HOST_VARIATIONS } from './kit-host-variations.js';
import {
  NUMERIC_READBACK_ABSOLUTE_TOLERANCE,
  TEMPO_READBACK_ABSOLUTE_TOLERANCE,
  numericReadbackMatches,
} from './numeric-readback.js';

// The canonical harness Set, as far as the conformance suite reads it. S2b: a
// non-ARR MIDI track `Rack Host` with an empty Instrument Rack whose chains
// are `Keys` and `Pad`. PF5: a folded group `Folded` holding the non-ARR
// audio track `Folded Member`. T2: Live's MIDI track lists its inputs, so the
// capture-route loop has something to exercise.
const LIVE_MIDI_INPUTS = ['No Input', 'All Ins'];
// K1: `Kit Host`, a copy of the Drum Machine Selector Kit, its saved variations
// every macro is mapped to.
async function addKitHost(fake) {
  await fake.createMidiTrack(KIT_HOST_TRACK);
  fake.defineDrumRack(KIT_HOST_TRACK, {
    variations: KIT_HOST_VARIATIONS.map(({ macroValues }) => macroValues),
    mappedMacros: Array.from({ length: 16 }, (_, index) => index),
    // The real kit's sixteen pads, each on its own note (a kit, not a
    // chooser: conformance asserts it lists no chains). Names are the Fake's.
    chains: Array.from({ length: 16 }, (_, index) => `Pad ${index + 1}`),
  });
  return fake;
}
async function asCanonicalSet(fake) {
  fake.midiInputRoutings ??= [...LIVE_MIDI_INPUTS];
  await fake.createMidiTrack('Rack Host');
  fake.defineInstrumentRack('Rack Host', { chains: ['Keys', 'Pad'] });
  await fake.createAudioTrack('Folded Member');
  fake.defineGroupTrack('Folded', ['Folded Member'], { folded: true });
  return addKitHost(fake);
}
const CANONICAL_REMAINS = { expectedRemainingTracks: ['Rack Host', 'Folded Member', 'Folded', KIT_HOST_TRACK] };

test('FakeLive passes the reusable LiveAdapter conformance suite at 118 BPM', async () => {
  const fake = await asCanonicalSet(new FakeLive({ tempo: 118, sigNum: 4, sigDen: 4 }));
  const result = await runConformance(fake, CANONICAL_REMAINS);
  // Series TV: the build's wall time is Live's number; the Fake's is noise.
  assert.equal(Number.isFinite(result.variantBuildWhilePlaying.ms), true);
  delete result.variantBuildWhilePlaying.ms;
  // Series CY3: the Set-wide stop's wall times are Live's numbers too.
  for (const key of ['triggerMs', 'playingMs']) {
    assert.equal(Number.isFinite(result.setWideStop[key]), true, key);
    delete result.setWideStop[key];
  }
  assert.deepEqual(result, {
    barBeats: 4,
    fixedRecordingBeats: 4,
    scheduledStop: true,
    witnessedStopBeat: 12,
    immediateStop: true,
    clipDeletion: true,
    inputGateReadback: true,
    metronomeReadback: true,
    tempoBoundaryReadback: [130, 118],
    captureRouteEvidence: [{
      inputRouting: 'All Ins', readback: 'All Ins', selectable: true, knownIncompatible: false,
    }],
    // T2: the suite put a disposable ARR- member inside `Folded`, saw its
    // select refused while folded, unfolded, selected it, and deleted it.
    foldedGroups: { groups: ['Folded'], unfolded: ['Folded'], memberSelect: 'exercised', memberSource: 'inserted' },
    rack: {
      hostChains: ['Keys', 'Pad'], padMuted: [true, false], keysMuted: [false, true], selector: 0, chainMissing: true,
      chainInserted: { chains: ['Grown'], devices: ['Operator'] },
      // 2026-09-25: the kit host is a Selector Kit, every pad on its own
      // note, so it reads as a kit with no chains to choose.
      kitChains: { className: 'DrumGroupDevice', kit: true, count: 0 },
    },
    // K2: the kit's 808 and ER recalled to their saved values, a missing index
    // refused, 909 restored.
    variations: {
      setFilePath: '', className: 'DrumGroupDevice', count: 9, recalled: ['808', 'ER'], macrosMatchSaved: true, missingRefused: true, restored: '909',
    },
    // S3c: Main's volume, a send on the suite's own return (made, set, a
    // missing return refused, deleted) and a Rack Host macro, each restored.
    automation: {
      mainVolume: { readback: 0.5, restored: true },
      send: { returnName: 'ARR-Return-Probe', readback: 0.5, missingRefused: true, deleted: true },
      macro: { name: 'Macro 1', count: 8, readback: 64, restored: true },
    },
    // S2d: the Set's scale, written and read back, an unknown name refused,
    // and the Set left as it was found.
    scale: {
      before: { root: 'C', scale: 'Major' },
      readback: { root: 'A', scale: 'Minor Pentatonic' },
      scaleMode: true,
      nameInvalid: true,
      restored: true,
    },
    // PFR: the Fake clears a queued launch cleanly; real Live 12.4.5 leaves a
    // clip behind (harness/live/adapter.test.mjs reads the same key).
    queuedLaunch: { clearedByStop: true, promptStartAfter: true, clearedLaunchLeftClip: false },
    // T5: Panic's bulk stop, every lane in one call, inside a beat.
    bulkStop: { tracks: 2, withinBeat: true },
    // Series CY3: one Set-wide stop clears a shown record trigger (the
    // transport then starts promptly, nothing recorded) and stops two
    // playing tracks in one call.
    setWideStop: {
      triggerCleared: true, promptStartAfter: true, triggerLeftClip: false, tracks: 2, beats: 0,
    },
    // T6: All Channels and Ch. 1–16, pinned against Live.
    midiChannels: 17,
    // Series TV: a take, four known notes, one +7 variant built by the
    // composite call (pitch 125 dropped), launched bar-quantized.
    transposedVariant: {
      baseNotes: 4, variantNotes: 3, dropped: 1, lengthBeats: 4, playing: true, occupiedRefused: true,
    },
    variantBuildWhilePlaying: { notes: 40, lengthBeats: 8, laneUndisturbed: true },
    // Series OD: the feed's two notes landed in the overdubbed clip; the disarmed lane kept its one.
    sessionRecordHold: {
      heldBy: ['ARR-CONFORMANCE-MIDI-STRAY'],
      laneUnderSwitch: { isRecording: false, isPlaying: true },
    },
    sessionRecordOverdub: {
      notesBefore: 1, notesAfter: 3, otherNotes: 1, settleMs: 0, playing: true,
    },
  });
  assert.equal(fake.timeline.some((event) => event.kind === 'trackStoppedNow'), true);
});

test('adapter conformance reads back and classifies every observed known MIDI capture route', async () => {
  class RouteAwareFake extends FakeLive {
    async inspectTrack(name) {
      const track = await super.inspectTrack(name);
      return track.type === 'midi'
        ? {
            ...track,
            availableInputRoutings: ['No Input', 'All Ins', 'FromPush', 'Push2 Input'],
          }
        : track;
    }
  }
  const result = await runConformance(await asCanonicalSet(new RouteAwareFake({ tempo: 118 })), CANONICAL_REMAINS);
  assert.deepEqual(result.captureRouteEvidence, [{
    inputRouting: 'All Ins', readback: 'All Ins', selectable: true,
    knownIncompatible: false,
  }, {
    inputRouting: 'FromPush', readback: 'FromPush', selectable: true,
    knownIncompatible: false,
  }, {
    inputRouting: 'Push2 Input', readback: 'Push2 Input', selectable: false,
    knownIncompatible: true,
  }]);
});

// S2R walk fix (2026-09-09): a sound is the one chain left unmuted, selector
// parked at 0. The Fake's ear (`audibleChains`) models what the rig heard:
// Live's default zones sit at 0, so the S2b selector write reached every
// chain at index 0 and nothing at any other index.
test('setRackChain unmutes the chosen chain, mutes the rest, parks the selector at 0, and the ear agrees', async () => {
  const fake = new FakeLive({ tempo: 118 });
  await fake.createMidiTrack('ARR-S1-MIDI');
  fake.defineInstrumentRack('ARR-S1-MIDI', { chains: ['Keys', 'Pad', 'Lead'] });
  const before = await fake.rackChains('ARR-S1-MIDI');
  assert.deepEqual(before.chains, ['Keys', 'Pad', 'Lead']);
  assert.deepEqual(before.chainStates, [
    { name: 'Keys', muted: false }, { name: 'Pad', muted: false }, { name: 'Lead', muted: false },
  ]);
  // Untouched, every chain sounds at once — the maintainer's "all instruments".
  assert.deepEqual(fake.audibleChains('ARR-S1-MIDI'), ['Keys', 'Pad', 'Lead']);
  const pad = await fake.setRackChain('ARR-S1-MIDI', 'Pad');
  assert.deepEqual(pad, {
    track: 'ARR-S1-MIDI', chain: 'Pad', chains: ['Keys', 'Pad', 'Lead'], muted: [true, false, true], selector: 0,
  });
  assert.deepEqual(fake.audibleChains('ARR-S1-MIDI'), ['Pad']);
  const lead = await fake.setRackChain('ARR-S1-MIDI', 'Lead');
  assert.deepEqual(lead.muted, [true, true, false]);
  assert.deepEqual(fake.audibleChains('ARR-S1-MIDI'), ['Lead']);
  assert.deepEqual((await fake.rackChains('ARR-S1-MIDI')).chainStates.map(({ muted }) => muted), [true, true, false]);
  assert.equal((await fake.rackChains('ARR-S1-MIDI')).selector.value, 0);
  // null leaves the Rack alone: every chain unmuted again.
  const cleared = await fake.setRackChain('ARR-S1-MIDI', null);
  assert.deepEqual([cleared.chain, cleared.muted], [null, [false, false, false]]);
  assert.deepEqual(fake.audibleChains('ARR-S1-MIDI'), ['Keys', 'Pad', 'Lead']);
  await assert.rejects(fake.setRackChain('ARR-S1-MIDI', 'Bass'), (error) => (
    error instanceof AdapterError && error.code === 'rack.chain_missing'
    && error.details.chain === 'Bass'
  ));
  await assert.rejects(fake.setRackChain('ARR-S1-MIDI', 1), (error) => error.code === 'rack.chain');
  await fake.createMidiTrack('ARR-S2-MIDI');
  await assert.rejects(fake.rackChains('ARR-S2-MIDI'), (error) => error.code === 'rack.missing');
  await assert.rejects(fake.setRackChain('ARR-S2-MIDI', 'Pad'), (error) => error.code === 'rack.missing');
  // The write is a Source setter; a non-ARR track holding a Rack is read only,
  // except the canonical Set's fixture host the conformance suite selects on.
  await fake.createMidiTrack('Rack Host');
  fake.defineInstrumentRack('Rack Host', { chains: ['Keys', 'Pad'] });
  assert.deepEqual((await fake.setRackChain('Rack Host', 'Keys')).muted, [false, true]);
  await fake.createMidiTrack('Other Host');
  fake.defineInstrumentRack('Other Host', { chains: ['Keys'] });
  await assert.rejects(fake.setRackChain('Other Host', 'Keys'), (error) => error.code === 'track.name');
});

test('the Fake ear reproduces the S2b defect: a selector moved off 0 silences a default-zoned Rack', async () => {
  const fake = new FakeLive({ tempo: 118 });
  await fake.createMidiTrack('ARR-S1-MIDI');
  fake.defineInstrumentRack('ARR-S1-MIDI', { chains: ['Classic Bass', 'Cat Gut Bass'] });
  const { device } = fake.rack('ARR-S1-MIDI');
  device.selector.value = 1;
  assert.deepEqual(fake.audibleChains('ARR-S1-MIDI'), [], 'index 1 reaches no chain whose zone sits at 0');
  device.selector.value = 0;
  assert.deepEqual(fake.audibleChains('ARR-S1-MIDI'), ['Classic Bass', 'Cat Gut Bass']);
  // Hand-zoned 1:1 Racks are the only ones the selector could ever choose on.
  fake.defineInstrumentRack('ARR-S1-MIDI', { name: 'Zoned', chains: ['A', 'B'], zones: [[0, 0], [1, 1]] });
});

test('ensureStockDevice inserts an empty Instrument Rack once and reads it back', async () => {
  const fake = new FakeLive({ tempo: 118 });
  await fake.createMidiTrack('ARR-S1-MIDI');
  const inserted = await fake.ensureStockDevice('ARR-S1-MIDI', 'Instrument Rack');
  assert.equal(inserted.className, 'InstrumentGroupDevice');
  assert.equal(inserted.inserted, true);
  const again = await fake.ensureStockDevice('ARR-S1-MIDI', 'Instrument Rack');
  assert.equal(again.inserted, false);
  assert.equal((await fake.inspectTrack('ARR-S1-MIDI')).devices.length, 1);
  assert.deepEqual((await fake.rackChains('ARR-S1-MIDI')).chains, []);
});

for (const meter of [
  { sigNum: 7, sigDen: 8, barBeats: 3.5 },
  { sigNum: 5, sigDen: 4, barBeats: 5 },
]) {
  test(`fixed ${meter.sigNum}/${meter.sigDen} recording completes after exact bar beats`, async () => {
    const conformance = await runConformance(await asCanonicalSet(new FakeLive({
      tempo: 118,
      sigNum: meter.sigNum,
      sigDen: meter.sigDen,
    })), CANONICAL_REMAINS);
    assert.equal(conformance.barBeats, meter.barBeats);
    assert.equal(conformance.fixedRecordingBeats, meter.barBeats);

    const fake = new FakeLive({ tempo: 118, sigNum: meter.sigNum, sigDen: meter.sigDen });
    await fake.createAudioTrack('Voice');
    await fake.arm('Voice', true);
    await fake.play();
    const queued = await fake.fireSlot('Voice', 0, {
      recordLengthBeats: meter.barBeats,
      quantization: 'bar',
    });
    assert.equal(queued.isTriggered, true);
    await fake.advanceBeats(meter.barBeats);
    assert.equal((await fake.getSlot('Voice', 0)).isRecording, true);
    await fake.advanceBeats(meter.barBeats - 0.25);
    assert.equal((await fake.getSlot('Voice', 0)).isRecording, true);
    await fake.advanceBeats(0.25);
    assert.deepEqual(
      {
        isRecording: (await fake.getSlot('Voice', 0)).isRecording,
        isPlaying: (await fake.getSlot('Voice', 0)).isPlaying,
        lengthBeats: (await fake.getSlot('Voice', 0)).lengthBeats,
      },
      { isRecording: false, isPlaying: true, lengthBeats: meter.barBeats },
    );
  });
}

test('an off-grid meter setter keeps the Live-proven absolute song grid', async () => {
  const fake = new FakeLive({ tempo: 60, sigNum: 4, sigDen: 4 });
  fake.transport.beats = 10.25;

  assert.deepEqual(await fake.setTimeSignature(7, 8), { sigNum: 7, sigDen: 8 });
  assert.deepEqual(await fake.getTransport(), {
    isPlaying: false,
    tempo: 60,
    sigNum: 7,
    sigDen: 8,
    beats: 10.25,
    bar: 3,
    beatInBar: 3.25,
  });
  assert.equal(fake.quantizedBeat('bar'), 10.5);
});

test('bar-quantized stop waits while immediate stop cancels pending track commands', async () => {
  const fake = new FakeLive({ tempo: 118 });
  await fake.createAudioTrack('Voice');
  await fake.arm('Voice', true);
  await fake.play();
  await fake.fireSlot('Voice', 0, { recordLengthBeats: 1, quantization: 'beat' });
  await fake.advanceBeats(2);
  assert.equal((await fake.getSlot('Voice', 0)).isPlaying, true);

  await fake.queueStopTrack('Voice', 1, { quantization: 'bar' });
  await fake.advanceBeats(1.5);
  assert.equal((await fake.getSlot('Voice', 0)).isPlaying, true);
  await fake.advanceBeats(0.5);
  assert.equal((await fake.getSlot('Voice', 0)).isPlaying, false);

  await fake.fireSlot('Voice', 0, { quantization: 'bar' });
  assert.equal((await fake.getSlot('Voice', 0)).isTriggered, true);
  const stopped = await fake.stopTrackNow('Voice');
  assert.equal(stopped.stopped, true);
  await fake.advanceBeats(4);
  assert.equal((await fake.getSlot('Voice', 0)).isPlaying, false);
});

// Series CY3 (maintainer, 2026-09-19): every track in the Set is the Arranger's, so
// Panic and Stop send ONE Set-wide unquantized stop and read back only the
// slots the plan owns. The Fake stops every track and records the call once.
test('stopAllClipsNow stops two playing tracks and a shown trigger on a third in one call', async () => {
  const fake = new FakeLive({ tempo: 120 });
  for (const name of ['One', 'Two', 'Three']) await fake.createAudioTrack(name);
  for (const name of ['One', 'Two']) {
    const slot = fake.slot(name, 0);
    slot.hasClip = true;
    slot.hasStopButton = false;
  }
  await fake.play();
  await fake.fireSlot('One', 0, { quantization: 'bar' });
  await fake.fireSlot('Two', 0, { quantization: 'bar' });
  await fake.advanceBeats(4);
  assert.equal((await fake.getSlot('One', 0)).isPlaying, true);
  assert.equal((await fake.getSlot('Two', 0)).isPlaying, true);
  await fake.arm('Three', true);
  await fake.fireSlot('Three', 1, { recordLengthBeats: 4, quantization: 'bar' });
  assert.equal((await fake.getSlot('Three', 1)).isTriggered, true);

  const stops = await fake.stopAllClipsNow([
    { track: 'One', slots: [0, 3] },
    { track: 'Two', slots: [0, 3] },
    { track: 'Three', slots: [1, 3] },
  ]);
  assert.deepEqual(stops.map(({ track, stopped }) => [track, stopped]), [
    ['One', true], ['Two', true], ['Three', true],
  ]);
  assert.equal(fake.stopAllClipsCalls.length, 1, 'one Set-wide stop, not one per track');
  assert.equal(fake.timeline.some(({ kind }) => kind === 'trackStoppedNow'), false);
  await fake.advanceBeats(8);
  for (const [name, slot] of [['One', 0], ['Two', 0], ['Three', 1]]) {
    const state = await fake.getSlot(name, slot);
    assert.deepEqual([state.isPlaying, state.isTriggered, state.isRecording], [false, false, false], name);
  }
  assert.equal((await fake.getSlot('Three', 1)).hasClip, false, 'the cleared trigger never recorded');
  await assert.rejects(
    fake.stopAllClipsNow([{ track: 'One', slots: 'all' }]),
    (error) => error instanceof AdapterError && error.code === 'track.requests',
  );
});

test('same-track queued launches replace each other and bulk duplicate tracks fail explicitly', async () => {
  const fake = new FakeLive({ tempo: 240 });
  await fake.createAudioTrack('Voice');
  for (const slotIndex of [0, 1]) {
    const slot = fake.slot('Voice', slotIndex);
    slot.hasClip = true;
    slot.hasStopButton = false;
  }
  await fake.play();
  await fake.fireSlot('Voice', 0, { quantization: 'bar' });
  await fake.advanceBeats(0.5);
  await fake.fireSlot('Voice', 1, { quantization: 'bar' });

  assert.equal((await fake.getSlot('Voice', 0)).isTriggered, false);
  assert.equal((await fake.getSlot('Voice', 1)).isTriggered, true);
  assert.equal(fake.timeline.some(({ kind, slots }) => (
    kind === 'queuedTrackActionReplaced' && slots.includes(0)
  )), true);
  await fake.advanceBeats(3.5);
  assert.equal((await fake.getSlot('Voice', 0)).isPlaying, false);
  assert.equal((await fake.getSlot('Voice', 1)).isPlaying, true);

  await assert.rejects(fake.fireSlots([
    { track: 'Voice', slot: 0, options: { quantization: 'bar' } },
    { track: 'Voice', slot: 1, options: { quantization: 'bar' } },
  ]), (error) => error instanceof AdapterError && error.code === 'track.duplicate');
});

test('launch guard allows an inactive predecessor only with a declared intervening stop', async () => {
  const fake = new FakeLive({ tempo: 118 });
  await fake.createAudioTrack('Voice');
  const slot = fake.slot('Voice', 0);
  slot.hasClip = true;
  slot.hasStopButton = false;
  await fake.advanceBeats(1);
  const previousLaunch = { actionId: 'play', kind: 'playLoop', slot: 0, targetBeat: 0 };

  assert.throws(
    () => fake.assertLaunchGuard('Voice', { targetBeat: 8, previousLaunch }),
    (error) => (
      error instanceof AdapterError && error.code === 'slot.previous_launch_unconfirmed'
    ),
  );
  const guarded = fake.assertLaunchGuard('Voice', {
    targetBeat: 8,
    previousLaunch: {
      ...previousLaunch,
      interveningStop: { actionId: 'play:finite-stop', kind: 'stopLoop', targetBeat: 4 },
    },
  });
  assert.equal(guarded.previousPlaying, false);
  assert.equal(guarded.previousStillQueued, false);
  assert.equal(guarded.interveningStopActionId, 'play:finite-stop');
});

test('scheduled stop returns an independent successful no-op when the track is already stopped', async () => {
  const fake = new FakeLive({ tempo: 118 });
  await fake.createAudioTrack('Voice');
  const stopped = await fake.queueStopTrack('Voice', 1, { quantization: 'bar' });
  assert.equal(stopped.hasStopButton, true);
  assert.equal(stopped.launchAccepted, false);
  assert.equal(stopped.alreadyStopped, true);
  assert.equal(stopped.stopped, true);
  assert.equal(fake.timeline.some(({ kind }) => kind === 'stopQueued'), false);
});

test('idempotent loop Play returns an independent no-op when its exact slot is already playing', async () => {
  const fake = new FakeLive({ tempo: 118 });
  await fake.createAudioTrack('Voice');
  const slot = fake.slot('Voice', 0);
  slot.hasClip = true;
  slot.hasStopButton = false;
  slot.isPlaying = true;

  const readback = await fake.fireSlot('Voice', 0, {
    quantization: 'bar',
    idempotentIfPlaying: true,
  });

  assert.equal(readback.isPlaying, true);
  assert.equal(readback.launchAccepted, false);
  assert.equal(readback.alreadyPlaying, true);
  assert.equal(readback.acceptedVia, 'already-playing');
  assert.equal(fake.timeline.some(({ kind }) => kind === 'slotQueued'), false);
});

test('transport and bar observers receive independent read-backs and unsubscribe', async () => {
  const fake = new FakeLive({ tempo: 118, sigNum: 7, sigDen: 8 });
  const ticks = [];
  const bars = [];
  const stopTicks = await fake.onTransportTick((transport) => ticks.push(transport));
  const stopBars = await fake.onBar((transport) => bars.push(transport));
  await fake.play();
  await fake.advanceBeats(7);
  assert.deepEqual(bars.map((transport) => transport.beats), [3.5, 7]);
  assert.equal(ticks.length, 2);
  bars[0].beats = 999;
  assert.equal((await fake.getTransport()).beats, 7);
  assert.equal(stopTicks(), true);
  assert.equal(stopBars(), true);
  await fake.advanceBeats(3.5);
  assert.equal(ticks.length, 2);
  assert.equal(bars.length, 2);
});

test('setter read-backs are detached and adapter failures are structured', async () => {
  const fake = new FakeLive();
  const created = await fake.createMidiTrack('Keys');
  created.name = 'mutated';
  assert.equal((await fake.findTracks())[0].name, 'Keys');
  const empty = await fake.getSlot('Keys', 0);
  empty.hasClip = true;
  assert.equal((await fake.getSlot('Keys', 0)).hasClip, false);
  await assert.rejects(
    fake.fireSlot('Keys', 0, { quantization: 'bar' }),
    (error) => error instanceof AdapterError && error.code === 'slot.empty',
  );
  assert.throws(
    () => assertLiveAdapter({}),
    (error) => error instanceof AdapterError && error.code === 'adapter.method_missing',
  );
  assert.equal('createGroupTrack' in fake, false);
});

test('FakeLive can model finite float32 numeric read-backs', async () => {
  const fake = new FakeLive({ tempo: 118.1, numericReadback: 'float32' });
  fake.defineParam('Filter Macro', { value: 0, min: 0, max: 1 });
  assert.equal(await fake.setParam('Filter Macro', 0.85), Math.fround(0.85));
  assert.equal(await fake.getParam('Filter Macro'), Math.fround(0.85));
  assert.equal((await fake.getParamInfo('Filter Macro')).value, Math.fround(0.85));
  assert.equal((await fake.getTransport()).tempo, Math.fround(118.1));
  assert.throws(
    () => new FakeLive({ numericReadback: 'rounded-ish' }),
    (error) => error instanceof AdapterError && error.code === 'adapter.numeric_readback',
  );
});

test('numeric read-back matching is finite and uses one absolute tolerance', () => {
  assert.equal(NUMERIC_READBACK_ABSOLUTE_TOLERANCE, 1e-7);
  assert.equal(numericReadbackMatches(Math.fround(0.85), 0.85), true);
  assert.equal(numericReadbackMatches(
    Math.fround(118.1),
    118.1,
    TEMPO_READBACK_ABSOLUTE_TOLERANCE,
  ), true);
  assert.equal(numericReadbackMatches(0.850_001, 0.85), false);
  assert.equal(numericReadbackMatches(118.101, 118.1, TEMPO_READBACK_ABSOLUTE_TOLERANCE), false);
  assert.equal(numericReadbackMatches(Number.NaN, 0.85), false);
  assert.equal(numericReadbackMatches(0.85, Number.POSITIVE_INFINITY), false);
  assert.equal(numericReadbackMatches(0.85, 0.85, Number.NaN), false);
});

test('Fake parameters expose range/display metadata and devices and assets read back independently', async () => {
  const fake = new FakeLive();
  assert.deepEqual(fake.defineParam('Filter Macro', {
    value: 0.25,
    min: 0,
    max: 1,
    display: (value) => `${Math.round(value * 100)}%`,
  }), {
    target: 'Filter Macro',
    value: 0.25,
    min: 0,
    max: 1,
    display: '25%',
  });
  assert.equal(await fake.setParam('Filter Macro', 2), 1);
  await assert.rejects(fake.setParam('Filter Macro', Number.NaN), (error) => (
    error instanceof AdapterError && error.code === 'param.value'
  ));
  const info = await fake.getParamInfo('Filter Macro');
  assert.equal(info.display, '100%');
  info.value = 0;
  assert.equal(await fake.getParam('Filter Macro'), 1);

  assert.equal(await fake.setDeviceOn('Delay', true), true);
  assert.equal(await fake.getDeviceOn('Delay'), true);
  const asset = await fake.createAssetSlot('Hit', {
    kind: 'oneShot',
    quantization: 'beat',
    filePath: '/fixtures/hit.wav',
  });
  asset.state.filePath = 'mutated';
  assert.equal((await fake.getAssetSlot('Hit')).state.filePath, '/fixtures/hit.wav');
});

test('FakeLive witnessSlotStop stamps the beat a queued stop was performed at', async () => {
  const fake = new FakeLive({ tempo: 120, sigNum: 4, sigDen: 4 });
  await fake.createAudioTrack('ARR-Witness');
  await fake.arm('ARR-Witness', true);
  await fake.play();
  await fake.fireSlot('ARR-Witness', 0, { recordLengthBeats: 4, quantization: 'bar' });
  await fake.advanceBeats(8);
  assert.equal((await fake.getSlot('ARR-Witness', 0)).isPlaying, true);

  // Requested 1.5 beats into a bar: the stop lands on the next bar line, and
  // the witness resolves with that beat, not with whenever it was awaited.
  await fake.advanceBeats(1.5);
  const queued = await fake.queueStopTrack('ARR-Witness', 1, { quantization: 'bar' });
  assert.equal(queued.requestedAtBeat, 9.5);
  const witness = fake.witnessSlotStop('ARR-Witness', 0);
  await fake.advanceBeats(4);
  const witnessed = await witness;
  assert.equal(witnessed.alreadyStopped, false);
  assert.equal(witnessed.stoppedAtBeat, 12);
  assert.equal(witnessed.isPlaying, false);
  assert.equal(witnessed.armedAtBeat, 9.5);

  // A slot that is not playing reports alreadyStopped instead of waiting.
  const idle = await fake.witnessSlotStop('ARR-Witness', 0);
  assert.equal(idle.alreadyStopped, true);
  assert.equal(idle.stoppedAtBeat, undefined);

  // A witness whose slot never stops times out with the bridge's error code.
  await fake.fireSlot('ARR-Witness', 0, { quantization: 'bar' });
  await fake.advanceBeats(4);
  // The witness's own timer is unref'd, so nothing else keeps the event loop
  // alive while this waits; without a held timer Node 22 ends the test file.
  const hold = setTimeout(() => {}, 2_000);
  try {
    await assert.rejects(
      fake.witnessSlotStop('ARR-Witness', 0, { timeoutMs: 20 }),
      (error) => error instanceof AdapterError && error.code === 'slot.stop_witness_timeout',
    );
  } finally {
    clearTimeout(hold);
  }
  await assert.rejects(fake.witnessSlotStop('ARR-Missing', 0), AdapterError);
});

// The Fake counts edits to the Set (tools/show-performance.test.mjs: a reuse
// prepare edits nothing). T2 dropped the undo-step model it used to feed.
test('FakeLive counts one edit per public mutation, and none for launches or reads', async () => {
  const fake = new FakeLive({ tempo: 120 });
  assert.equal(fake.editCount(), 0);
  await fake.createAudioTrack('ARR-A');
  await fake.setTempo(121);
  await fake.configureTrack('ARR-A', { muted: true });
  assert.equal(fake.editCount(), 3);
  await fake.ensureSceneCount(2);
  const before = fake.editCount();
  await fake.getTransport();
  await fake.findTracks();
  await fake.getSlot('ARR-A', 0);
  assert.equal(fake.editCount(), before);
  assert.equal(typeof fake.beginUndoStep, 'undefined', 'no undo steps: Live 12.4.5 has none');
});

// PF5: Live refuses to select a track inside a folded group
// (track.select_readback, 2026-09-08 at the rig); preflight unfolds groups.
test('FakeLive models folded groups: members cannot be selected until the group is unfolded', async () => {
  const fake = new FakeLive({ tempo: 120 });
  await fake.createAudioTrack('ARR-S1-Audio');
  await fake.createAudioTrack('ARR-Tone');
  fake.defineGroupTrack('Folded', ['ARR-S1-Audio'], { folded: true });
  assert.deepEqual(await fake.findGroupTracks(), [
    { name: 'Folded', index: 2, foldState: 1, members: ['ARR-S1-Audio'] },
  ]);
  await assert.rejects(fake.selectTrack('ARR-S1-Audio'), (error) => (
    error.code === 'track.select_readback' && error.details.group === 'Folded'
  ));
  assert.equal(await fake.selectTrack('ARR-Tone'), 'ARR-Tone');
  assert.deepEqual(await fake.unfoldGroupTracks(), { unfolded: ['Folded'], groups: ['Folded'] });
  assert.equal((await fake.findGroupTracks())[0].foldState, 0);
  assert.equal(await fake.selectTrack('ARR-S1-Audio'), 'ARR-S1-Audio');
  assert.deepEqual(await fake.unfoldGroupTracks(), { unfolded: [], groups: ['Folded'] });
  // A group is a track Live lists; the Fake lists it too, as 'other'.
  assert.ok((await fake.findTracks()).some(({ name, type }) => name === 'Folded' && type === 'other'));
});

test('FakeLive without groups reports none and unfolds nothing', async () => {
  const fake = new FakeLive({ tempo: 120 });
  assert.deepEqual(await fake.findGroupTracks(), []);
  assert.deepEqual(await fake.unfoldGroupTracks(), { unfolded: [], groups: [] });
});

// PF5: with a folded group holding an ARR- member, the conformance suite
// exercises the select-inside-folded rule and the unfold read-back.
test('adapter conformance exercises the folded-group rule when the Set has one', async () => {
  class FoldedFake extends FakeLive {
    async createMidiTrack(name) {
      const created = await super.createMidiTrack(name);
      if (name === 'ARR-CONFORMANCE-MIDI' && !this.tracks.has('Folded')) {
        this.defineGroupTrack('Folded', [name], { folded: true });
      }
      return created;
    }
  }
  const fake = new FoldedFake({ tempo: 118, midiInputRoutings: LIVE_MIDI_INPUTS });
  await fake.createMidiTrack('Rack Host');
  fake.defineInstrumentRack('Rack Host', { chains: ['Keys', 'Pad'] });
  await addKitHost(fake);
  const result = await runConformance(fake, { expectedRemainingTracks: ['Rack Host', 'Folded', KIT_HOST_TRACK] });
  assert.deepEqual(result.foldedGroups, {
    groups: ['Folded'],
    unfolded: ['Folded'],
    memberSelect: 'exercised',
    memberSource: 'existing',
  });
});

// T2: the canonical Set's folded group has no ARR- member, and the Set may not
// carry one (the harness gates require it to open with no ARR- track), so the
// suite makes one: a track created at the first member's index joins the
// group. The select is refused while folded and accepted after the unfold.
test('adapter conformance puts a disposable ARR- member inside the folded group and proves refusal then recovery', async () => {
  const fake = await asCanonicalSet(new FakeLive({ tempo: 118 }));
  const result = await runConformance(fake, CANONICAL_REMAINS);
  assert.deepEqual(result.foldedGroups.memberSource, 'inserted');
  const kinds = fake.timeline
    .filter(({ kind, track }) => ['groupsUnfolded', 'trackSelected'].includes(kind) || track === 'ARR-Folded-Probe')
    .map(({ kind }) => kind);
  assert.deepEqual(kinds, ['trackCreated', 'groupsUnfolded', 'trackSelected', 'trackDeleted']);
  assert.equal(fake.tracks.has('ARR-Folded-Probe'), false, 'the disposable member is gone');
});

test('a track created at an index lands there and joins the group of the track it displaced', async () => {
  const fake = new FakeLive({ tempo: 120 });
  await fake.createAudioTrack('Outside');
  await fake.createAudioTrack('Member');
  fake.defineGroupTrack('Group', ['Member'], { folded: true });
  await fake.insertAudioTrack('ARR-In', 1);
  await fake.insertAudioTrack('ARR-Front', 0);
  assert.deepEqual((await fake.findTracks()).map(({ name }) => name), ['ARR-Front', 'Outside', 'ARR-In', 'Member', 'Group']);
  assert.deepEqual((await fake.findGroupTracks())[0].members, ['ARR-In', 'Member']);
  await assert.rejects(fake.insertAudioTrack('ARR-Far', 9), (error) => error.code === 'track.index');
});

// T2: a skip is not evidence.
test('adapter conformance fails on a skipped check unless an unexpired allowlist entry names it', async () => {
  const withoutGroup = async () => {
    const fake = new FakeLive({ tempo: 118, midiInputRoutings: LIVE_MIDI_INPUTS });
    await fake.createMidiTrack('Rack Host');
    fake.defineInstrumentRack('Rack Host', { chains: ['Keys', 'Pad'] });
    return addKitHost(fake);
  };
  await assert.rejects(
    runConformance(await withoutGroup(), { expectedRemainingTracks: ['Rack Host', KIT_HOST_TRACK] }),
    /skipped a check: .*foldedGroups\.memberSelect/u,
  );
  const listed = await runConformance(await withoutGroup(), {
    expectedRemainingTracks: ['Rack Host', KIT_HOST_TRACK],
    skipAllowlist: [{ key: 'foldedGroups.memberSelect', reason: 'a Set with no group', expires: '2999-01-01' }],
  });
  assert.equal(listed.foldedGroups.memberSelect, 'skipped: no folded group track');
  await assert.rejects(
    runConformance(await withoutGroup(), {
      expectedRemainingTracks: ['Rack Host', KIT_HOST_TRACK],
      skipAllowlist: [{ key: 'foldedGroups.memberSelect', reason: 'expired', expires: '2020-01-01' }],
    }),
    /skipped a check/u,
  );
  assert.deepEqual(unlistedSkips({ a: { b: 'unavailable' }, c: ['skipped: x', 'ran'] }), [
    { key: 'a.b', value: 'unavailable' }, { key: 'c[0]', value: 'skipped: x' },
  ]);
  assert.deepEqual(CONFORMANCE_SKIP_ALLOWLIST, [], 'the shipped allowlist is empty');
  assert.equal(validateSkipAllowlist(CONFORMANCE_SKIP_ALLOWLIST), CONFORMANCE_SKIP_ALLOWLIST);
});

test('adapter conformance fails when the capture-route loop has nothing to exercise', async () => {
  const fake = await asCanonicalSet(new FakeLive({ tempo: 118, midiInputRoutings: ['No Input'] }));
  await assert.rejects(runConformance(fake, CANONICAL_REMAINS), /capture-route loop found no route/u);
});

// S2d: a key is `Root Scale` as Live's control bar shows it. The Fake models
// the Set's root_note (0–11, 0 = C) and scale_name; the root and the scale
// are Live's names (core/model/key.js) and anything else is refused before
// a write, the way the adapter base refuses it for real Live.
test('setSetScale writes root and scale, reads them back, and refuses names Live lacks', async () => {
  const fake = new FakeLive({ tempo: 118 });
  assert.deepEqual(await fake.getSetScale(), { root: 'C', rootNote: 0, scale: 'Major', scaleMode: false });
  const written = await fake.setSetScale({ root: 'A', scale: 'Minor Pentatonic' });
  // T7: a key write turns Scale mode on.
  assert.deepEqual(written, { root: 'A', rootNote: 9, scale: 'Minor Pentatonic', scaleMode: true });
  assert.deepEqual(await fake.getSetScale(), written);
  assert.deepEqual(fake.timeline.at(-1), { beat: 0, kind: 'setScale', rootNote: 9, scale: 'Minor Pentatonic', scaleMode: true });
  await assert.rejects(fake.setSetScale({ root: 'A', scale: 'Blues' }), (error) => (
    error instanceof AdapterError && error.code === 'scale.name_invalid' && error.details.scale === 'Blues'
  ));
  await assert.rejects(fake.setSetScale({ root: 'Db', scale: 'Major' }), (error) => (
    error instanceof AdapterError && error.code === 'scale.root_invalid' && error.details.root === 'Db'
  ));
  await assert.rejects(fake.setSetScale('A Minor'), (error) => error.code === 'scale.key');
  // A refused write leaves the Set as it was.
  assert.deepEqual(await fake.getSetScale(), written);
});

// T5 (2026-09-10): the Fake's track-level ear, pinned to what Live 12.4.5
// printed at the rack-chain probe: a MIDI clip on a track monitoring In does
// not sound; with monitoring Off it does; a muted track never does; monitoring
// In sounds only a real input, through an instrument.
test('audibleTracks follows Live: In sounds input not clips, Off sounds clips, mute silences, MIDI needs an instrument', async () => {
  const fake = new FakeLive({ tempo: 120 });
  await fake.createMidiTrack('ARR-Clip');
  await fake.configureTrack('ARR-Clip', { muted: false });
  fake.slot('ARR-Clip', 0).isPlaying = true;
  assert.deepEqual(fake.audibleTracks(), [], 'a MIDI track with no instrument is silent');
  await fake.ensureStockDevice('ARR-Clip', 'Operator');
  await fake.setMonitor('ARR-Clip', 'off');
  assert.deepEqual(fake.audibleTracks(), ['ARR-Clip'], 'Off: the playing clip sounds');
  await fake.setMonitor('ARR-Clip', 'in');
  assert.deepEqual(fake.audibleTracks(), [], 'In with No Input: the clip is silenced and there is no input');
  await fake.setInputGate('ARR-Clip', { enabled: true, captureInputRouting: 'All Ins' });
  assert.deepEqual(fake.audibleTracks(), ['ARR-Clip'], 'In on a real input: the input sounds');
  await fake.configureTrack('ARR-Clip', { muted: true });
  assert.deepEqual(fake.audibleTracks(), [], 'muted: nothing');
});

// S3c: the Fake mirrors the bridge's three automation target shapes, its
// automationTargets read and the return-track probe ops (tools/bridge-targets.test.mjs).
test('S3c: the Fake resolves Main, sends by return name and Rack macros by name', async () => {
  const fake = new FakeLive({ tempo: 118 });
  await fake.createAudioTrack('ARR-Tone');
  await fake.createMidiTrack('Rack Host');
  fake.defineInstrumentRack('Rack Host', { chains: ['Keys'], macros: ['Brightness', 'Macro 2'] });
  fake.defineReturnTrack('A-Reverb');
  fake.defineReturnTrack('B-Delay');

  assert.equal(await fake.getParam('Main/volume'), 0.85);
  assert.equal(await fake.setParam('Main/volume', 0.5), 0.5);
  assert.equal(await fake.setParam('ARR-Tone/send/B-Delay', 0.3), 0.3);
  assert.equal(await fake.getParam('ARR-Tone/send/A-Reverb'), 0);
  await assert.rejects(fake.setParam('ARR-Tone/send/Verb', 0.3), (error) => (
    error.code === 'param.missing' && /no return named Verb/u.test(error.message)
  ));
  assert.equal(await fake.setParam('Rack Host/macro/Brightness', 0.7), 0.7);
  await assert.rejects(fake.getParam('Rack Host/macro/Cutoff'), (error) => (
    error.code === 'param.missing' && /no macro named Cutoff/u.test(error.message)
  ));

  assert.deepEqual(await fake.automationTargets('ARR-Tone'), {
    track: 'ARR-Tone',
    volume: { target: 'ARR-Tone/volume', value: 0.85 },
    pan: { target: 'ARR-Tone/pan', value: 0 },
    sends: [
      { name: 'A-Reverb', target: 'ARR-Tone/send/A-Reverb', value: 0 },
      { name: 'B-Delay', target: 'ARR-Tone/send/B-Delay', value: 0.3 },
    ],
    macros: [],
  });
  assert.deepEqual((await fake.automationTargets('Rack Host')).macros, [
    { name: 'Brightness', target: 'Rack Host/macro/Brightness', value: 0.7 },
    { name: 'Macro 2', target: 'Rack Host/macro/Macro 2', value: 0 },
  ]);
  assert.deepEqual(await fake.automationTargets('Main'), {
    track: 'Main', volume: { target: 'Main/volume', value: 0.5 },
  });
});

test('S3c: the Fake makes and removes its probe return by name, ARR- names only', async () => {
  const fake = new FakeLive({ tempo: 118 });
  await fake.createAudioTrack('ARR-Tone');
  fake.defineReturnTrack('A-Reverb');
  assert.deepEqual(await fake.createReturnTrack('ARR-Return-Probe'), { name: 'ARR-Return-Probe', index: 1 });
  assert.deepEqual((await fake.automationTargets('ARR-Tone')).sends.map(({ name }) => name), [
    'A-Reverb', 'ARR-Return-Probe',
  ]);
  assert.equal(await fake.deleteReturnTrackByName('ARR-Return-Probe'), true);
  assert.deepEqual((await fake.automationTargets('ARR-Tone')).sends.map(({ name }) => name), ['A-Reverb']);
  await assert.rejects(fake.deleteReturnTrackByName('A-Reverb'), (error) => error.code === 'track.name');
  await assert.rejects(fake.createReturnTrack('Verb'), (error) => error.code === 'track.name');
});

// Series TV: the Fake's notes model, shaped like the bridge's, and the one
// composite build the engine calls after a take.
test('Series TV: a MIDI clip is created, filled, read back in full, and built into transposed variants', async () => {
  const fake = new FakeLive();
  await fake.createMidiTrack('ARR-L1-MIDI');
  await fake.createAudioTrack('ARR-L1-Audio');
  await assert.rejects(fake.createMidiClip('ARR-L1-Audio', 0, { lengthBeats: 4 }), (error) => error.code === 'clip.track_type');
  await assert.rejects(fake.createMidiClip('ARR-L1-MIDI', 0, { lengthBeats: 0 }), (error) => error.code === 'clip.length');
  const created = await fake.createMidiClip('ARR-L1-MIDI', 0, { lengthBeats: 4, name: 'Bass A' });
  assert.equal(created.hasClip, true);
  assert.equal(created.lengthBeats, 4);
  assert.equal(created.name, 'Bass A');
  assert.equal(Object.hasOwn(created, 'notes'), false, 'a slot read carries no notes');
  await assert.rejects(fake.createMidiClip('ARR-L1-MIDI', 0, { lengthBeats: 4 }), (error) => error.code === 'clip.occupied');
  await assert.rejects(fake.addMidiNotes('ARR-L1-MIDI', 1, [{ pitch: 60, startTime: 0, duration: 1 }]), (error) => error.code === 'clip.missing');
  await assert.rejects(fake.addMidiNotes('ARR-L1-MIDI', 0, [{ pitch: 128, startTime: 0, duration: 1 }]), (error) => error.code === 'clip.note');
  assert.deepEqual(
    await fake.addMidiNotes('ARR-L1-MIDI', 0, [{ pitch: 64, startTime: 1, duration: 1 }, { pitch: 60, startTime: 0, duration: 1, velocity: 90 }]),
    { addedCount: 2, noteCount: 2 },
  );
  const all = await fake.getClipNotesAll('ARR-L1-MIDI', 0);
  assert.deepEqual(all.notes, [
    { pitch: 60, start: 0, duration: 1, velocity: 90, mute: false },
    { pitch: 64, start: 1, duration: 1, velocity: 100, mute: false },
  ]);
  const sample = await fake.getClipNotes('ARR-L1-MIDI', 0, { limit: 1 });
  assert.deepEqual({ count: sample.count, first: sample.first, last: sample.last, notes: sample.notes }, {
    count: 2, first: 0, last: 1, notes: [[60, 0, 1]],
  });
  assert.deepEqual(await fake.getClipNotesAll('ARR-L1-MIDI', 2), { track: 'ARR-L1-MIDI', slot: 2, hasClip: false, count: 0, notes: [] });

  const variants = [
    { slot: 1, name: 'Bass A +7', notes: all.notes.map((note) => ({ ...note, pitch: note.pitch + 7 })), dropped: 0 },
    { slot: 2, name: 'Bass A -12', notes: all.notes.slice(0, 1).map((note) => ({ ...note, pitch: note.pitch - 12 })), dropped: 1 },
  ];
  await assert.rejects(fake.buildTransposedClips('ARR-L1-MIDI', 3, variants), (error) => error.code === 'clip.missing');
  await assert.rejects(fake.buildTransposedClips('ARR-L1-MIDI', 0, [{ slot: 0, name: 'x', notes: [] }]), (error) => error.code === 'clip.variant_slot');
  const built = await fake.buildTransposedClips('ARR-L1-MIDI', 0, variants);
  assert.deepEqual(built, [
    { slot: 1, hasClip: true, name: 'Bass A +7', lengthBeats: 4, looping: true, noteCount: 2, dropped: 0 },
    { slot: 2, hasClip: true, name: 'Bass A -12', lengthBeats: 4, looping: true, noteCount: 1, dropped: 1 },
  ]);
  assert.deepEqual((await fake.getClipNotesAll('ARR-L1-MIDI', 1)).notes.map(({ pitch }) => pitch), [67, 71]);
  assert.equal((await fake.getSlot('ARR-L1-MIDI', 2)).name, 'Bass A -12');
  // A rebuild must delete first: an occupied target is refused whole.
  await assert.rejects(fake.buildTransposedClips('ARR-L1-MIDI', 0, variants), (error) => error.code === 'clip.occupied');
  await fake.deleteClip('ARR-L1-MIDI', 1);
  assert.deepEqual(await fake.getClipNotesAll('ARR-L1-MIDI', 1), { track: 'ARR-L1-MIDI', slot: 1, hasClip: false, count: 0, notes: [] });
});

// 2026-09-20, the maintainer's rig: a chooser built by dropping whole Drum Racks into
// one Rack's chain list. It works in Live — mute all but one and that kit
// plays across its pads — and the Fake must agree, or the offline suite is
// wrong about the one shape the maintainer actually builds. Bridge parity:
// spike-v8 RACK_CLASSES, widened the same day.
test('a Drum Rack of kits is a chooser: chains enumerate, mute selects, the ear agrees', async () => {
  const fake = new FakeLive({ tempo: 120 });
  await fake.createMidiTrack('ARR-S2-MIDI');
  fake.defineDrumRack('ARR-S2-MIDI', {
    name: 'G-Modern Drums',
    chains: ['808 Boom Kit', 'Watcher Kit', 'Sun Wash Kit'],
    allNotes: true,
  });
  const before = await fake.rackChains('ARR-S2-MIDI');
  assert.equal(before.device.className, 'DrumGroupDevice');
  assert.deepEqual(before.chains, ['808 Boom Kit', 'Watcher Kit', 'Sun Wash Kit']);
  assert.deepEqual(fake.audibleChains('ARR-S2-MIDI'), ['808 Boom Kit', 'Watcher Kit', 'Sun Wash Kit']);

  const chosen = await fake.setRackChain('ARR-S2-MIDI', 'Watcher Kit');
  assert.deepEqual(chosen.muted, [true, false, true]);
  assert.equal(chosen.selector, 0);
  assert.deepEqual(fake.audibleChains('ARR-S2-MIDI'), ['Watcher Kit']);

  await assert.rejects(
    () => fake.setRackChain('ARR-S2-MIDI', 'Tokyo Glitch Kit'),
    (error) => error.code === 'rack.chain_missing',
  );
});

// The two lookups share one class set, so one track cannot drive chains from
// one device and variations from another.
test('the chain walk and the variation read take the same first Rack', async () => {
  const fake = new FakeLive({ tempo: 120 });
  await fake.createMidiTrack('ARR-S3-MIDI');
  fake.defineDrumRack('ARR-S3-MIDI', { name: 'Kit Chooser', chains: ['A Kit', 'B Kit'], allNotes: true });
  fake.defineInstrumentRack('ARR-S3-MIDI', { name: 'Second Rack', chains: ['Keys'] });
  const chains = await fake.rackChains('ARR-S3-MIDI');
  const variations = await fake.rackVariations('ARR-S3-MIDI');
  assert.equal(chains.device.index, 0);
  assert.equal(variations.device.index, 0);
  assert.equal(chains.device.className, 'DrumGroupDevice');
  assert.equal(variations.device.className, 'DrumGroupDevice');
});

// 2026-09-25: a playable kit — each pad on its own note — offers no chains.
// Its pads are single sounds, and listing them is what pushed two of the maintainer's
// 92-pad kits past the bridge ceiling. Bridge parity: spike-v8 drumRackIsKit.
test('a Drum Rack whose pads each receive their own note is a kit, with no chains to choose', async () => {
  const fake = new FakeLive({ tempo: 120 });
  await fake.createMidiTrack('ARR-S2-MIDI');
  fake.defineDrumRack('ARR-S2-MIDI', { name: 'Bass Kit Acid', chains: ['C', 'D', 'E'] });
  const kit = await fake.rackChains('ARR-S2-MIDI');
  assert.deepEqual([kit.kit, kit.chains, kit.chainStates], [true, [], []]);
  await assert.rejects(
    () => fake.setRackChain('ARR-S2-MIDI', 'D'),
    (error) => error.code === 'rack.chain_missing',
  );
  assert.deepEqual((await fake.setRackChain('ARR-S2-MIDI', null)).muted, []);
  assert.deepEqual(fake.audibleChains('ARR-S2-MIDI'), ['C', 'D', 'E'], 'no pad was muted');
});

test('a track with neither Rack class refuses the chain walk, naming both', async () => {
  const fake = new FakeLive({ tempo: 120 });
  await fake.createMidiTrack('ARR-S4-MIDI');
  await assert.rejects(
    () => fake.rackChains('ARR-S4-MIDI'),
    (error) => error.code === 'rack.missing' && /Instrument or Drum Rack/u.test(error.message),
  );
});
