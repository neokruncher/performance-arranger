import assert from 'node:assert/strict';
import { AdapterError } from '../adapter/adapter.js';
import test from 'node:test';
import { FakeLive } from '../adapter/fake-live.js';
import { compileSong } from '../compile/compile.js';
import { planRigFromProfile } from '../model/migrate.js';
import { normalizePlan } from '../model/normalize.js';
import { provisionRig } from '../setup/provision.js';
import { STANDARD_RIG_PROFILE } from '../setup/rig-profile.js';
import { sourceHandoffShow } from '../fixtures/source-handoff.js';
import { ShowEngine } from './show.js';

const PREPARED_SOURCE_ROUTES = Object.freeze({
  'source-audio-1': {
    inputRouting: 'Ext. In',
    inputSubRouting: '1',
    preparedState: 'Scarlett Guitar',
  },
  'source-midi-1': { inputRouting: 'All Ins', inputSubRouting: 'All Channels' },
});

function fixedSong(index, { rerecord = false, repeats = 1, transition } = {}) {
  const number = index + 1;
  const type = index % 2 === 0 ? 'audio' : 'midi';
  const laneId = `loop-${type}-1`;
  const sourceBankId = `source-${type}-1`;
  return {
    id: `song-${number}`,
    name: `Song ${number}`,
    bpm: 100 + number,
    timeSig: { num: 4, den: 4 },
    captureMetronome: 'auto',
    sources: [{
      alias: 'Lead',
      type,
      sourceBankId,
      laneIds: rerecord ? [laneId, `loop-${type}-2`] : [laneId],
      loops: ['Lead A'],
      ...(rerecord ? { rerecord: true } : {}),
    }],
    assets: [{
      alias: 'Bed',
      kind: 'clip',
      quantization: 'bar',
      laneId: 'asset-audio-1',
      slot: 0,
      preparedId: 'asset-audio-1:0',
      label: 'Bed',
    }],
    parts: [{
      id: 'cycle',
      name: 'Cycle',
      bars: rerecord ? 6 : 2,
      actions: [
        {
          id: 'bed', type: 'launchClip', bar: 1, asset: 'Bed', quantization: 'bar', warningBars: 1,
        },
        {
          id: 'monitor-on', type: 'monitorOn', bar: 1, source: 'Lead', quantization: 'bar', warningBars: 1,
        },
        {
          id: 'capture',
          type: 'recordLoop',
          bar: 1,
          durationBars: 1,
          source: 'Lead',
          loop: 'Lead A',
          onFinish: 'play',
          quantization: 'bar',
          warningBars: 1,
        },
        {
          id: 'play',
          type: 'playLoop',
          bar: 2,
          source: 'Lead',
          loop: 'Lead A',
          quantization: 'bar',
          warningBars: 1,
        },
        {
          id: 'monitor-off',
          type: 'monitorOff',
          bar: rerecord ? 6 : 2,
          source: 'Lead',
          quantization: 'bar',
          warningBars: 1,
        },
        {
          id: 'fade',
          type: 'rampParam',
          bar: rerecord ? 6 : 2,
          durationBars: 1,
          target: 'Song Volume',
          from: 1,
          to: 0,
          quantization: 'bar',
          warningBars: 1,
        },
      ],
    }],
    arrangement: [{ partId: 'cycle', repeats }],
    transition: transition ?? { mode: 'auto' },
  };
}

function fixedShow(count, options = {}) {
  return normalizePlan({
    schemaVersion: 2,
    name: 'Fixed Pool Show',
    rig: planRigFromProfile(STANDARD_RIG_PROFILE),
    songs: Array.from({ length: count }, (_, index) => fixedSong(index, options)),
  });
}

async function prepareShow(count, options = {}) {
  const { printEnabled = false, ...songOptions } = options;
  const show = fixedShow(count, songOptions);
  const compiled = show.songs.map((song) => compileSong(song, { schemaVersion: 2, rig: show.rig }));
  const fake = new FakeLive({ tempo: 100, bulkTrackVolume: true });
  const setup = await provisionRig(fake, show.rig, compiled, {
    printEnabled,
    routes: {
      ...PREPARED_SOURCE_ROUTES,
      ...(printEnabled ? { 'show-print': { inputRouting: 'Resampling' } } : {}),
    },
  });
  const slot = compiled[0].assetBindings.Bed;
  await fake.createAssetSlot('Prepared Bed', {
    track: 'ARR-A1',
    slot: slot.slot,
    filePath: '/fixtures/prepared-bed.wav',
  });
  fake.defineParam('ARR-Bus/Volume', { value: 1, min: 0, max: 1 });
  return { show, compiled, fake, setup };
}

async function drive(fake, predicate, { maxSteps = 4_000, step = 0.5 } = {}) {
  for (let count = 0; count < maxSteps; count += 1) {
    if (predicate()) return;
    await fake.advanceBeats(step);
  }
  throw new Error('fixed-pool show drive exceeded its step budget');
}

function deferred() {
  let resolve;
  const promise = new Promise((next) => { resolve = next; });
  return { promise, resolve };
}

test('ten finite songs reuse identical lane objects with no timing-path track scan', async () => {
  const { show, fake, setup } = await prepareShow(10);
  const trackCount = fake.tracks.size;
  const identities = new Map(fake.tracks);
  let findTracksCalls = 0;
  const findTracks = fake.findTracks.bind(fake);
  fake.findTracks = async () => {
    findTracksCalls += 1;
    return findTracks();
  };
  const engine = new ShowEngine({ adapter: fake, show, fixedSetup: setup });
  await engine.start();
  await drive(fake, () => engine.state === 'Complete');

  assert.equal(fake.tracks.size, trackCount);
  assert.equal(findTracksCalls, 0);
  for (const [name, identity] of identities) assert.equal(fake.track(name), identity);
  const snapshot = engine.snapshot();
  assert.deepEqual(snapshot.metrics.songs.map(({ songId }) => songId), (
    show.songs.map(({ id }) => id)
  ));
  assert.equal(snapshot.metrics.songs.every(({ errors }) => errors.length === 0), true);
  assert.equal(snapshot.metrics.songs.every(({ captureNameFailures }) => (
    captureNameFailures.length === 0
  )), true, 'every take must carry its "<loop> · take N" name');
  assert.equal(snapshot.metrics.songs.every(({ decisionMetrics }) => (
    decisionMetrics.count > 0 && decisionMetrics.bins.length === 500
  )), true);
  assert.ok(JSON.stringify(snapshot).length < 100_000);
  assert.equal(await fake.getParam('ARR-Bus/Volume'), 0);
  assert.equal(fake.timeline.some(({ kind, target }) => (
    kind === 'param' && target === 'ARR-Bus/Volume'
  )), true);
  assert.equal(fake.timeline.some(({ kind, target }) => (
    kind === 'param' && target === 'Song Volume'
  )), false);
  assert.equal(fake.timeline.some(({ kind, track }) => kind === 'thru' && track === 'Lead'), false);
  assert.equal(setup.plan.tracks.length, 34);

  const captureStarts = fake.timeline.filter(({ kind }) => kind === 'recordStart');
  assert.equal(captureStarts.length, 10);
  assert.equal(new Set(captureStarts.map(({ track }) => track)).size, 2);
  const assetQueues = fake.timeline.filter(({ kind, track }) => (
    kind === 'slotQueued' && track === 'ARR-A1'
  ));
  assert.equal(assetQueues.length, 10);
  assert.equal(assetQueues.every(({ beat, at }) => beat < at), true);
  const boundaryStops = fake.timeline.filter(({ kind }) => kind === 'stopQueued');
  assert.ok(boundaryStops.length >= 10);
  assert.equal(boundaryStops.every(({ beat, at }) => beat < at), true);
  const transitionPreparationMs = engine.snapshot().metrics.setup.transitionPreparationMs;
  assert.equal(transitionPreparationMs.length, 10);
  assert.equal(transitionPreparationMs.every((ms) => Number.isFinite(ms) && ms >= 0 && ms < 100), true);
  assert.equal(engine.snapshot().metrics.setup.transitionPhases.every(({ phases }) => (
    phases.transportRead === undefined
  )), true);
  assert.equal(engine.hud.events.filter(({ type, state }) => (
    type === 'showState' && state === 'Transitioning'
  )).length, 10);
});

