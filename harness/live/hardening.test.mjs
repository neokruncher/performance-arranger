import assert from 'node:assert/strict';
import {
  access,
  mkdir,
  readFile,
  stat,
  writeFile,
} from 'node:fs/promises';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import test from 'node:test';
import { compileSong } from '../../core/compile/compile.js';
import { serializePlan } from '../../core/model/normalize.js';
import { createFixedRuntimeBindings } from '../../core/sched/reconcile.js';
import { MonitorController } from '../../core/sched/monitor.js';
import {
  BINDING_STATUS,
  confirmRepair,
  createBinding,
  resolveBinding,
} from '../../core/setup/binding.js';
import { preflightSong } from '../../core/setup/preflight.js';
import { provisionRig } from '../../core/setup/provision.js';
import { BRIDGE_BUILD, SERVER_BUILD, SHELL_BUILD } from '../../device/src/builds.js';
import {
  generateHardeningShow,
  showLaneSummary,
} from '../../tools/gen-show.mjs';
import { SHOW_PRINT_TRACK, recordMainPeak } from './main-print.mjs';
import { PERSISTENCE_TEST_SET, REPO_ROOT } from './config.mjs';
import {
  createFreshPersistenceCopy,
  ensureLiveReady,
  loadArranger,
  reloadArranger,
  renameHarnessTrack,
  resetHarnessSet,
} from './live.mjs';
import {
  openHudEventStream,
  startProcessSampler,
  summarizeProcessSamples,
  summarizeSchedulerMetrics,
  writeRehearsalLog,
} from './metrics.mjs';
import { sendObserverCommand } from './observer-command.mjs';
import { liveIsRunning, maxIsRunning } from './process.mjs';
import {
  discardHarnessChangesAndReopen,
} from './quit-live.mjs';
import { quitVerifiedMax } from './quit-max.mjs';
import { RealLiveAdapter } from './real-live-adapter.mjs';
import {
  TimingBudgetError,
  assertTimingBudget,
  classifyLiveGateFailure,
  recordLiveGateOutcome,
} from './live-gate-outcome.mjs';
import { savePersistenceScratchSet } from './save-scratch-set.mjs';
import {
  RUNTIME_HANDOFF,
  removeStaleRuntimeHandoff,
  requestRuntime,
  shutdownShellRuntime,
  waitForHealthyRuntime,
  waitForRuntimeHandoff,
} from './shell-runtime.mjs';
import { STAGING_MODES, stageAuthorized } from './staging.mjs';
import { waveFile } from './wave-file.mjs';

const TEST_DEVICE = path.join(REPO_ROOT, 'device', 'build', 'Arranger-test.amxd');
const TEST_BUNDLE = path.join(REPO_ROOT, 'device', 'build', 'arranger.test.bundle.mjs');
const REHEARSAL_LOG = path.join(REPO_ROOT, 'harness', 'out', 'u8-rehearsal.json');
const ASSET_FILE = path.join(REPO_ROOT, 'harness', 'out', 'u8-bed.wav');
const NARROW = process.env.ARRANGER_U8_NARROW === '1';
const requestedSongCount = Number(process.env.ARRANGER_U8_SONG_COUNT);
const SHOW_OPTIONS = Number.isInteger(requestedSongCount) && requestedSongCount > 0
  ? { songCount: requestedSongCount }
  : NARROW ? { songCount: 2 } : {};
const TEST_TIMEOUT_MS = NARROW
  ? Math.max(240_000, (SHOW_OPTIONS.songCount ?? 2) * 75_000)
  : 600_000;
const ACTIVATION_BUDGET_MS = 15_000;
const TRANSITION_BUDGET_MS = 1_000;
const SCHEDULER_P95_BUDGET_MS = 5;
const ASSET_DISCOVERY_BUDGET_MS = 2_000;
const TRANSPORT_CLOCK_SAMPLE_MS = 500;
const TRANSPORT_CLOCK_PROBE_MS = 40_000;
const HARNESS_AUDIO_INPUT = '3-Audio';
const SIGNAL_FLOOR = 0.002;