test('fixed transition keeps playback open while Monitor actions gate only physical input', async () => {
  const { show, fake, setup } = await prepareShow(1);
  const engine = new ShowEngine({ adapter: fake, show, fixedSetup: setup });
  await engine.start();

  assert.equal(engine.cache.current.bindings.sources.Lead.preparedState, 'Scarlett Guitar');
  await drive(fake, () => engine.hud.events.some(({ type, kind }) => (
    type === 'actionQueued' && kind === 'recordLoop'
  )));
  const queuedCapture = engine.hud.events.find(({ type, kind }) => (
    type === 'actionQueued' && kind === 'recordLoop'
  ));
  assert.equal(queuedCapture.sourceBankLabel, 'Scarlett Guitar');
  assert.equal(queuedCapture.laneLabel, 'Lead · Scarlett Guitar');

  const preparedLoop = await fake.inspectTrack('ARR-L1-Audio');
  assert.deepEqual({
    monitoringState: preparedLoop.monitoringState,
    muted: preparedLoop.muted,
    inputRouting: preparedLoop.inputRouting,
    inputSubRouting: preparedLoop.inputSubRouting,
    outputRouting: preparedLoop.outputRouting,
  }, {
    monitoringState: 'off',
    muted: false,
    inputRouting: 'Ext. In',
    inputSubRouting: '1',
    outputRouting: 'ARR-S1-Audio',
  });
  const preparedSource = await fake.inspectTrack('ARR-S1-Audio');
  assert.equal(preparedSource.monitoringState, 'in');
  // F6-1: the capture window (one-bar lead-in through record end) opens the
  // recording Source's input gate as soon as the count-in starts, so the
  // performer hears themselves before the record downbeat.
  assert.equal(preparedSource.inputRouting, 'Ext. In');
  assert.equal(preparedSource.outputRouting, 'ARR-Bus');
  assert.equal(preparedSource.muted, false);
  // Only capture Sources are gated open: an idle bank keeps its prepared route.
  assert.equal((await fake.inspectTrack('ARR-S1-MIDI')).inputRouting, 'No Input');
  const preparedBus = await fake.inspectTrack('ARR-Bus');
  assert.equal(preparedBus.monitoringState, 'in');
  assert.equal(preparedBus.inputRouting, 'No Input');
  assert.equal(preparedBus.outputRouting, 'Main');
  assert.equal(preparedBus.muted, false);

  await drive(fake, () => fake.timeline.some(({ kind, track, enabled }) => (
    kind === 'inputGate' && track === 'ARR-S1-Audio' && enabled
  )));
  assert.equal((await fake.inspectTrack('ARR-S1-Audio')).inputRouting, 'Ext. In');
  await drive(fake, () => fake.timeline.some(({ kind, track, enabled }) => (
    kind === 'inputGate' && track === 'ARR-S1-Audio' && !enabled
  )));
  assert.equal((await fake.inspectTrack('ARR-S1-Audio')).inputRouting, 'No Input');
  const capture = setup.slotBanks.bySong['song-1'].captureSlots[0];
  assert.equal((await fake.getSlot('ARR-L1-Audio', capture.slot)).isPlaying, true);
  assert.equal((await fake.inspectTrack('ARR-S1-Audio')).monitoringState, 'in');
  await engine.currentEngine.panic();
});

test('a prequeued Stop Button acknowledgement avoids immediate transition stops', async () => {
  const { show, fake, setup } = await prepareShow(2);
  const engine = new ShowEngine({ adapter: fake, show, fixedSetup: setup });

  await engine.start();
  await drive(fake, () => engine.cache.current.songId === 'song-2');

  assert.equal(engine.state, 'Running');
  assert.equal(fake.timeline.some(({ kind }) => kind === 'trackStoppedNow'), false);
  assert.equal(fake.timeline.some(({ kind }) => kind === 'stopQueued'), true);
  await drive(fake, () => engine.state === 'Complete');
  assert.deepEqual(engine.snapshot().metrics.songs.flatMap(({ errors }) => errors), []);
});

test('song entry rewrites unbound Loop lanes to No Input while bound lanes keep capture routes', async () => {
  const { show, fake, setup } = await prepareShow(2);
  const engine = new ShowEngine({ adapter: fake, show, fixedSetup: setup });

  await engine.start();
  await drive(fake, () => engine.cache.current.songId === 'song-2');

  // Song 1 captured on ARR-L1-Audio; song 2 does not bind it, so its input
  // must fall back to No Input instead of retaining the stale capture route.
  const unbound = await fake.inspectTrack('ARR-L1-Audio');
  assert.equal(unbound.inputRouting, 'No Input');
  assert.equal(unbound.muted, true);
  const bound = await fake.inspectTrack('ARR-L1-MIDI');
  assert.equal(bound.inputRouting, 'All Ins');
  assert.equal(bound.muted, false);
  await drive(fake, () => engine.state === 'Complete');
});

test('final-boundary lookahead verifies the cached incoming slots before transition', async () => {
  const { show, fake, setup } = await prepareShow(2);
  const nextStopRow = setup.slotBanks.bySong['song-2'].stopRow;
  const releaseVerification = deferred();
  const getSlots = fake.getSlots.bind(fake);
  let incomingVerificationCalls = 0;
  let incomingVerificationStarted = false;
  fake.getSlots = async (requests) => {
    if (requests.some(({ slot }) => slot === nextStopRow)) {
      incomingVerificationCalls += 1;
      incomingVerificationStarted = true;
      await releaseVerification.promise;
    }
    return getSlots(requests);
  };
  const engine = new ShowEngine({ adapter: fake, show, fixedSetup: setup });

  await engine.start();
  await drive(fake, () => incomingVerificationStarted);
  assert.equal(engine.cache.current.songId, 'song-1');
  assert.equal(engine.state, 'Running');
  assert.equal(fake.timeline.some(({ kind }) => kind === 'stopQueued'), true);

  releaseVerification.resolve();
  await drive(fake, () => engine.cache.current.songId === 'song-2');
  assert.equal(incomingVerificationCalls, 1);
  await drive(fake, () => engine.state === 'Complete');
});

test('a deferred variation record accepts its predecessor stopped by a declared same-lane stop', async () => {
  const show = normalizePlan({
    schemaVersion: 2,
    name: 'Declared stop between launches',
    warningBars: 0,
    rig: planRigFromProfile(STANDARD_RIG_PROFILE),
    songs: [{
      id: 'variation-song',
      name: 'Variation',
      bpm: 100,
      timeSig: { num: 4, den: 4 },
      captureMetronome: 'off',
      sources: [{
        alias: 'Lead',
        type: 'audio',
        sourceBankId: 'source-audio-1',
        rerecord: true,
        loops: ['Lead A', 'Lead B'],
      }],
      assets: [],
      parts: [{
        id: 'flow',
        name: 'Flow',
        bars: 8,
        actions: [
          {
            id: 'capture-original',
            type: 'recordLoop',
            bar: 1,
            durationBars: 1,
            source: 'Lead',
            loop: 'Lead A',
            onFinish: 'play',
          },
          {
            id: 'play-original',
            type: 'playLoop',
            bar: 3,
            durationBars: 2,
            source: 'Lead',
            loop: 'Lead A',
          },
          {
            id: 'variation-record',
            type: 'recordLoop',
            bar: 7,
            durationBars: 1,
            source: 'Lead',
            loop: 'Lead B',
            onFinish: 'play',
          },
        ],
      }],
      arrangement: ['flow'],
      transition: { mode: 'auto' },
    }],
  });
  const compiled = [compileSong(show.songs[0], { schemaVersion: 2, rig: show.rig })];
  assert.deepEqual(compiled[0].errors, []);
  const leadA = compiled[0].laneMap.Lead['Lead A'];
  const leadB = compiled[0].laneMap.Lead['Lead B'];
  assert.equal(leadA.laneId, leadB.laneId);
  const fake = new FakeLive({ tempo: 100, bulkTrackVolume: true });
  const setup = await provisionRig(fake, show.rig, compiled, {
    routes: PREPARED_SOURCE_ROUTES,
  });
  fake.defineParam('ARR-Bus/Volume', { value: 1, min: 0, max: 1 });
  fake.capabilities = Object.freeze({
    ...fake.capabilities,
    deferredBarRecordLaunch: true,
  });
  // The Live bridge holds a deferred record request until the bar before its
  // target boundary. Mirror that hold for the variation record so its launch
  // guard observes the predecessor after the declared finite-playback stop
  // has legitimately made the slot inactive, exactly as the ten-song
  // hardening run did at the beat-132 variation record.
  // The Live bridge holds a deferred record request until the bar before its
  // target boundary, where a declared same-lane stop may already have made
  // the predecessor slot inactive (the ten-song beat-132 variation record).
  // FakeLive's deterministic clock cannot suspend a dispatch across ticks,
  // so the late-evaluation allow itself is proven by the FakeLive launch
  // guard contract test; this test proves the scheduler declares that
  // intervening stop inside the deferred record's launch guard payload.
  const originalArmAndFireSlots = fake.armAndFireSlots.bind(fake);
  let variationRequest;
  fake.armAndFireSlots = async (requests) => {
    const held = requests.find(({ slot }) => slot === leadB.slot);
    if (held) variationRequest = structuredClone(held);
    return originalArmAndFireSlots(requests);
  };
  const engine = new ShowEngine({ adapter: fake, show, fixedSetup: setup });

  await engine.start();
  await drive(fake, () => engine.state === 'Complete');

  assert.equal(variationRequest?.options.deferToBarWindow, true);
  const previous = variationRequest.options.previousLaunch;
  assert.equal(previous.actionId, 'play-original');
  assert.equal(variationRequest.options.targetBeat - previous.targetBeat, 16);
  assert.deepEqual(previous.interveningStop, {
    actionId: 'play-original:finite-stop',
    kind: 'stopLoop',
    targetBeat: previous.targetBeat + 8,
  });
  const laneTrack = fake.timeline.find(({ kind }) => kind === 'recordStart').track;
  assert.equal(fake.timeline.some(({ kind, track, slot }) => (
    kind === 'recordStart' && track === laneTrack && slot === leadB.slot
  )), true);
  assert.equal(engine.currentEngine?.runtimeError ?? null, null);
  assert.deepEqual(engine.snapshot().metrics.songs.flatMap(({ errors }) => errors), []);
});

test('a declared stop on a deferred record boundary collapses into the dispatched record', async () => {
  const show = normalizePlan({
    schemaVersion: 2,
    name: 'Same-boundary stop and deferred record',
    warningBars: 0,
    rig: planRigFromProfile(STANDARD_RIG_PROFILE),
    songs: [{
      id: 'boundary-song',
      name: 'Boundary',
      bpm: 100,
      timeSig: { num: 4, den: 4 },
      captureMetronome: 'off',
      sources: [{
        alias: 'Lead',
        type: 'audio',
        sourceBankId: 'source-audio-1',
        rerecord: true,
        loops: ['Lead A', 'Lead B'],
      }],
      assets: [],
      parts: [{
        id: 'flow',
        name: 'Flow',
        bars: 8,
        actions: [
          {
            id: 'capture-original',
            type: 'recordLoop',
            bar: 1,
            durationBars: 1,
            source: 'Lead',
            loop: 'Lead A',
            onFinish: 'play',
          },
          {
            id: 'play-original',
            type: 'playLoop',
            bar: 3,
            durationBars: 4,
            source: 'Lead',
            loop: 'Lead A',
          },
          {
            id: 'variation-record',
            type: 'recordLoop',
            bar: 7,
            durationBars: 1,
            source: 'Lead',
            loop: 'Lead B',
            onFinish: 'play',
          },
        ],
      }],
      arrangement: ['flow'],
      transition: { mode: 'auto' },
    }],
  });
  const compiled = [compileSong(show.songs[0], { schemaVersion: 2, rig: show.rig })];
  assert.deepEqual(compiled[0].errors, []);
  const fake = new FakeLive({ tempo: 100, bulkTrackVolume: true });
  const setup = await provisionRig(fake, show.rig, compiled, {
    routes: PREPARED_SOURCE_ROUTES,
  });
  fake.defineParam('ARR-Bus/Volume', { value: 1, min: 0, max: 1 });
  fake.capabilities = Object.freeze({
    ...fake.capabilities,
    deferredBarRecordLaunch: true,
  });
  const engine = new ShowEngine({ adapter: fake, show, fixedSetup: setup });

  await engine.start();
  await drive(fake, () => engine.state === 'Complete');

  // The deferred record dispatches bars before the same-boundary declared
  // stop becomes ready, so the collapse must also recognize an
  // already-dispatched same-track launch (the ten-song song-3 shape).
  const stopEvent = engine.hud.events.find(({ type, actionId }) => (
    type === 'actionQueued' && actionId === 'play-original:finite-stop'
  ));
  assert.equal(stopEvent?.readback?.supersededBySameTrackLaunch, true);
  assert.equal(stopEvent?.readback?.actionId, 'variation-record');
  assert.equal(fake.timeline.some(({ kind, slot }) => (
    kind === 'recordStart' && slot === compiled[0].laneMap.Lead['Lead B'].slot
  )), true);
  assert.deepEqual(engine.snapshot().metrics.songs.flatMap(({ errors }) => errors), []);
});

test('a long deferred lead tolerates an earlier same-lane launch reserving afterwards', async () => {
  const show = normalizePlan({
    schemaVersion: 2,
    name: 'Out-of-order deferred reservation',
    warningBars: 0,
    rig: planRigFromProfile(STANDARD_RIG_PROFILE),
    songs: [{
      id: 'fast-song',
      name: 'Fast',
      bpm: 180,
      timeSig: { num: 4, den: 4 },
      captureMetronome: 'off',
      sources: [{
        alias: 'Lead',
        type: 'audio',
        sourceBankId: 'source-audio-1',
        rerecord: true,
        loops: ['Lead A', 'Lead B'],
      }],
      assets: [],
      parts: [{
        id: 'flow',
        name: 'Flow',
        bars: 8,
        actions: [
          {
            id: 'capture-original',
            type: 'recordLoop',
            bar: 1,
            durationBars: 1,
            source: 'Lead',
            loop: 'Lead A',
            onFinish: 'play',
          },
          {
            id: 'play-original',
            type: 'playLoop',
            bar: 3,
            durationBars: 2,
            source: 'Lead',
            loop: 'Lead A',
          },
          {
            id: 'variation-record',
            type: 'recordLoop',
            bar: 7,
            durationBars: 1,
            source: 'Lead',
            loop: 'Lead B',
            onFinish: 'play',
          },
        ],
      }],
      arrangement: ['flow'],
      transition: { mode: 'auto' },
    }],
  });
  const compiled = [compileSong(show.songs[0], { schemaVersion: 2, rig: show.rig })];
  assert.deepEqual(compiled[0].errors, []);
  const fake = new FakeLive({ tempo: 180, bulkTrackVolume: true });
  const setup = await provisionRig(fake, show.rig, compiled, {
    routes: PREPARED_SOURCE_ROUTES,
  });
  fake.defineParam('ARR-Bus/Volume', { value: 1, min: 0, max: 1 });
  fake.capabilities = Object.freeze({
    ...fake.capabilities,
    deferredBarRecordLaunch: true,
  });
  const engine = new ShowEngine({ adapter: fake, show, fixedSetup: setup });

  await engine.start();
  await drive(fake, () => engine.state === 'Complete');

  // At the supported 180 BPM ceiling the eight-second delivery headroom makes the variation record
  // reserve before the groove play dispatches; the play must proceed
  // unguarded rather than fail the strictly-increasing boundary check.
  const playEvent = engine.hud.events.find(({ type, actionId, kind }) => (
    type === 'actionQueued' && actionId === 'play-original' && kind === 'playLoop'
  ));
  assert.equal(playEvent?.readback?.launchGuard?.previousLaunch, undefined);
  assert.equal(fake.timeline.some(({ kind, slot }) => (
    kind === 'recordStart' && slot === compiled[0].laneMap.Lead['Lead B'].slot
  )), true);
  assert.deepEqual(engine.snapshot().metrics.songs.flatMap(({ errors }) => errors), []);
});

test('final Stop Buttons supersede triggered playback without mistaking it for capture', async () => {
  const { show, fake, setup } = await prepareShow(1);
  const engine = new ShowEngine({ adapter: fake, show, fixedSetup: setup });
  await engine.start();
  const bindings = engine.cache.current.bindings;
  const assignment = Object.values(bindings.loops).flatMap(Object.values)[0];
  const playback = fake.slot(assignment.track, assignment.slot);
  playback.hasClip = true;
  playback.hasStopButton = false;
  playback.isTriggered = true;

  assert.equal(await engine.transition.prequeueStop(bindings), true);
  assert.equal(fake.timeline.some(({ kind, track }) => (
    kind === 'stopQueued' && track === assignment.track
  )), true);
  assert.equal(fake.timeline.some(({ kind }) => kind === 'trackStoppedNow'), false);
  await engine.currentEngine.panic();
});

test('a capture that closes on the final boundary skips early Stop Buttons and still completes', async () => {
  const show = fixedShow(1);
  show.songs[0].assets = [];
  show.songs[0].parts[0] = {
    id: 'cycle',
    name: 'Cycle',
    bars: 2,
    actions: [{
      id: 'capture-through-boundary',
      type: 'recordLoop',
      bar: 1,
      durationBars: 2,
      source: 'Lead',
      loop: 'Lead A',
      onFinish: 'play',
      quantization: 'bar',
      warningBars: 0,
    }],
  };
  const compiled = [compileSong(show.songs[0], { schemaVersion: 2, rig: show.rig })];
  const fake = new FakeLive({ tempo: show.songs[0].bpm });
  const setup = await provisionRig(fake, show.rig, compiled, {
    printEnabled: false,
    routes: PREPARED_SOURCE_ROUTES,
  });
  const engine = new ShowEngine({ adapter: fake, show, fixedSetup: setup });
  await engine.start();
  await drive(fake, () => engine.state === 'Complete');
  assert.deepEqual(engine.snapshot().metrics.songs[0].errors, []);
  assert.equal(fake.timeline.filter(({ kind }) => kind === 'recordComplete').length, 1);
});