function delay(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

async function waitForComplete(record, timeoutMs = NARROW ? 120_000 : 360_000) {
  const configuredTimeout = Number(process.env.ARRANGER_U8_WAIT_TIMEOUT_MS);
  if (Number.isFinite(configuredTimeout) && configuredTimeout > 0) timeoutMs = configuredTimeout;
  const startedAt = Date.now();
  const deadline = Date.now() + timeoutMs;
  const continuedSongs = new Set();
  const songProgress = [];
  const clockSamples = [];
  let nextClockSampleAt = 0;
  let performanceState;
  while (Date.now() < deadline) {
    const response = await requestRuntime(record, { route: '/state', timeoutMs: 30_000 });
    assert.equal(response.status, 200);
    const observedAtUnixMs = Date.now();
    performanceState = response.body.state.performance;
    if (observedAtUnixMs >= nextClockSampleAt) {
      clockSamples.push({
        observedAtUnixMs,
        beats: Number(response.body.state.transport?.values?.[0]),
        songId: performanceState.songId,
      });
      nextClockSampleAt = observedAtUnixMs + TRANSPORT_CLOCK_SAMPLE_MS;
    }
    if (songProgress.at(-1)?.songId !== performanceState.songId) {
      songProgress.push({
        songId: performanceState.songId,
        elapsedMs: Date.now() - startedAt,
        transportBeats: Number(response.body.state.transport?.values?.[0]),
        snapshotBytes: Buffer.byteLength(JSON.stringify(performanceState)),
      });
    }
    if (performanceState.state === 'Complete') {
      return { performanceState, continuedSongs, songProgress, clockSamples };
    }
    if (performanceState.transitionError) {
      throw new Error(`hardening transition failed: ${JSON.stringify(performanceState.transitionError)}`);
    }
    if (performanceState.runtimeError) {
      throw new Error(`hardening runtime failed: ${JSON.stringify(performanceState.runtimeError)}`);
    }
    if (performanceState.status === 'error') {
      throw new Error(`hardening performance failed: ${JSON.stringify(performanceState.error)}`);
    }
    if (
      // C11 F2: wait-for-Continue holds now classify as Holding.
      ['Holding', 'Transitioning'].includes(performanceState.state)
      && performanceState.waiting
      && !continuedSongs.has(performanceState.songId)
    ) {
      const continued = await requestRuntime(record, {
        method: 'POST',
        route: '/control',
        body: { control: 'continue' },
        // Continue performs the exact fixed-pool transition before returning
        // its accepted result. A loaded Live Set can legitimately need more
        // than the generic five-second HTTP read timeout to finish read-backs.
        timeoutMs: 30_000,
      });
      assert.equal(continued.status, 202, JSON.stringify(continued.body));
      continuedSongs.add(performanceState.songId);
    }
    await delay(100);
  }
  const error = new TimingBudgetError(`U8 hardening performance did not complete: ${JSON.stringify({
    state: performanceState?.state,
    songId: performanceState?.songId,
    nextSongId: performanceState?.nextSongId,
    waiting: performanceState?.waiting,
    songState: performanceState?.songState,
    finalizationPhase: performanceState?.finalizationPhase,
    transitionFinishPhase: performanceState?.transitionFinishPhase,
    runtimeError: performanceState?.runtimeError,
    transitionError: performanceState?.transitionError,
    songProgress,
  })}`);
  error.clockSamples = clockSamples;
  throw error;
}

function summarizeTransportClock(runtimeSamples, observerSamples) {
  const liveSamples = observerSamples.filter(({ isPlaying, songTimeBeats }) => (
    isPlaying && Number.isFinite(songTimeBeats)
  ));
  const pairs = runtimeSamples.filter(({ beats }) => Number.isFinite(beats)).map((runtime) => {
    const observer = liveSamples.reduce((nearest, sample) => (
      !nearest
      || Math.abs(sample.observedAtUnixMs - runtime.observedAtUnixMs)
        < Math.abs(nearest.observedAtUnixMs - runtime.observedAtUnixMs)
        ? sample
        : nearest
    ), null);
    return observer ? {
      observedAtUnixMs: runtime.observedAtUnixMs,
      songId: runtime.songId,
      runtimeBeats: runtime.beats,
      observerBeats: observer.songTimeBeats,
      wallDeltaMs: Math.abs(observer.observedAtUnixMs - runtime.observedAtUnixMs),
      lagBeats: observer.songTimeBeats - runtime.beats,
    } : null;
  }).filter((pair) => pair && pair.wallDeltaMs <= 300);
  const lags = pairs.map(({ lagBeats }) => lagBeats);
  return {
    pairCount: pairs.length,
    first: pairs[0] ?? null,
    last: pairs.at(-1) ?? null,
    maximumAbsoluteLagBeats: lags.length ? Math.max(...lags.map(Math.abs)) : null,
    observer: liveSamples.length ? {
      first: liveSamples[0],
      last: liveSamples.at(-1),
    } : null,
  };
}

async function waitForRestoredPlan(record, expectedPlan, timeoutMs = 10_000) {
  const expected = serializePlan(expectedPlan);
  const deadline = Date.now() + timeoutMs;
  let observed;
  while (Date.now() < deadline) {
    const response = await requestRuntime(record, { route: '/plan' });
    assert.equal(response.status, 200);
    observed = serializePlan(response.body.plan);
    if (observed === expected) return response.body.plan;
    await delay(100);
  }
  assert.equal(observed, expected, 'runtime did not restore the persisted plan before the deadline');
  return expectedPlan;
}

function bindingFor(tracks, expectedName) {
  const track = tracks.find(({ name }) => name === expectedName);
  assert.ok(track, `missing binding witness track: ${expectedName}`);
  return createBinding({
    alias: expectedName,
    expectedName,
    lastIndex: track.index,
    type: track.type,
  });
}

function roundedDurations(durations) {
  return Object.fromEntries(Object.entries(durations).map(([key, value]) => [
    key,
    Math.round(value * 1_000) / 1_000,
  ]));
}

function assertAudible(peak, label) {
  assert.ok(peak > SIGNAL_FLOOR, `${label} lacked a downstream Main signal: peak=${peak}`);
}

function assetDescriptors(adapter, preparedAssets, setup) {
  return Promise.all([...preparedAssets.values()].map(async (reservation) => {
    const track = setup.bindingTable[reservation.laneId].expectedName;
    const slot = await adapter.getSlot(track, reservation.slot);
    return {
      preparedId: reservation.preparedId,
      name: slot.name,
      filePath: slot.filePath,
      hasClip: slot.hasClip,
    };
  }));
}

test('U8 hardens the completed generated release candidate', {
  timeout: TEST_TIMEOUT_MS,
}, async (context) => {
  let show = generateHardeningShow({
    ...SHOW_OPTIONS,
    assetFileIdentity: ASSET_FILE,
    audioCaptureInputRouting: HARNESS_AUDIO_INPUT,
  });
  const laneSummary = showLaneSummary(show);
  let compiled = show.songs.map((song) => compileSong(song, { schemaVersion: 2, rig: show.rig }));
  assert.equal(compiled.every(({ errors }) => errors.length === 0), true);
  if (!NARROW) {
    assert.deepEqual(laneSummary, {
      songCount: 10,
      sourceDeclarations: 25,
      loopDeclarations: 35,
      assetDeclarations: 30,
      physicalLoopLanes: 12,
      physicalAssetLanes: 8,
      physicalSourceTracks: 12,
      physicalTrackCount: 35,
      peakLoopDemand: { audio: 2, midi: 2 },
      fitsRig: true,
    });
  }

  let adapter;
  let eventStream;
  let observerBuild;
  let processSampler;
  let record;
  let staging;
  let tempoSamplerPromise;
  let primaryError;
  const durationsMs = {};
  let hudEvents = [];
  let processSamples = [];

  try {
    assert.equal(await liveIsRunning(), false, 'U8 Set-load metric requires stopped Live');
    assert.equal(await maxIsRunning(), false, 'U8 Set-load metric requires stopped bundled Max');
    await createFreshPersistenceCopy();
    const testDeviceBytes = await readFile(TEST_DEVICE);
    for (const marker of [SHELL_BUILD, SERVER_BUILD, BRIDGE_BUILD, '/cmd']) {
      assert.equal(testDeviceBytes.includes(Buffer.from(marker)), true, `harness device lacks ${marker}`);
    }

    processSampler = startProcessSampler({ intervalMs: 500 });
    let startedAt = performance.now();
    const ready = await ensureLiveReady(PERSISTENCE_TEST_SET);
    durationsMs.setLoad = performance.now() - startedAt;
    observerBuild = ready.heartbeatBuild;
    staging = await stageAuthorized({
      mode: STAGING_MODES.DEVELOPMENT_TEST,
      expectedSetPath: PERSISTENCE_TEST_SET,
    });
    const baseline = await sendObserverCommand('dump', {}, PERSISTENCE_TEST_SET);
    assert.equal(baseline.setPath, PERSISTENCE_TEST_SET);
    assert.deepEqual(baseline.song.tracks.filter(({ name }) => name.startsWith('ARR-')), []);
    assert.ok(
      baseline.song.tracks.some(({ name, hasAudioInput }) => (
        name === HARNESS_AUDIO_INPUT && hasAudioInput === true
      )),
      `harness audio input track is missing: ${HARNESS_AUDIO_INPUT}`,
    );
    const baselineTrackCount = baseline.song.tracks.length;

    const loadedAt = Date.now();
    startedAt = performance.now();
    await loadArranger(PERSISTENCE_TEST_SET);
    record = await waitForRuntimeHandoff({ notBeforeUnixMs: loadedAt });
    const runtime = await waitForHealthyRuntime(record, 60_000);
    durationsMs.deviceLoad = performance.now() - startedAt;
    assert.equal(runtime.harnessCommands, true);
    assert.equal(runtime.bridge.values[0], BRIDGE_BUILD);
    adapter = new RealLiveAdapter(record);
    await adapter.stop();
    await adapter.setSongTime(0);

    await mkdir(path.dirname(ASSET_FILE), { recursive: true });
    await writeFile(ASSET_FILE, waveFile({
      frequency: 82.41, seconds: 2, amplitude: 0.18, sampleScale: 24_000,
    }), 'binary');
    assert.ok((await stat(ASSET_FILE)).size > 44);
    const sourceRoutes = Object.fromEntries(show.rig.sourceBank
      .filter(({ type }) => type === 'midi')
      .map(({ id }) => [id, { outputRouting: '' }]));
    const setup = await provisionRig(adapter, show.rig, compiled, {
      mode: 'Idle',
      printEnabled: true,
      routes: {
        ...sourceRoutes,
        'show-print': { inputRouting: 'Resampling' },
      },
    });
    assert.equal(setup.plan.tracks.length, 35);
    assert.equal(
      setup.plan.requiredScenes,
      Math.max(show.songs.length * 4, show.rig.assetStopSlot + 1),
    );
    for (const source of setup.plan.tracks.filter(({ role, type }) => (
      role === 'Source' && type === 'midi'
    ))) {
      const stockDevice = await adapter.ensureStockDevice(source.expectedName, 'Operator');
      assert.equal(stockDevice.classDisplayName, 'Operator');
    }
    const preparedAssets = new Map();
    for (const entry of compiled) {
      for (const reservation of Object.values(entry.assetBindings)) {
        const previous = preparedAssets.get(reservation.preparedId);
        if (previous) {
          assert.equal(previous.label, reservation.label);
          assert.equal(previous.fileIdentity, reservation.fileIdentity);
        } else preparedAssets.set(reservation.preparedId, reservation);
      }
    }
    for (const reservation of preparedAssets.values()) {
      const track = setup.bindingTable[reservation.laneId].expectedName;
      const clip = await adapter.createAudioClip(track, reservation.slot, {
        filePath: ASSET_FILE,
        looping: true,
        name: reservation.label,
      });
      assert.equal(clip.hasClip, true);
      assert.equal(clip.looping, true);
    }

    const written = await requestRuntime(record, {
      method: 'PUT',
      route: '/plan',
      body: show,
      timeoutMs: 30_000,
    });
    assert.equal(written.status, 200, JSON.stringify(written.body));
    eventStream = openHudEventStream(record);
    assert.equal((await eventStream.ready).build, SERVER_BUILD);

    startedAt = performance.now();
    const discovered = await requestRuntime(record, {
      method: 'POST', route: '/editor/assets/refresh', timeoutMs: 30_000,
    });
    durationsMs.assetDiscovery = performance.now() - startedAt;
    assert.equal(discovered.status, 200, JSON.stringify(discovered.body));
    assert.equal(discovered.body.inventory.catalogue.entries.length, preparedAssets.size);
    assert.deepEqual(discovered.body.inventory.issues, []);
    assertTimingBudget(
      durationsMs.assetDiscovery <= ASSET_DISCOVERY_BUDGET_MS,
      `Asset discovery exceeded ${ASSET_DISCOVERY_BUDGET_MS} ms`,
    );

    startedAt = performance.now();
    const preflight = await requestRuntime(record, {
      method: 'POST',
      route: '/preflight',
      timeoutMs: 120_000,
    });
    durationsMs.activationRequest = performance.now() - startedAt;
    assert.equal(preflight.status, 200, JSON.stringify(preflight.body));
    const activationMs = preflight.body.result.metrics.activationMs;
    assertTimingBudget(
      activationMs <= ACTIVATION_BUDGET_MS,
      `activation took ${activationMs} ms`,
      { actualMs: activationMs, budgetMs: ACTIVATION_BUDGET_MS },
    );
    const tracksAfterPreflight = await adapter.findTracks();
    // The pool's size comes from the profile the show was generated against,
    // never a literal: S2a grew the pool by two and updated two of the three
    // counts here, and the third (+28, from R7's 27-track pool) failed the
    // first ten-song run on Series 2 code, on 2026-09-09, after the whole
    // performance had passed.
    const poolTrackCount = laneSummary.physicalTrackCount;
    assert.equal(tracksAfterPreflight.length, baselineTrackCount + poolTrackCount);

    const preparedBeforeEmptyReset = await assetDescriptors(adapter, preparedAssets, setup);
    const emptyReset = await requestRuntime(record, {
      method: 'POST', route: '/reset-song', body: { songId: show.songs[0].id },
    });
    assert.equal(emptyReset.status, 200);
    assert.deepEqual(emptyReset.body.result.deleted, []);
    assert.deepEqual(
      await assetDescriptors(adapter, preparedAssets, setup),
      preparedBeforeEmptyReset,
    );
    const repreflight = await requestRuntime(record, {
      method: 'POST', route: '/preflight', timeoutMs: 120_000,
    });
    assert.equal(repreflight.status, 200, JSON.stringify(repreflight.body));

    const generatedBindings = createFixedRuntimeBindings(compiled[0], {
      songBank: setup.slotBanks.bySong[compiled[0].song.id],
      bindingTable: setup.bindingTable,
      rigPlan: setup.plan,
    });
    const sourceByType = Object.fromEntries(compiled[0].song.sources.map((source) => (
      [source.type, source.alias]
    )));
    const audioLoop = Object.values(generatedBindings.loops[sourceByType.audio])[0];
    const midiLoop = Object.values(generatedBindings.loops[sourceByType.midi])[0];
    const audioSource = generatedBindings.sources[sourceByType.audio];
    const midiSource = generatedBindings.sources[sourceByType.midi];
    const songBus = generatedBindings.rig.songBus.track;
    const preparedAsset = generatedBindings.assets['Prepared Pad'];
    await adapter.createAudioClip(audioLoop.track, audioLoop.slot, {
      filePath: ASSET_FILE,
      looping: true,
      name: 'U8 generated audio Loop witness',
    });
    await adapter.createMidiClip(midiLoop.track, midiLoop.slot, {
      lengthBeats: 4,
      name: 'U8 generated MIDI Loop witness',
    });
    await adapter.addMidiNotes(midiLoop.track, midiLoop.slot, [{
      pitch: 60,
      startTime: 0,
      duration: 3.75,
      velocity: 110,
    }]);
    for (const source of [audioSource, midiSource]) {
      const gated = await adapter.setInputGate(source.track, {
        enabled: false,
        captureInputRouting: source.captureInputRouting,
        captureInputSubRouting: source.captureInputSubRouting,
        idleInputRouting: source.idleInputRouting,
      });
      assert.equal(gated.enabled, false);
      assert.equal(gated.inputRouting, 'No Input');
      assert.equal(gated.monitoringState, 'in');
      await adapter.configureTrack(source.track, { outputRouting: songBus, muted: false });
    }
    await adapter.configureTrack(songBus, {
      inputRouting: 'No Input', monitorState: 'in', muted: false,
    });
    for (const [loop, source] of [[audioLoop, audioSource], [midiLoop, midiSource]]) {
      await adapter.configureTrack(loop.track, {
        outputRouting: source.track,
        monitorState: 'off',
        muted: false,
      });
      assert.equal((await adapter.inspectTrack(loop.track)).outputRouting, source.track);
      assert.equal((await adapter.inspectTrack(source.track)).outputRouting, songBus);
    }
    await adapter.configureTrack(preparedAsset.track, {
      outputRouting: songBus,
      monitorState: 'off',
      muted: false,
    });
    assert.equal((await adapter.inspectTrack(preparedAsset.track)).outputRouting, songBus);
    assert.match((await adapter.inspectTrack(songBus)).outputRouting, /Main/u);

    await adapter.stop();
    await adapter.setSongTime(0);
    let printSlot = Math.max(show.songs.length, setup.plan.requiredScenes - 3);
    while ((await adapter.getSlot(SHOW_PRINT_TRACK, printSlot)).hasClip) printSlot += 1;
    const downstreamPeaks = {};
    for (const [kind, witness] of [
      ['audioLoop', audioLoop],
      ['midiLoop', midiLoop],
      ['asset', preparedAsset],
    ]) {
      await adapter.fireSlot(witness.track, witness.slot, { quantization: 'bar' });
      await adapter.play();
      await adapter.waitForSlot(witness.track, witness.slot, (slot) => slot.isPlaying, {
        timeoutMs: 10_000,
      });
      downstreamPeaks[kind] = await recordMainPeak(adapter, printSlot++);
      assertAudible(downstreamPeaks[kind], `${kind} -> Song Bus -> Main`);
      await adapter.queueStopTrack(witness.track, witness.stopSlot, { quantization: 'bar' });
      await adapter.waitForSlot(
        witness.track,
        witness.slot,
        (slot) => !slot.isPlaying && !slot.isTriggered && !slot.isRecording,
        { timeoutMs: 10_000 },
      );
    }
    await adapter.deleteClip(audioLoop.track, audioLoop.slot);
    await adapter.deleteClip(midiLoop.track, midiLoop.slot);
    await adapter.stop();
    await adapter.setSongTime(0);

    const sharedIndex = compiled.findIndex((entry) => {
      const ids = entry.song.sources.map(({ sourceBankId }) => sourceBankId);
      return new Set(ids).size < ids.length;
    });
    assert.ok(sharedIndex >= 0, 'generated Show lacks a shared Source Bank case');
    const sharedBindings = createFixedRuntimeBindings(compiled[sharedIndex], {
      songBank: setup.slotBanks.bySong[compiled[sharedIndex].song.id],
      bindingTable: setup.bindingTable,
      rigPlan: setup.plan,
    });
    const sharedSources = Object.entries(sharedBindings.sources).find(([alias, source], index, all) => (
      all.some(([otherAlias, other]) => (
        alias !== otherAlias && source.sourceBankId === other.sourceBankId
      ))
    ));
    assert.ok(sharedSources, 'generated Show lacks two logical Sources on one bank');
    const [sharedFirst, sharedDescriptor] = sharedSources;
    const sharedSecond = Object.keys(sharedBindings.sources).find((alias) => (
      alias !== sharedFirst
      && sharedBindings.sources[alias].sourceBankId === sharedDescriptor.sourceBankId
    ));
    const monitor = new MonitorController({
      adapter,
      sourceInputs: sharedBindings.sources,
    });
    assert.equal((await monitor.set(sharedFirst, true)).inputEnabled, true);
    assert.equal((await monitor.set(sharedSecond, true)).inputEnabled, true);
    assert.equal((await monitor.set(sharedFirst, false)).inputEnabled, true);
    const sharedOff = await monitor.set(sharedSecond, false);
    assert.equal(sharedOff.inputEnabled, false);
    assert.equal(sharedOff.inputRouting, 'No Input');
    assert.equal(sharedOff.monitoringState, 'in');

    const renamedReservation = compiled[0].assetBindings['Prepared Main'];
    const renamedAssetTrack = setup.bindingTable[renamedReservation.laneId].expectedName;
    const renamedAssetLabel = `${renamedReservation.label} Renamed`;
    await adapter.setClipName(renamedAssetTrack, renamedReservation.slot, renamedAssetLabel);
    const renamedInventory = await requestRuntime(record, {
      method: 'POST', route: '/editor/assets/refresh', timeoutMs: 30_000,
    });
    assert.equal(renamedInventory.status, 200, JSON.stringify(renamedInventory.body));
    assert.deepEqual(renamedInventory.body.inventory.issues, []);
    assert.equal(
      renamedInventory.body.inventory.references[compiled[0].song.id]['Prepared Main'].resolvedLabel,
      renamedAssetLabel,
    );
    const renamedPreflight = await requestRuntime(record, {
      method: 'POST', route: '/preflight', timeoutMs: 120_000,
    });
    assert.equal(renamedPreflight.status, 200, JSON.stringify(renamedPreflight.body));

    const movedReservation = compiled[0].assetBindings['Prepared Intro'];
    const movedAssetTrack = setup.bindingTable[movedReservation.laneId].expectedName;
    const movedSlot = 2;
    const movedPreparedId = `${movedReservation.laneId}:${movedSlot}`;
    const movedLabel = `${movedReservation.label} Moved`;
    await adapter.deleteClip(movedAssetTrack, movedReservation.slot);
    await adapter.createAudioClip(movedAssetTrack, movedSlot, {
      filePath: ASSET_FILE,
      looping: true,
      name: movedLabel,
    });
    const staleInventory = await requestRuntime(record, {
      method: 'POST', route: '/editor/assets/refresh', timeoutMs: 30_000,
    });
    assert.equal(staleInventory.status, 200, JSON.stringify(staleInventory.body));
    assert.equal(
      staleInventory.body.inventory.issues.some(({ code }) => code === 'asset.missing'),
      true,
    );
    const stalePreflight = await requestRuntime(record, {
      method: 'POST', route: '/preflight', timeoutMs: 120_000,
    });
    assert.equal(stalePreflight.status, 422, JSON.stringify(stalePreflight.body));
    for (const song of show.songs) {
      for (const asset of song.assets.filter(({ preparedId }) => (
        preparedId === movedReservation.preparedId
      ))) {
        const remapped = await requestRuntime(record, {
          method: 'POST',
          route: '/editor/command',
          body: { command: {
            type: 'setAssetAssignment',
            songId: song.id,
            asset: asset.alias,
            laneId: movedReservation.laneId,
            slot: movedSlot,
            preparedId: movedPreparedId,
            label: movedLabel,
            fileIdentity: ASSET_FILE,
          } },
        });
        assert.equal(remapped.status, 200, JSON.stringify(remapped.body));
        show = remapped.body.editor.plan;
      }
    }
    compiled = show.songs.map((song) => compileSong(song, {
      schemaVersion: 2,
      rig: show.rig,
    }));
    assert.equal(compiled.every(({ errors }) => errors.length === 0), true);
    preparedAssets.delete(movedReservation.preparedId);
    preparedAssets.set(movedPreparedId, {
      ...movedReservation,
      preparedId: movedPreparedId,
      slot: movedSlot,
      label: movedLabel,
    });
    const recoveredAssetPreflight = await requestRuntime(record, {
      method: 'POST', route: '/preflight', timeoutMs: 120_000,
    });
    assert.equal(
      recoveredAssetPreflight.status,
      200,
      JSON.stringify(recoveredAssetPreflight.body),
    );
    const preparedAssetBaseline = await assetDescriptors(adapter, preparedAssets, setup);

    startedAt = performance.now();
    tempoSamplerPromise = sendObserverCommand('sample_tempo', {
      intervalMs: 100,
      durationMs: TRANSPORT_CLOCK_PROBE_MS,
    }, PERSISTENCE_TEST_SET);
    await delay(300);
    const started = await requestRuntime(record, {
      method: 'POST', route: '/performance', timeoutMs: 120_000,
    });
    assert.equal(started.status, 202, JSON.stringify(started.body));
    let completion;
    try {
      completion = await waitForComplete(record);
    } catch (error) {
      const tempoProof = await tempoSamplerPromise;
      tempoSamplerPromise = null;
      error.message += `; transportClock=${JSON.stringify(summarizeTransportClock(
        error.clockSamples ?? [],
        tempoProof.samples,
      ))}`;
      throw error;
    }
    const {
      performanceState: completed,
      continuedSongs,
      clockSamples,
    } = completion;
    const tempoProof = await tempoSamplerPromise;
    tempoSamplerPromise = null;
    const transportClock = summarizeTransportClock(clockSamples, tempoProof.samples);
    durationsMs.performance = performance.now() - startedAt;
    const scheduler = summarizeSchedulerMetrics(completed.metrics);
    assertTimingBudget(
      scheduler.decisionsMs.p95 < SCHEDULER_P95_BUDGET_MS,
      `scheduler decision p95 exceeded ${SCHEDULER_P95_BUDGET_MS} ms: ${scheduler.decisionsMs.p95}`,
    );
    assert.equal(scheduler.missedBarEvents, 0, JSON.stringify(scheduler.errors));
    assert.deepEqual(scheduler.errors, []);
    const expectedEvents = compiled.reduce((total, song) => (
      total + song.parts.reduce((partTotal, part) => partTotal + part.events.length, 0)
    ), 0);
    assert.equal(scheduler.dispatchedEvents, expectedEvents);
    const transitionMs = completed.metrics.setup.transitionPreparationMs;
    assert.equal(transitionMs.length, show.songs.length);
    assertTimingBudget(
      transitionMs.every((durationMs) => durationMs <= TRANSITION_BUDGET_MS),
      `transition budget exceeded: ${JSON.stringify({
        transitionMs,
        phases: completed.metrics.setup.transitionPhases,
      })}`,
    );
    assert.equal(
      continuedSongs.size,
      show.songs.filter(({ transition }) => transition.mode === 'wait').length,
    );
    assert.equal((await adapter.findTracks()).length, baselineTrackCount + poolTrackCount);
    const completedController = (await requestRuntime(record, { route: '/state' })).body.state.controller;
    assert.ok(
      ['ready', 'performed'].includes(completedController.status),
      `unexpected controller status ${completedController.status}`,
    );

    hudEvents = await eventStream.close();
    eventStream = null;
    assert.deepEqual(
      [...new Set(hudEvents.filter(({ type, state }) => (
        type === 'showState' && state === 'Running'
      )).map(({ songId }) => songId))],
      show.songs.map(({ id }) => id),
    );

    await shutdownShellRuntime();
    record = null;
    const reloadAt = Date.now();
    startedAt = performance.now();
    const reloadedDevice = await reloadArranger(PERSISTENCE_TEST_SET);
    assert.equal(reloadedDevice.method, 'delete-undo-restore');
    record = await waitForRuntimeHandoff({ notBeforeUnixMs: reloadAt });
    await waitForHealthyRuntime(record, 90_000);
    durationsMs.runtimeRestart = performance.now() - startedAt;
    adapter = new RealLiveAdapter(record);
    await waitForRestoredPlan(record, show);

    let resetDeleted = 0;
    for (const song of show.songs) {
      const reset = await requestRuntime(record, {
        method: 'POST', route: '/reset-song', body: { songId: song.id }, timeoutMs: 120_000,
      });
      assert.equal(reset.status, 200, JSON.stringify(reset.body));
      resetDeleted += reset.body.result.deleted.length;
    }
    assert.equal(
      resetDeleted,
      compiled.reduce((total, song) => total + song.slotBank.captureSlots.length, 0),
    );
    assert.deepEqual(
      await assetDescriptors(adapter, preparedAssets, setup),
      preparedAssetBaseline,
      'Reset Song must leave discovered prerecorded Clips unchanged',
    );
    const cleanPreflight = await requestRuntime(record, {
      method: 'POST', route: '/preflight', timeoutMs: 120_000,
    });
    assert.equal(cleanPreflight.status, 200, JSON.stringify(cleanPreflight.body));

    const tracksBeforeRename = await adapter.findTracks();
    const renamedExpected = 'ARR-L1-Audio';
    const exactExpected = 'ARR-L1-MIDI';
    const renamedBinding = bindingFor(tracksBeforeRename, renamedExpected);
    const exactBinding = bindingFor(tracksBeforeRename, exactExpected);
    const renamed = `${renamedExpected}-Renamed`;
    await renameHarnessTrack(renamedExpected, renamed, PERSISTENCE_TEST_SET);
    const renamedResolution = resolveBinding(renamedBinding, await adapter.findTracks());
    assert.equal(renamedResolution.status, BINDING_STATUS.repairCandidate);
    const repairedBinding = confirmRepair(renamedResolution);
    await adapter.insertAudioTrack('ARR-U8-Index-Shift', 0);
    const shiftedTracks = await adapter.findTracks();
    assert.equal(resolveBinding(exactBinding, shiftedTracks).status, BINDING_STATUS.bound);
    assert.equal(resolveBinding(renamedBinding, shiftedTracks).status, BINDING_STATUS.repairCandidate);
    assert.equal(resolveBinding(repairedBinding, shiftedTracks).status, BINDING_STATUS.bound);
    const failedIncoming = await preflightSong(adapter, compiled[0], setup);
    assert.equal(
      failedIncoming.issues.some(({ code }) => code === 'binding.repair_required'),
      true,
    );

    const saved = await savePersistenceScratchSet({
      expectedLoadedBuild: observerBuild,
      expectedSetPath: PERSISTENCE_TEST_SET,
    });
    assert.equal(saved.method, 'native-file-menu');
    await shutdownShellRuntime();
    record = null;
    const reset = await resetHarnessSet(PERSISTENCE_TEST_SET);
    assert.ok(reset.deletedTracks.includes('ARR-Control'));
    const reopenAt = Date.now();
    startedAt = performance.now();
    const reopened = await discardHarnessChangesAndReopen({
      expectedLoadedBuild: observerBuild,
      expectedSetPath: PERSISTENCE_TEST_SET,
    });
    assert.equal(reopened.reopenDecision, 'dont-save');
    record = await waitForRuntimeHandoff({ notBeforeUnixMs: reopenAt, timeoutMs: 90_000 });
    await waitForHealthyRuntime(record, 90_000);
    durationsMs.setReopen = performance.now() - startedAt;
    adapter = new RealLiveAdapter(record);
    await waitForRestoredPlan(record, show);
    const reopenedTracks = await adapter.findTracks();
    assert.ok(reopenedTracks.some(({ name }) => name === renamed));
    assert.ok(reopenedTracks.some(({ name, index }) => name === 'ARR-U8-Index-Shift' && index === 0));
    assert.equal(resolveBinding(exactBinding, reopenedTracks).status, BINDING_STATUS.bound);
    assert.equal(resolveBinding(repairedBinding, reopenedTracks).status, BINDING_STATUS.bound);
    const repairedLaneId = setup.bindings.find(({ expectedName }) => (
      expectedName === renamedExpected
    ))?.alias;
    assert.ok(repairedLaneId, 'renamed track must belong to the fixed Rig binding table');
    const repairedSetup = {
      ...setup,
      bindings: setup.bindings.map((binding) => (
        binding.alias === repairedLaneId ? repairedBinding : binding
      )),
      bindingTable: { ...setup.bindingTable, [repairedLaneId]: repairedBinding },
    };
    const recoveredIncoming = await preflightSong(adapter, compiled[0], repairedSetup);
    assert.equal(recoveredIncoming.ok, true, JSON.stringify(recoveredIncoming.issues));
    // The pool plus the one index-shift track inserted above.
    assert.equal(reopenedTracks.length, baselineTrackCount + poolTrackCount + 1);

    processSamples = await processSampler.stop();
    processSampler = null;
    const metrics = {
      builds: {
        live: baseline.liveVersion,
        server: SERVER_BUILD,
        shell: SHELL_BUILD,
        bridge: BRIDGE_BUILD,
        observer: observerBuild,
      },
      generatedShow: {
        ...laneSummary,
        requiredScenes: setup.plan.requiredScenes,
      },
      durationsMs: roundedDurations(durationsMs),
      downstreamMainPeaks: downstreamPeaks,
      monitoring: {
        sharedBankId: sharedDescriptor.sourceBankId,
        logicalSources: [sharedFirst, sharedSecond],
        finalInputRouting: sharedOff.inputRouting,
        finalMonitoringState: sharedOff.monitoringState,
      },
      assets: {
        discoveredEntries: preparedAssets.size,
        renamedPreparedId: renamedReservation.preparedId,
        movedFromPreparedId: movedReservation.preparedId,
        movedToPreparedId: movedPreparedId,
        stalePreflightStatus: stalePreflight.status,
        recoveredPreflightStatus: recoveredAssetPreflight.status,
      },
      scheduler,
      transportClock,
      transitions: {
        count: transitionMs.length,
        maximumMs: Math.max(...transitionMs),
      },
      processes: summarizeProcessSamples(processSamples),
      controllerDisconnect: {
        externalControllerEventsRequired: false,
        runtimeCompleted: true,
        authenticatedFallback: 'http-control',
      },
      reset: { songs: show.songs.length, deletedMutableClips: resetDeleted },
      rebind: {
        renamedStatus: BINDING_STATUS.repairCandidate,
        shiftedExactStatus: BINDING_STATUS.bound,
        repairedStatus: BINDING_STATUS.bound,
      },
      observer: {
        baselineTrackCount,
        fixedTrackCount: tracksAfterPreflight.length,
        reopenedTrackCount: reopenedTracks.length,
      },
    };
    const rehearsal = await writeRehearsalLog(REHEARSAL_LOG, { hudEvents, metrics });
    assert.equal(rehearsal.metrics.scheduler.missedBarEvents, 0);
    assert.equal(rehearsal.hudEvents.length, hudEvents.length);
    context.diagnostic(JSON.stringify(metrics));
  } catch (error) {
    if (eventStream) {
      hudEvents = await eventStream.close().catch(() => []);
      eventStream = null;
      const armTrace = hudEvents.filter(({ type, track, kind }) => (
        type === 'recordingLaneArm'
        || (type === 'actionQueued' && (
          track === 'ARR-L1-Audio'
          || ['recordLoop', 'stopLoop'].includes(kind)
        ))
      )).slice(-80);
      error.message += `; armTrace=${JSON.stringify(armTrace)}`;
    }
    primaryError = classifyLiveGateFailure(error, adapter?.stalls ?? []);
    throw primaryError;
  } finally {
    try {
      await tempoSamplerPromise?.catch(() => {});
      await eventStream?.close().catch(() => {});
      if (processSampler) processSamples = await processSampler.stop().catch(() => []);
      await adapter?.stop().catch(() => {});
      try {
        await access(RUNTIME_HANDOFF);
        try {
          await shutdownShellRuntime();
        } catch (error) {
          if (error?.code !== 'ECONNREFUSED') throw error;
          await removeStaleRuntimeHandoff();
        }
      } catch (error) {
        if (error?.code !== 'ENOENT') throw error;
      }
      if (await liveIsRunning()) {
        // resetHarnessSet performs its own fresh exact-Set observer gate and
        // tolerates a transiently stale heartbeat while Live drains work.
        await resetHarnessSet(PERSISTENCE_TEST_SET);
      }
      await staging?.restoreProduction();
      // Live 12.4.3+ automated quit is unsupported after Arranger loads.
      // Leave an authorized running Live instance at the named human cleanup
      // gate; only retire a windowless Max helper after Live has stopped.
      if (!(await liveIsRunning()) && await maxIsRunning()) {
        await quitVerifiedMax();
      }
    } catch (cleanupError) {
      if (!primaryError) throw cleanupError;
      // A semantic cleanup/read-back failure is stronger evidence than a
      // timing result. Never leave an inconclusive marker that hides it.
      if (primaryError.code === 'live_gate.inconclusive') throw cleanupError;
      context.diagnostic(`cleanup after primary failure: ${cleanupError.message}`);
    }
    if (primaryError) {
      await recordLiveGateOutcome(primaryError).catch((outcomeError) => {
        primaryError.message += `; inconclusive outcome record failed: ${outcomeError.message}`;
      });
    }
  }
});