test('show snapshots expose an outgoing engine runtime failure', async () => {
  const { show, fake, setup } = await prepareShow(1);
  const engine = new ShowEngine({ adapter: fake, show, fixedSetup: setup });
  await engine.start();
  const error = new Error('finalization failed');
  error.code = 'transition.capture_active';
  error.details = { track: 'ARR-L1-Audio', slot: 1 };
  engine.currentEngine.runtimeError = error;
  assert.deepEqual(engine.snapshot().runtimeError, {
    code: 'transition.capture_active',
    message: 'finalization failed',
    details: { track: 'ARR-L1-Audio', slot: 1 },
  });
  assert.equal(engine.snapshot().finalizationPhase, null);
  assert.equal(engine.snapshot().transitionFinishPhase, null);
  await engine.currentEngine.panic();
});

test('repeated Parts replay from one capture and metronome follows separated capture passages', async () => {
  const { show, fake, setup } = await prepareShow(1, { repeats: 3 });
  const engine = new ShowEngine({ adapter: fake, show, fixedSetup: setup });
  await engine.start();
  await drive(fake, () => engine.state === 'Complete');
  assert.equal(fake.timeline.filter(({ kind }) => kind === 'recordStart').length, 1);
  assert.equal(fake.timeline.filter(({ kind }) => kind === 'clipStart').length >= 3, true);

  const passageShow = fixedShow(1);
  const passageSong = passageShow.songs[0];
  passageSong.assets = [];
  passageSong.parts[0].bars = 6;
  passageSong.parts[0].actions = [
    {
      id: 'capture-a', type: 'recordLoop', bar: 1, durationBars: 1, source: 'Lead', loop: 'Lead A', onFinish: 'store', quantization: 'bar', warningBars: 1,
    },
    {
      id: 'capture-b', type: 'recordLoop', bar: 5, durationBars: 1, source: 'Lead', loop: 'Lead A', onFinish: 'store', quantization: 'bar', warningBars: 1,
    },
  ];
  const compiled = compileSong(passageSong, { schemaVersion: 2, rig: passageShow.rig });
  const passageFake = new FakeLive();
  const passageSetup = await provisionRig(passageFake, passageShow.rig, [compiled], {
    printEnabled: false,
    routes: PREPARED_SOURCE_ROUTES,
  });
  const passageEngine = new ShowEngine({
    adapter: passageFake,
    show: passageShow,
    fixedSetup: passageSetup,
  });
  await passageEngine.start();
  await drive(passageFake, () => passageEngine.state === 'Complete');
  assert.deepEqual(
    passageFake.timeline.filter(({ kind }) => kind === 'metronome').map(({ enabled }) => enabled),
    [true, false, true, false],
  );
});

test('prepared ARR-Print records fixed-pool song boundaries without scanning or provisioning', async () => {
  const { show, fake, setup } = await prepareShow(2, { printEnabled: true });
  let findTracksCalls = 0;
  const findTracks = fake.findTracks.bind(fake);
  fake.findTracks = async () => {
    findTracksCalls += 1;
    return findTracks();
  };
  const engine = new ShowEngine({
    adapter: fake,
    show,
    fixedSetup: setup,
    printEnabled: true,
    clock: () => new Date('2026-08-25T08:00:00.000Z'),
  });
  await engine.start();
  await drive(fake, () => engine.state === 'Complete');
  assert.equal(findTracksCalls, 0);
  assert.deepEqual([0, 1].map((slot) => {
    const clip = fake.slot('ARR-Print', slot);
    return { name: clip.name, lengthBeats: clip.lengthBeats };
  }), [
    { name: 'Song 1 take 1 2026-08-25T08:00:00.000Z', lengthBeats: 8 },
    { name: 'Song 2 take 1 2026-08-25T08:00:00.000Z', lengthBeats: 8 },
  ]);
});

// E4 (maintainer at the rig, 2026-09-15): "after stop i want it to stop. but IF i
// want to listen again restart the loop from top."
test('the show stops the print when it finishes, and never at a song change', async () => {
  const { show, fake, setup } = await prepareShow(2, { printEnabled: true });
  const engine = new ShowEngine({
    adapter: fake,
    show,
    fixedSetup: setup,
    printEnabled: true,
    clock: () => new Date('2026-09-16T08:00:00.000Z'),
  });
  const stops = () => fake.timeline
    .filter(({ kind, track }) => kind === 'trackStoppedNow' && track === 'ARR-Print').length;
  await engine.start();
  // Through the mid-set song change, the F9R rule still holds: the transition
  // path never waits on this read-back.
  await drive(fake, () => engine.snapshot().songId === show.songs[1].id);
  assert.equal(stops(), 0, 'a song change must leave ARR-Print alone');

  await drive(fake, () => engine.state === 'Complete');
  assert.equal(stops(), 1, 'the end of the show stops it');
  assert.equal(fake.slot('ARR-Print', 1).isPlaying, false);
});

test('a finished show keeps where its take landed, and plays it back without destroying it', async () => {
  const { show, fake, setup } = await prepareShow(1, { printEnabled: true });
  const engine = new ShowEngine({
    adapter: fake,
    show,
    fixedSetup: setup,
    printEnabled: true,
    clock: () => new Date('2026-09-16T08:00:00.000Z'),
  });
  await engine.start();
  await drive(fake, () => engine.state === 'Complete');

  // `finishShow` used to await finalizeCurrentPrint() and throw this away.
  const { lastPrint } = engine.snapshot();
  assert.deepEqual({ track: lastPrint.track, slot: lastPrint.slot, name: lastPrint.name }, {
    track: 'ARR-Print', slot: 0, name: 'Song 1 take 1 2026-09-16T08:00:00.000Z',
  });
  assert.equal(engine.snapshot().listeningToPrint, false);

  await engine.listenToLastPrint();
  assert.equal(engine.snapshot().listeningToPrint, true);
  assert.equal((await fake.inspectTrack('ARR-Print')).muted, false);
  await fake.advanceBeats(4);
  assert.equal(fake.slot('ARR-Print', 0).isPlaying, true);
  // The take it plays is still there: nothing about listening clears it.
  assert.equal(fake.slot('ARR-Print', 0).hasClip, true);

  await engine.stopListeningToLastPrint();
  assert.equal(engine.snapshot().listeningToPrint, false);
  assert.equal((await fake.inspectTrack('ARR-Print')).muted, true);
  assert.equal(fake.slot('ARR-Print', 0).isPlaying, false);
});

test('listening is refused before a Song has finished, and while a Set has no print lane', async () => {
  const { show, fake, setup } = await prepareShow(1, { printEnabled: true });
  const engine = new ShowEngine({
    adapter: fake, show, fixedSetup: setup, printEnabled: true,
  });
  await assert.rejects(() => engine.listenToLastPrint(), { code: 'show_print.not_complete' });
  await engine.start();
  await drive(fake, () => engine.state === 'Complete');

  const plain = await prepareShow(1);
  const noPrint = new ShowEngine({ adapter: plain.fake, show: plain.show, fixedSetup: plain.setup });
  await assert.rejects(() => noPrint.listenToLastPrint(), { code: 'show_print.disabled' });
  // Stopping is always safe to ask for, so the HUD toggle cannot get stuck.
  assert.equal(await noPrint.stopListeningToLastPrint(), null);
});

test('a Song starting ends listening, whatever left it playing', async () => {
  const { show, fake, setup } = await prepareShow(1, { printEnabled: true });
  const engine = new ShowEngine({
    adapter: fake, show, fixedSetup: setup, printEnabled: true,
  });
  // Whatever left a take audible — a listen that outlived its Show object, a
  // reload — the next Song start ends it. `startEntry` is the guard, and it is
  // the path a mid-set Song jump takes too.
  await fake.configureTrack('ARR-Print', { muted: false });
  engine.listeningPrint = { track: 'ARR-Print', slot: 0 };
  await engine.start();
  assert.equal(engine.snapshot().listeningToPrint, false);
  assert.equal((await fake.inspectTrack('ARR-Print')).muted, true);
});

// E5 (maintainer at the rig, 2026-09-15): half of seventeen prints were named
// `ARR-Print 7`, because the deferred name was applied only by the two paths
// that finalize — and a run ends four other ways.
test('a run ended by Stop or by Panic still leaves a print that says which take it is', async () => {
  for (const ending of ['stop', 'panic']) {
    const { show, fake, setup } = await prepareShow(1, { printEnabled: true });
    const setClipName = fake.setClipName.bind(fake);
    let raceOnce = true;
    fake.setClipName = async (track, slot, name) => {
      // The bar-quantized fire has not reached its bar line: no clip yet.
      if (raceOnce && track === 'ARR-Print') {
        raceOnce = false;
        const error = new Error('clip slot holds no clip');
        error.code = 'clip.missing';
        throw error;
      }
      return setClipName(track, slot, name);
    };
    const engine = new ShowEngine({
      adapter: fake,
      show,
      fixedSetup: setup,
      printEnabled: true,
      clock: () => new Date('2026-09-16T08:00:00.000Z'),
    });
    await engine.start();
    await drive(fake, () => fake.slot('ARR-Print', 0).hasClip === true);
    await engine[ending]();
    assert.equal(
      fake.slot('ARR-Print', 0).name,
      'Song 1 take 1 2026-09-16T08:00:00.000Z',
      `a run ended by ${ending} must leave a named print`,
    );
    assert.equal(engine.snapshot().lastPrint.name, 'Song 1 take 1 2026-09-16T08:00:00.000Z');
  }
});

test('an initial transition failure rejects to recoverable Idle instead of false Holding', async () => {
  const { show, fake, setup } = await prepareShow(2);
  const configureTrack = fake.configureTrack.bind(fake);
  let failOnce = true;
  fake.configureTrack = async (name, options) => {
    const readback = await configureTrack(name, options);
    if (failOnce && name === 'ARR-Bus') {
      failOnce = false;
      return { ...readback, muted: !readback.muted };
    }
    return readback;
  };
  const engine = new ShowEngine({ adapter: fake, show, fixedSetup: setup });
  let failure;
  await assert.rejects(engine.start(), (error) => {
    failure = error;
    return error?.code === 'transition.failed';
  });

  assert.equal(engine.state, 'Idle');
  assert.equal(engine.currentEngine, null);
  assert.equal(engine.pendingTransition, null);
  assert.equal(failure.details.cause.code, 'transition.readback');
  assert.equal(failure.details.cause.details.track, 'ARR-Bus');
  const errorEvent = engine.hud.events.findLast(({ type }) => type === 'error');
  assert.equal(errorEvent.code, 'transition.failed');
  assert.equal(errorEvent.details.cause.code, 'transition.readback');
  assert.equal(errorEvent.details.cause.details.track, 'ARR-Bus');
  assert.deepEqual(errorEvent.rollbackErrors, failure.details.rollbackErrors);
  assert.equal(errorEvent.recoveryAction, 'reset');

  // A failed Start still created transition state. Emergency stop must remain
  // available even though rollback removed the incoming song engine.
  const panic = await engine.panic();
  assert.deepEqual(panic, { transportPlaying: false, tracksStopped: true });
  assert.equal(engine.state, 'Complete');
});

test('a failed initial Start drains and silences in-flight song callbacks before rollback returns', async () => {
  const { show, fake, setup } = await prepareShow(1);
  const launchStarted = deferred();
  const releaseLaunch = deferred();
  const armAndFireSlots = fake.armAndFireSlots.bind(fake);
  fake.armAndFireSlots = async (requests) => {
    launchStarted.resolve();
    await releaseLaunch.promise;
    return armAndFireSlots(requests);
  };
  fake.play = async () => {
    // Live can begin emitting transport samples before its play read-back
    // settles. Reproduce the S5H race with a capture dispatch already in
    // flight when that read-back reports failure.
    fake.transport.isPlaying = true;
    fake.transport.beats = 3.5;
    const transport = await fake.getTransport();
    for (const listener of [...fake.transportListeners]) void listener({ ...transport });
    await launchStarted.promise;
    return false;
  };
  const engine = new ShowEngine({ adapter: fake, show, fixedSetup: setup });
  let failedSongEngine;
  const makeSongEngine = engine.makeSongEngine.bind(engine);
  engine.makeSongEngine = async (entry) => {
    failedSongEngine = await makeSongEngine(entry);
    return failedSongEngine;
  };

  let startSettled = false;
  const start = engine.start().then(
    (value) => ({ status: 'resolved', value }),
    (error) => ({ status: 'rejected', error }),
  ).finally(() => { startSettled = true; });
  await launchStarted.promise;
  await new Promise((resolve) => setImmediate(resolve));
  const settledBeforeLaunch = startSettled;
  releaseLaunch.resolve();
  const outcome = await start;
  assert.equal(outcome.status, 'rejected');
  assert.equal(outcome.error?.code, 'transition.failed');
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(settledBeforeLaunch, false, 'rollback must wait for in-flight song work');
  assert.equal(failedSongEngine.scheduler.cancelled, true);
  const failureIndex = engine.hud.events.findIndex(({ type }) => type === 'error');
  assert.notEqual(failureIndex, -1);
  assert.deepEqual(
    engine.hud.events.slice(failureIndex + 1).filter(({ type }) => (
      type === 'recordingLaneArm' || type === 'actionQueued' || type === 'state'
    )),
    [],
    'a disposed incoming song must not publish after the failed transition',
  );
  assert.equal(fake.pending.length, 0, 'rollback must run after late launch work and clear it');
  assert.equal(engine.state, 'Idle');
  assert.equal(engine.currentEngine, null);
});

test('transition read-back failure rolls back to Holding and retry uses cached bindings', async () => {
  const { show, fake, setup } = await prepareShow(2);
  const engine = new ShowEngine({ adapter: fake, show, fixedSetup: setup });
  await engine.start();
  const configureTrack = fake.configureTrack.bind(fake);
  let failOnce = true;
  fake.configureTrack = async (name, options) => {
    const readback = await configureTrack(name, options);
    if (failOnce && name === 'ARR-Bus') {
      failOnce = false;
      return { ...readback, muted: !readback.muted };
    }
    return readback;
  };
  await drive(fake, () => engine.state === 'Holding');
  assert.notEqual(engine.currentEngine, null);
  assert.notEqual(engine.pendingTransition, null);
  assert.equal(engine.cache.current.songId, 'song-1');
  assert.equal(engine.snapshot().transitionError.code, 'transition.failed');
  assert.equal(
    engine.snapshot().transitionError.details.cause.code,
    'transition.readback',
  );
  assert.equal(
    engine.snapshot().transitionError.details.cause.details.track,
    'ARR-Bus',
  );
  assert.equal(fake.track('ARR-Bus').muted, true);
  assert.equal(fake.track('ARR-Bus').monitoringState, 'in');
  assert.equal(fake.track('ARR-Bus').inputRouting, 'No Input');
  assert.equal(fake.track('ARR-S1-Audio').muted, true);
  assert.equal(fake.track('ARR-S1-Audio').monitoringState, 'in');
  assert.equal(fake.track('ARR-S1-Audio').inputRouting, 'No Input');
  assert.equal([...fake.tracks.values()].filter(({ name }) => (
    name.startsWith('ARR-Loop-') || name.startsWith('ARR-Asset-')
  )).every(({ armed }) => armed === false), true);

  assert.equal(await engine.retryTransition(), 'Running');
  assert.equal(engine.cache.current.songId, 'song-2');
  await drive(fake, () => engine.state === 'Complete');
  assert.equal(engine.snapshot().transitionError, null);
});

test('fixed-pool re-record uses the declared same-lane scratch and rotates mutable slots', async () => {
  const { show, fake, setup } = await prepareShow(1, { rerecord: true });
  const engine = new ShowEngine({ adapter: fake, show, fixedSetup: setup });
  await engine.start();
  await drive(fake, () => fake.timeline.some(({ kind }) => kind === 'recordComplete'));
  const old = engine.currentEngine.bindings.loops.Lead['Lead A'];
  const pending = await engine.reRecordLast();
  assert.equal(pending.newTrack, old.track);
  assert.equal(setup.slotBanks.bySong['song-1'].rerecordSlots.some(({ laneId, slot }) => (
    laneId === pending.newAssignment.laneId && slot === pending.slot
  )), true);
  await drive(fake, () => engine.currentEngine.bindings.loops.Lead['Lead A'].slot !== old.slot);
  assert.equal((await fake.getSlot(old.track, old.slot)).hasClip, false);
  assert.equal((await fake.getSlot(pending.newTrack, pending.slot)).isPlaying, true);
});

test('fixed-pool re-record Cancel deletes scratch and relaunches the prior same-lane loop', async () => {
  const { show, fake, setup } = await prepareShow(1, { rerecord: true });
  const engine = new ShowEngine({ adapter: fake, show, fixedSetup: setup });
  await engine.start();
  await drive(fake, () => fake.timeline.some(({ kind }) => kind === 'recordComplete'));
  const previous = { ...engine.currentEngine.bindings.loops.Lead['Lead A'] };
  const pending = await engine.reRecordLast();
  await drive(fake, () => fake.slot(pending.newTrack, pending.slot).isRecording);
  assert.equal(await engine.cancelRecording(), true);
  assert.deepEqual(engine.currentEngine.bindings.loops.Lead['Lead A'], previous);
  assert.equal((await fake.getSlot(pending.newTrack, pending.slot)).hasClip, false);
  await drive(fake, () => fake.slot(previous.track, previous.slot).isPlaying);
  assert.equal((await fake.getSlot(previous.track, previous.slot)).isPlaying, true);
});

test('fixed-pool failed re-record rolls back to the prior same-lane loop', async () => {
  const { show, fake, setup } = await prepareShow(1, { rerecord: true });
  const engine = new ShowEngine({ adapter: fake, show, fixedSetup: setup });
  await engine.start();
  await drive(fake, () => fake.timeline.some(({ kind }) => kind === 'recordComplete'));
  const previous = { ...engine.currentEngine.bindings.loops.Lead['Lead A'] };
  const pending = await engine.reRecordLast();
  assert.equal(pending.newTrack, previous.track);
  await drive(fake, () => fake.slot(pending.newTrack, pending.slot).isRecording);

  // Model Live ending the replacement capture without promoting it to a
  // playing clip. The recovery tick must discard that scratch result and
  // restore the old assignment without borrowing another persistent lane.
  await fake.stopTrackNow(pending.newTrack);
  await drive(fake, () => engine.currentEngine.recovery.pendingRerecord === null);

  assert.deepEqual(engine.currentEngine.bindings.loops.Lead['Lead A'], previous);
  assert.equal((await fake.getSlot(pending.newTrack, pending.slot)).hasClip, false);
  await drive(fake, () => fake.slot(previous.track, previous.slot).isPlaying);
  assert.equal((await fake.getSlot(previous.track, previous.slot)).isPlaying, true);
  assert.equal(engine.hud.events.some(({ type }) => type === 'rerecordFailed'), true);
});

test('fixed-pool Hold, Continue, Skip, Cancel, and Panic stay on cached Rig lanes', async () => {
  const held = await prepareShow(1, { repeats: 2 });
  const heldEngine = new ShowEngine({
    adapter: held.fake,
    show: held.show,
    fixedSetup: held.setup,
  });
  await heldEngine.start();
  await drive(held.fake, () => heldEngine.currentEngine?.state === 'Running');
  await heldEngine.hold();
  await drive(held.fake, () => heldEngine.currentEngine.state === 'Holding');
  assert.equal(await heldEngine.continue(), 'Running');
  assert.equal(heldEngine.currentEngine.currentPartIndex, 1);
  await heldEngine.skip();
  assert.equal(heldEngine.state, 'Complete');

  const cancelled = await prepareShow(1, { rerecord: true });
  const cancelledEngine = new ShowEngine({
    adapter: cancelled.fake,
    show: cancelled.show,
    fixedSetup: cancelled.setup,
  });
  await cancelledEngine.start();
  const capture = cancelled.setup.slotBanks.bySong['song-1'].captureSlots[0];
  const captureTrack = cancelled.setup.bindingTable[capture.laneId].expectedName;
  await drive(cancelled.fake, () => cancelled.fake.slot(captureTrack, capture.slot).isRecording);
  assert.equal(cancelled.fake.track('ARR-S1-Audio').inputRouting, 'Ext. In');
  assert.equal(await cancelledEngine.cancelRecording(), true);
  assert.equal((await cancelled.fake.getSlot(captureTrack, capture.slot)).hasClip, false);
  assert.equal(cancelled.fake.track('ARR-S1-Audio').inputRouting, 'Ext. In');
  cancelled.fake.slot('ARR-L4-MIDI', 0).isPlaying = true;
  await cancelled.fake.arm('ARR-L4-MIDI', true);
  await cancelledEngine.panic();
  assert.equal(cancelled.fake.track('ARR-S1-Audio').inputRouting, 'Ext. In');
  assert.equal(cancelled.fake.track('ARR-S1-Audio').monitoringState, 'in');
  assert.equal([
    ...cancelledEngine.currentEngine.bindings.rig.loopLanes,
    ...cancelledEngine.currentEngine.bindings.rig.assetLanes,
  ].every(({ track }) => (
    cancelled.fake.track(track).armed === false
    && [...cancelled.fake.track(track).slots.values()].every((slot) => !slot.isPlaying)
  )), true);
});

test('a wait-for-Continue hold reports Holding, accepts Pause, and resumes back into the hold', async () => {
  const prepared = await prepareShow(2, { transition: { mode: 'wait' } });
  const engine = new ShowEngine({
    adapter: prepared.fake,
    show: prepared.show,
    fixedSetup: prepared.setup,
  });
  await engine.start();
  await drive(prepared.fake, () => engine.waiting === true);
  assert.equal(engine.state, 'Holding', 'wait-for-Continue must classify as Holding');
  assert.equal(engine.snapshot().state, 'Holding');

  assert.equal(await engine.pause(), 'Paused');
  assert.equal(prepared.fake.transport.isPlaying, false);
  assert.equal(await engine.resume(), 'Holding', 'Resume must return to the hold');
  assert.equal(engine.waiting, true);

  assert.equal(await engine.continue(), 'Running');
  await drive(prepared.fake, () => engine.waiting === true && engine.cache.next === null);
  assert.equal(engine.state, 'Holding', 'the final wait also classifies as Holding');
  await engine.continue();
  assert.equal(engine.state, 'Complete');
});

test('Panic is terminal from a wait-hold: transport stops and nothing relaunches', async () => {
  const prepared = await prepareShow(2, { transition: { mode: 'wait' } });
  const engine = new ShowEngine({
    adapter: prepared.fake,
    show: prepared.show,
    fixedSetup: prepared.setup,
  });
  await engine.start();
  await drive(prepared.fake, () => engine.waiting === true);
  // Simulate the held groove: a lane clip still playing through the wait.
  prepared.fake.slot('ARR-L1-Audio', 0).isPlaying = true;
  prepared.fake.transport.isPlaying = true;

  await engine.panic();
  assert.equal(engine.state, 'Complete');
  assert.equal(engine.waiting, false);
  assert.equal(prepared.fake.transport.isPlaying, false, 'Panic must stop the Live transport');
  const panicComplete = engine.hud.events.findLast((event) => event.type === 'showState');
  assert.equal(panicComplete.state, 'Complete');
  assert.equal(panicComplete.panicked, true);
  for (const { track } of [
    ...engine.currentEngine.bindings.rig.loopLanes,
    ...engine.currentEngine.bindings.rig.assetLanes,
  ]) {
    for (const slot of prepared.fake.track(track).slots.values()) {
      assert.equal(slot.isPlaying, false, `${track} slot still playing after Panic`);
    }
  }
  await drive(prepared.fake, () => true, { maxSteps: 8 });
  assert.equal(prepared.fake.transport.isPlaying, false, 'nothing may restart the transport');
  await assert.rejects(engine.continue(), (error) => error.code === 'show.continue_state');
  await assert.rejects(engine.pause(), (error) => error.code === 'show.pause_state');
});

test('Panic is terminal from a mid-song engine hold', async () => {
  const prepared = await prepareShow(1, { repeats: 2 });
  const engine = new ShowEngine({
    adapter: prepared.fake,
    show: prepared.show,
    fixedSetup: prepared.setup,
  });
  await engine.start();
  await drive(prepared.fake, () => engine.currentEngine?.state === 'Running');
  await engine.hold();
  await drive(prepared.fake, () => engine.currentEngine.state === 'Holding');
  await engine.panic();
  assert.equal(engine.state, 'Complete');
  assert.equal(engine.currentEngine.state, 'Panic');
  assert.equal(prepared.fake.transport.isPlaying, false);
});

test('Panic waits for in-flight bar-queue work so nothing lands after the stop', async () => {
  const prepared = await prepareShow(1);
  const engine = new ShowEngine({
    adapter: prepared.fake,
    show: prepared.show,
    fixedSetup: prepared.setup,
  });
  await engine.start();
  await drive(prepared.fake, () => engine.currentEngine?.state === 'Running');
  const song = engine.currentEngine;
  const gate = deferred();
  const lateLaunch = gate.promise.then(() => prepared.fake.fireSlot('ARR-L1-Audio', 0, { quantization: 'bar' }));
  song.queueTickWork.add(lateLaunch);
  const panicking = engine.panic();
  gate.resolve();
  await panicking;
  const slot = prepared.fake.slot('ARR-L1-Audio', 0);
  assert.equal(slot.isPlaying || slot.isTriggered, false, 'in-flight launch must not survive Panic');
  assert.equal(prepared.fake.transport.isPlaying, false);
});

test('captures are named "<loop alias> · take N" as soon as the clip exists', async () => {
  const prepared = await prepareShow(1);
  const engine = new ShowEngine({
    adapter: prepared.fake,
    show: prepared.show,
    fixedSetup: prepared.setup,
  });
  await engine.start();
  const capture = prepared.setup.slotBanks.bySong['song-1'].captureSlots[0];
  const track = prepared.setup.bindingTable[capture.laneId].expectedName;
  await drive(prepared.fake, () => (
    prepared.fake.timeline.some((event) => event.kind === 'recordComplete')
  ));
  await drive(prepared.fake, () => (
    prepared.fake.slot(track, capture.slot).name === 'Lead A · take 1'
  ), { maxSteps: 64 });
  assert.equal(prepared.fake.slot(track, capture.slot).name, 'Lead A · take 1');
});

test('the runtime refuses to record into a reserved Stop Button row', async () => {
  const prepared = await prepareShow(1);
  const engine = new ShowEngine({
    adapter: prepared.fake,
    show: prepared.show,
    fixedSetup: prepared.setup,
  });
  // Simulate a mis-bound bank: the capture assignment resolves onto the
  // lane's reserved Stop row.
  const bindings = engine.cache.current.bindings;
  const assignment = bindings.loops.Lead['Lead A'];
  const stopSlot = assignment.stopSlot;
  assert.equal(Number.isInteger(stopSlot), true, 'fixture must carry a stop row');
  assignment.slot = stopSlot;
  await engine.start();
  await drive(prepared.fake, () => (
    engine.currentEngine?.runtimeError?.code === 'slot.stop_button'
    || engine.currentEngine?.state === 'Complete'
  ), { maxSteps: 400 });
  assert.equal(engine.currentEngine.runtimeError?.code, 'slot.stop_button');
  const track = prepared.setup.bindingTable[assignment.laneId].expectedName;
  assert.equal(prepared.fake.slot(track, stopSlot).hasClip, false, 'stop row must stay empty');
});

test('rig provisioning orders Control and preparation tracks first and Loop lanes last', async () => {
  const prepared = await prepareShow(1, { printEnabled: true });
  const roleOf = Object.fromEntries(prepared.setup.plan.tracks
    .map(({ expectedName, role }) => [expectedName, role]));
  const names = (await prepared.fake.findTracks())
    .map(({ name }) => name)
    .filter((name) => roleOf[name]);
  assert.equal(roleOf[names[0]], 'Control', 'Control leads the rig');
  const roles = names.map((name) => roleOf[name]);
  const firstLoop = roles.indexOf('Loop');
  assert.notEqual(firstLoop, -1);
  assert.equal(
    roles.slice(firstLoop).every((role) => role === 'Loop'),
    true,
    `Loop lanes must be last, saw ${roles.join(',')}`,
  );
  const lastPreparation = Math.max(roles.indexOf('Source'), roles.indexOf('Asset'));
  assert.ok(lastPreparation < firstLoop, 'Sources and Assets precede the Loop lanes');
});

test('arming a capture selects its Source track so Push follows the instrument', async () => {
  const prepared = await prepareShow(1);
  const engine = new ShowEngine({
    adapter: prepared.fake,
    show: prepared.show,
    fixedSetup: prepared.setup,
  });
  await engine.start();
  await drive(prepared.fake, () => (
    prepared.fake.timeline.some((event) => event.kind === 'trackSelected')
  ));
  const selected = prepared.fake.timeline.find((event) => event.kind === 'trackSelected');
  const sourceTrack = engine.cache.current.bindings.sources.Lead.track;
  assert.equal(selected.track, sourceTrack);
  assert.equal(prepared.fake.selectedTrack, sourceTrack);
});

function laneSlotsPlaying(fake, track) {
  return [...fake.track(track).slots.values()].some((slot) => slot.isPlaying);
}

test('a wait-for-Continue hold sustains the performer loop and stops it on Continue', async () => {
  // The maintainer's F8R smoke (2026-09-01): the loop lanes were stopped at the final
  // boundary, so the song fell silent for the whole end-of-song wait. The
  // performer's loop must keep playing until they tap Continue.
  const prepared = await prepareShow(2, { transition: { mode: 'wait' } });
  const engine = new ShowEngine({
    adapter: prepared.fake,
    show: prepared.show,
    fixedSetup: prepared.setup,
  });
  await engine.start();
  await drive(prepared.fake, () => engine.waiting === true);
  const lane = 'ARR-L1-Audio';

  await prepared.fake.advanceBeats(8);
  assert.equal(engine.waiting, true, 'the show must still be waiting');
  assert.equal(
    laneSlotsPlaying(prepared.fake, lane),
    true,
    'the performer loop must keep playing through the end-of-song wait',
  );

  await engine.continue();
  // The stop rides the reserved Stop Button row, bar-quantized — the loop
  // exits on a bar, not mid-phrase (and stopTrackNow is not usable here:
  // the F9R gate proved Live will not report the lane stopped in time).
  const queued = prepared.fake.timeline.filter(({ kind, track }) => (
    kind === 'stopQueued' && track === lane
  ));
  assert.ok(queued.length > 0, 'Continue must queue the deferred stop');
  assert.equal(queued.every(({ beat, at }) => beat < at), true, 'the stop must be bar-quantized');
  await drive(prepared.fake, () => !laneSlotsPlaying(prepared.fake, lane), { maxSteps: 32 });
  assert.equal(laneSlotsPlaying(prepared.fake, lane), false, 'the loop must stop after Continue');
});

test('the final wait sustains the loop until Continue ends the show', async () => {
  const prepared = await prepareShow(1, { transition: { mode: 'wait' } });
  const engine = new ShowEngine({
    adapter: prepared.fake,
    show: prepared.show,
    fixedSetup: prepared.setup,
  });
  await engine.start();
  await drive(prepared.fake, () => engine.waiting === true);
  const lane = 'ARR-L1-Audio';

  await prepared.fake.advanceBeats(8);
  assert.equal(laneSlotsPlaying(prepared.fake, lane), true, 'the loop must sustain into the final wait');

  await engine.continue();
  assert.equal(engine.state, 'Complete');
  const queued = prepared.fake.timeline.filter(({ kind, track }) => (
    kind === 'stopQueued' && track === lane
  ));
  assert.ok(queued.length > 0, 'the show end must queue the deferred stop');
  await drive(prepared.fake, () => !laneSlotsPlaying(prepared.fake, lane), { maxSteps: 32 });
  assert.equal(laneSlotsPlaying(prepared.fake, lane), false, 'the show end must stop the loop');
});

test('an auto transition still stops the outgoing lanes at the final boundary', async () => {
  const prepared = await prepareShow(2);
  const engine = new ShowEngine({
    adapter: prepared.fake,
    show: prepared.show,
    fixedSetup: prepared.setup,
  });
  await engine.start();
  await drive(prepared.fake, () => engine.state === 'Complete');
  const queued = prepared.fake.timeline.filter(({ kind, track }) => (
    kind === 'stopQueued' && track === 'ARR-L1-Audio'
  ));
  assert.ok(queued.length > 0, 'auto transitions keep their prequeued boundary stop');
  assert.equal(queued.every(({ beat, at }) => beat < at), true, 'stops stay bar-quantized');
});

// H8 (2026-09-08). At the rig, Push did not follow to the Keys Source on Song 2
// of the Demo show, so the pads stayed dim and the keys take could not be
// played. The test above only ever inspected the FIRST trackSelected event, so
// a handover from one Source to a second had never been asserted in either
// direction. This one drives that exact Song and asserts the sequence.
async function prepareDemoSongTwo() {
  const show = sourceHandoffShow();
  const compiled = show.songs.map((song) => compileSong(song, { schemaVersion: 2, rig: show.rig }));
  assert.deepEqual(compiled.flatMap(({ errors }) => errors), []);
  const fake = new FakeLive({ tempo: 100, bulkTrackVolume: true });
  // MIDI Sources carry no instrument on FakeLive either, so they take no audio
  // output route - the same recipe the live gates use.
  const midiRoutes = Object.fromEntries(show.rig.sourceBank
    .filter(({ type }) => type === 'midi')
    .map(({ id }) => [id, { outputRouting: '' }]));
  const setup = await provisionRig(fake, show.rig, compiled, { printEnabled: false, routes: midiRoutes });
  fake.defineParam('ARR-Bus/Volume', { value: 1, min: 0, max: 1 });
  const song = show.songs[0];
  assert.equal(song.id, 'add-keys');
  return { fake, show: { ...show, songs: [song] }, setup };
}

test('capture focus follows from the audio Source to the MIDI Source inside one Song', async () => {
  const { fake, show, setup } = await prepareDemoSongTwo();
  const engine = new ShowEngine({ adapter: fake, show, fixedSetup: setup });
  await engine.start();
  const guitar = engine.currentEngine.bindings.sources.Guitar.track;
  const keys = engine.currentEngine.bindings.sources.Keys.track;
  assert.notEqual(guitar, keys);
  await drive(fake, () => engine.currentEngine?.state === 'Complete');
  const focused = fake.timeline
    .filter((event) => event.kind === 'trackSelected')
    .map((event) => event.track);
  assert.deepEqual(focused, [guitar, keys], 'focus must hand over, not stop at the first Source');
  assert.deepEqual(engine.currentEngine.scheduler.errors, []);
});

test('a capture focus that fails is reported, never swallowed', async () => {
  // The rig failure left no evidence because focusCaptureSource ended in
  // `.catch(() => {})`. Three candidate causes remain and none can be
  // separated, which is the cost of that catch. Whatever the cause, the next
  // occurrence must leave something behind.
  const { fake, show, setup } = await prepareDemoSongTwo();
  const originalSelect = fake.selectTrack.bind(fake);
  fake.selectTrack = async (track) => {
    // PF5: the rig failure's shape - a read-back with the ids Live returned.
    if (track.endsWith('MIDI')) {
      throw new AdapterError('track.select_readback', 'control surface reloading', {
        track, expected: 42, actual: 7,
      });
    }
    return originalSelect(track);
  };
  const engine = new ShowEngine({ adapter: fake, show, fixedSetup: setup });
  await engine.start();
  const keys = engine.currentEngine.bindings.sources.Keys.track;
  await drive(fake, () => engine.currentEngine?.state === 'Complete');
  const failures = engine.currentEngine.scheduler.errors
    .filter(({ code }) => code === 'scheduler.focus_failed');
  assert.equal(failures.length, 1, JSON.stringify(engine.currentEngine.scheduler.errors));
  assert.equal(failures[0].source, 'Keys');
  assert.equal(failures[0].track, keys);
  assert.match(failures[0].message, /control surface reloading/u);
  // PF5: H8 kept only the message, and the ids had to be inferred from the
  // Set file. The record and the event carry the code and the details.
  assert.equal(failures[0].code, 'scheduler.focus_failed');
  assert.equal(failures[0].cause, 'track.select_readback');
  assert.deepEqual(failures[0].details, { track: keys, expected: 42, actual: 7 });
  const told = engine.hud.events.find(({ type }) => type === 'focusFailed');
  assert.ok(told, 'the performer must be told Push did not follow');
  assert.equal(told.source, 'Keys');
  assert.equal(told.track, keys);
  assert.equal(told.cause, 'track.select_readback');
  assert.deepEqual(told.details, { track: keys, expected: 42, actual: 7 });
});

// S2c: two Songs with different sounds on the same MIDI Source. Each Song's
// chain is selected on the Rack, read back, before that Song starts: the
// first before the transport plays, the second before its first capture.
test('two Songs with different sounds on one MIDI Source select each chain before the Song starts', async () => {
  const songs = [fixedSong(1), fixedSong(3)].map((song, index) => ({
    ...song,
    id: `song-${index + 1}`,
    name: `Song ${index + 1}`,
    sources: [{ ...song.sources[0], sound: index === 0 ? 'Keys' : 'Pad' }],
  }));
  const show = normalizePlan({
    schemaVersion: 2,
    name: 'Sound Show',
    rig: planRigFromProfile(STANDARD_RIG_PROFILE),
    songs,
  });
  const compiled = show.songs.map((song) => compileSong(song, { schemaVersion: 2, rig: show.rig }));
  assert.deepEqual(compiled.map(({ errors }) => errors), [[], []]);
  const fake = new FakeLive({ tempo: 100, bulkTrackVolume: true });
  const setup = await provisionRig(fake, show.rig, compiled, { routes: PREPARED_SOURCE_ROUTES });
  const slot = compiled[0].assetBindings.Bed;
  await fake.createAssetSlot('Prepared Bed', {
    track: 'ARR-A1',
    slot: slot.slot,
    filePath: '/fixtures/prepared-bed.wav',
  });
  fake.defineParam('ARR-Bus/Volume', { value: 1, min: 0, max: 1 });
  fake.defineInstrumentRack('ARR-S1-MIDI', { chains: ['Keys', 'Pad'] });

  const engine = new ShowEngine({ adapter: fake, show, fixedSetup: setup });
  await engine.start();
  await drive(fake, () => engine.state === 'Complete');

  const writes = fake.timeline.filter(({ kind }) => kind === 'rackChain');
  assert.deepEqual(
    writes.map(({ track, chain, muted }) => ({ track, chain, muted })),
    [
      { track: 'ARR-S1-MIDI', chain: 'Keys', muted: [false, true] },
      { track: 'ARR-S1-MIDI', chain: 'Pad', muted: [true, false] },
    ],
  );
  const play = fake.timeline.findIndex(({ kind }) => kind === 'transportPlay');
  assert.ok(fake.timeline.indexOf(writes[0]) < play, 'Keys is selected before the transport plays');
  const captures = fake.timeline.filter(({ kind }) => kind === 'recordStart');
  assert.equal(captures.length, 2);
  assert.ok(
    fake.timeline.indexOf(writes[1]) < fake.timeline.indexOf(captures[1]),
    'Pad is selected before the second Song captures',
  );
  assert.deepEqual(fake.audibleChains('ARR-S1-MIDI'), ['Pad'], 'the second Song sounds Pad alone');
  assert.equal((await fake.rackChains('ARR-S1-MIDI')).selector.value, 0);
  assert.equal(engine.snapshot().metrics.songs.every(({ errors }) => errors.length === 0), true);
});

// S2d: a key per Song, overridable per Part. The Song's key is written to the
// Set at the transition, before the transport plays; a Part override is a
// scheduled write at that Part's boundary, before the Part's first action
// lands; a Part after it returns to the Song's key at its own boundary.
test('a Song key is set before play and a Part override at the Part boundary before its first action', async () => {
  const base = fixedSong(1);
  const song = {
    ...base,
    key: { root: 'A', scale: 'Minor Pentatonic' },
    parts: [
      base.parts[0],
      {
        id: 'bridge',
        name: 'Bridge',
        bars: 2,
        key: { root: 'D', scale: 'Dorian' },
        actions: [
          { id: 'level', type: 'setParam', bar: 1, target: 'Song Volume', value: 0.5, warningBars: 1 },
        ],
      },
      { id: 'outro', name: 'Outro', bars: 2, actions: [] },
    ],
    arrangement: [{ partId: 'cycle', repeats: 1 }, { partId: 'bridge', repeats: 1 }, { partId: 'outro', repeats: 1 }],
  };
  const show = normalizePlan({
    schemaVersion: 2,
    name: 'Key Show',
    rig: planRigFromProfile(STANDARD_RIG_PROFILE),
    songs: [song],
  });
  const compiled = show.songs.map((entry) => compileSong(entry, { schemaVersion: 2, rig: show.rig }));
  assert.deepEqual(compiled.map(({ errors }) => errors), [[]]);
  const fake = new FakeLive({ tempo: 100, bulkTrackVolume: true });
  const setup = await provisionRig(fake, show.rig, compiled, { routes: PREPARED_SOURCE_ROUTES });
  const slot = compiled[0].assetBindings.Bed;
  await fake.createAssetSlot('Prepared Bed', {
    track: 'ARR-A1',
    slot: slot.slot,
    filePath: '/fixtures/prepared-bed.wav',
  });
  fake.defineParam('ARR-Bus/Volume', { value: 1, min: 0, max: 1 });

  const engine = new ShowEngine({ adapter: fake, show, fixedSetup: setup });
  await engine.start();
  await drive(fake, () => engine.state === 'Complete');

  const writes = fake.timeline.filter(({ kind }) => kind === 'setScale');
  assert.deepEqual(
    writes.map(({ rootNote, scale }) => ({ rootNote, scale })),
    [
      { rootNote: 9, scale: 'Minor Pentatonic' },
      { rootNote: 2, scale: 'Dorian' },
      { rootNote: 9, scale: 'Minor Pentatonic' },
    ],
  );
  const play = fake.timeline.findIndex(({ kind }) => kind === 'transportPlay');
  assert.ok(fake.timeline.indexOf(writes[0]) < play, 'the Song key is set before the transport plays');
  const barBeats = 4;
  const bridgeStart = compiled[0].parts[1].startBar * barBeats;
  assert.ok(writes[1].beat >= bridgeStart && writes[1].beat < bridgeStart + 1, `override at the boundary: ${writes[1].beat}`);
  // The Part's own write, not the outgoing fade ramp passing through 0.5.
  const level = fake.timeline.find(({ kind, value, beat }) => (
    kind === 'param' && value === 0.5 && beat >= bridgeStart
  ));
  assert.ok(level, 'the Part\'s first action landed');
  assert.ok(fake.timeline.indexOf(writes[1]) < fake.timeline.indexOf(level), 'the override lands before the Part\'s first action');
  const outroStart = compiled[0].parts[2].startBar * barBeats;
  assert.ok(writes[2].beat >= outroStart && writes[2].beat < outroStart + 1, `return at the boundary: ${writes[2].beat}`);
  assert.deepEqual([(await fake.getSetScale()).root, (await fake.getSetScale()).scale], ['A', 'Minor Pentatonic']);
  assert.equal(engine.snapshot().metrics.songs.every(({ errors }) => errors.length === 0), true);
});

// K4: the show hands its saved-Set reader to the transition, which compares a
// recalled variation's macros with the saved values through it.
test('ShowEngine passes its saved-variations reader to the transition coordinator', async () => {
  const { show, fake, setup } = await prepareShow(1);
  const savedVariations = async () => new Map();
  const engine = new ShowEngine({ adapter: fake, show, fixedSetup: setup, savedVariations });
  assert.equal(engine.transition.savedVariations, savedVariations);
});
