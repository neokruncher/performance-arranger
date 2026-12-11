// V8 (2026-09-07): measure what G4 used to ask the maintainer's ears.
//
// On 2026-09-07 the rig smoke stopped at step 3 with a silent Demo groove and
// four G4 checks carrying no evidence. The instrument to catch it had existed
// for weeks - U1 polls `output_meter_level`, U8 prints Main to disk and reads
// the recorded peak - and nothing connected either to the gate, so the question
// went to a human and cost an hour at the rig.
//
// This suite plays known signal through the real path, measures it, and writes
// harness/gates/g4-measurements.json, and judges the machine-decidable
// acceptance checks from it below.
//
// It is deliberately NOT harness/live/song-logic.test.mjs, whose R5 semantics
// walk exercises much of the same machinery. That suite has been manual since
// R5 and had gone dark; driving it cold turned up three stale expectations
// (the maintainer's private todo notes). Its MECHANISMS all still work, which is why the setup below
// follows it closely - but a measurement gate must not inherit somebody else's
// stale assertions.
import assert from 'node:assert/strict';
import { access, mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { compileSong } from '../../core/compile/compile.js';
import { representativeFixedPoolShow } from '../../core/fixtures/representative-12-bars.js';
import { normalizePlan } from '../../core/model/normalize.js';
import { preflightRig, preflightSong } from '../../core/setup/preflight.js';
import { provisionRig } from '../../core/setup/provision.js';
import { ShowEngine } from '../../core/show/show.js';
import { BRIDGE_BUILD } from '../../device/src/builds.js';
import { judgeAcceptanceChecks } from '../../tools/acceptance-checks.mjs';
import { measureSeries2Ear } from './acceptance-series2.mjs';
import { measureSeries3Ear } from './acceptance-series3.mjs';
import { recordedAudioWindowPeaks } from './audio-peak.mjs';
import {
  SIGNAL_FLOOR,
  peakTrackMeter,
  writeAcceptanceMeasurements,
} from './acceptance-measure.mjs';
import { REPO_ROOT, TEST_SET } from './config.mjs';
import { ensureLiveReady, loadArranger, resetHarnessSet, sendCommand } from './live.mjs';
import { SHOW_PRINT_TRACK, nextFreePrintSlot, recordMainPeak } from './main-print.mjs';
import { getLivePreflight } from './preflight.mjs';
import { RealLiveAdapter } from './real-live-adapter.mjs';
import {
  RUNTIME_HANDOFF,
  removeStaleRuntimeHandoff,
  shutdownShellRuntime,
  waitForHealthyRuntime,
  waitForRuntimeHandoff,
} from './shell-runtime.mjs';
import { STAGING_MODES, stageAuthorized } from './staging.mjs';
import { waveFile } from './wave-file.mjs';

const ASSET_FILE = path.join(REPO_ROOT, 'harness', 'out', 'v8-acceptance-bed.wav');
// S3c: the join-rule ear's take — a seamless loop (220 whole cycles, no fade),
// so a dip at a loop boundary can only be the rig's, never the file's.
const JOIN_FILE = path.join(REPO_ROOT, 'harness', 'out', 's3c-join-take.wav');
const TEMPO = 120;
const SAMPLE_MS = 70;
const METER_SETTLE_MS = 5_000;

const delay = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));

// Live reloads its control surfaces while Max initialises for the first time in
// a session (measured 2026-09-06; loadArranger already retries a surface
// reload once). That pauses the observer heartbeat, and the pause can begin in
// the gap between ensureLiveReady returning and stageAuthorized taking its own
// preflight: driven cold, staging failed with `observer heartbeat is stale` on
// two runs out of four, five seconds in. Retry that one transient by name;
// anything else still fails on the first attempt.
async function stageWhenLiveSettles(attempts = 4) {
  let lastError;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      await ensureLiveReady(TEST_SET);
      return await stageAuthorized({
        mode: STAGING_MODES.DEVELOPMENT_TEST,
        expectedSetPath: TEST_SET,
      });
    } catch (error) {
      if (!/heartbeat is stale/u.test(error?.message ?? '')) throw error;
      lastError = error;
      await delay(2_000);
    }
  }
  throw lastError;
}

async function waitForEngine(engine, predicate, label, timeoutMs = 45_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (engine.currentEngine?.runtimeError) throw engine.currentEngine.runtimeError;
    if (await predicate()) return;
    await delay(40);
  }
  throw new Error(`acceptance show did not reach ${label}`);
}

/** Sample a meter until it shows signal, or give up - whichever comes first. */
async function settledPeak(adapter, track, timeoutMs = METER_SETTLE_MS) {
  const deadline = Date.now() + timeoutMs;
  let peak = 0;
  while (Date.now() < deadline && peak <= SIGNAL_FLOOR) {
    peak = Math.max(peak, await peakTrackMeter(adapter, track, { windowMs: SAMPLE_MS * 3 }));
  }
  return peak;
}

async function cleanup(adapter) {
  if (adapter) {
    await adapter.stop().catch(() => {});
    for (const track of await adapter.findTracks().catch(() => [])) {
      if (!track.name.startsWith('ARR-') || track.name === 'ARR-Control') continue;
      await adapter.arm(track.name, false).catch(() => {});
      await adapter.stopTrackNow(track.name).catch(() => {});
      await adapter.deleteTrackByName(track.name).catch(() => {});
    }
  }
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
  await resetHarnessSet(TEST_SET);
}

test('V8 measures the acceptance checks a meter can decide', {
  // T3 added the Series 2 ear on a second device load; S3c the join ear on a third.
  timeout: 1_200_000,
}, async (context) => {
  await ensureLiveReady(TEST_SET);
  const gate = await getLivePreflight(TEST_SET);
  assert.deepEqual(gate.reasons, []);
  assert.equal(gate.authorized, true);
  const baseline = await sendCommand('dump');
  assert.deepEqual(baseline.song.tracks.filter(({ name }) => name.startsWith('ARR-')), []);

  const show = normalizePlan(representativeFixedPoolShow({ bpm: TEMPO }));
  const compiled = show.songs.map((song) => compileSong(song, {
    schemaVersion: 2,
    rig: show.rig,
  }));
  assert.equal(compiled.every(({ errors }) => errors.length === 0), true);

  let adapter;
  let staging;
  try {
    staging = await stageWhenLiveSettles();
    const loadedAt = Date.now();
    await loadArranger(TEST_SET);
    const record = await waitForRuntimeHandoff({ notBeforeUnixMs: loadedAt });
    const runtime = await waitForHealthyRuntime(record, 30_000);
    assert.equal(runtime.bridge.values[0], BRIDGE_BUILD);
    adapter = new RealLiveAdapter(record);

    await mkdir(path.dirname(ASSET_FILE), { recursive: true });
    await writeFile(ASSET_FILE, waveFile({
      frequency: 110, seconds: 2, amplitude: 0.3, sampleScale: 24_000, fade: true,
    }), 'binary');
    assert.ok((await stat(ASSET_FILE)).size > 44);

    // Every MIDI Source is provisioned with NO output routing, exactly as the
    // ten-song gate does it: a MIDI track carrying no instrument yet has no
    // audio output, so Live does not offer an audio track as a destination and
    // provisioning fails with `routing.missing { direction: 'output', source:
    // 'ARR-Bus' }`. The instruments are installed below, after provisioning.
    // The override is merged per Source rather than spread as a whole entry -
    // `routes[id]` REPLACES, it does not merge.
    const sourceRoutes = {
      'source-audio-1': { inputRouting: 'Ext. In', preparedState: 'stock-audio-path' },
      'source-midi-1': { inputRouting: 'All Ins', preparedState: 'stock-midi-path' },
      'source-midi-2': { inputRouting: 'All Ins', preparedState: 'stock-midi-path' },
    };
    for (const { id, type } of show.rig.sourceBank) {
      if (type === 'midi') sourceRoutes[id] = { ...sourceRoutes[id], outputRouting: '' };
    }
    const setup = await provisionRig(adapter, show.rig, compiled, {
      mode: 'Idle',
      printEnabled: false,
      routes: sourceRoutes,
    });
    for (const track of ['ARR-S1-MIDI', 'ARR-S2-MIDI']) {
      const stockDevice = await adapter.ensureStockDevice(track, 'Operator');
      assert.equal(stockDevice.classDisplayName, 'Operator');
    }

    const assetReservation = compiled[0].assetBindings.Drums;
    const assetTrack = setup.bindingTable[assetReservation.laneId].expectedName;
    const loadedAsset = await adapter.createAudioClip(assetTrack, assetReservation.slot, {
      filePath: ASSET_FILE,
      looping: true,
      name: 'V8 prepared material',
    });
    assert.equal(loadedAsset.hasClip, true);
    assert.deepEqual((await preflightRig(adapter, setup)).issues, []);
    assert.deepEqual((await preflightSong(adapter, compiled[0], setup)).issues, []);
    await adapter.setSongTime(0);

    const engine = new ShowEngine({ adapter, show, fixedSetup: setup, countInBars: 1 });
    // The Song-bus fade is read back through the adapter, so the ramp SHAPE is
    // recorded rather than only its endpoints. A jump from 1 to 0 satisfies
    // both endpoints and is not a fade.
    const fadeReadbacks = [];
    const setParam = adapter.setParam.bind(adapter);
    adapter.setParam = async (target, value) => {
      const readback = await setParam(target, value);
      if (target === engine.currentEngine?.bindings.params['Song Volume']) {
        fadeReadbacks.push(readback);
      }
      return readback;
    };
    await engine.start();
    assert.ok(engine.currentEngine, JSON.stringify(engine.transitionError ?? {}));
    let assetLanePeak;
    try {
      // preparedMaterial: the prerecorded Clip lane, isolated, measured while its
      // Drums block plays. This is the check the 2026-09-07 smoke could not
      // answer. Since S3b a block sounds only where it is placed, so the lane
      // is measured mid-show, not at Complete.
      await adapter.waitForSlot(assetTrack, assetReservation.slot, (slot) => slot.isPlaying, {
        timeoutMs: 15_000,
      });
      assetLanePeak = await settledPeak(adapter, assetTrack);
      await waitForEngine(
        engine,
        () => engine.currentEngine?.state === 'Complete',
        'finite completion',
      );
    } finally {
      adapter.setParam = setParam;
    }
    assert.deepEqual(engine.currentEngine.scheduler.errors, []);

    // The silence rule: the last Drums block ends with the Song, so the Asset
    // stops at Complete (its stop lands on the same bar line, so wait a beat).
    await adapter.waitForSlot(assetTrack, assetReservation.slot, (slot) => !slot.isPlaying, {
      timeoutMs: 5_000,
    }).catch(() => assert.fail('the Asset played past the end of its last block'));

    // midiCapture: seeded notes in a MIDI capture lane sounding through the
    // Source instrument. The notes are seeded because the gate has no
    // instrument; capture from real playing stays the maintainer's check.
    const midiWitness = engine.currentEngine.bindings.loops.Bass['Bass A'];
    const midiSource = engine.currentEngine.bindings.sources.Bass.track;
    const seededMidi = await adapter.addMidiNotes(midiWitness.track, midiWitness.slot, [{
      pitch: 36, startTime: 0, duration: 3.75, velocity: 100,
    }]);
    assert.equal(seededMidi.addedCount, 1);
    assert.equal(await adapter.setMonitor(midiSource, 'in'), 'in');
    let sourceLanePeak;
    try {
      await adapter.fireSlot(midiWitness.track, midiWitness.slot, { quantization: 'bar' });
      await adapter.waitForSlot(midiWitness.track, midiWitness.slot, (slot) => slot.isPlaying, {
        timeoutMs: 10_000,
      });
      sourceLanePeak = await settledPeak(adapter, midiSource);
    } finally {
      await adapter.setMonitor(midiSource, 'off');
    }

    // Everything the show left running is stopped before the printed
    // measurements. Two of the seven checks are about SILENCE, and a Live track
    // meter holds its last value once the track stops being processed - the
    // first run measured a stopped lane at 0.7478, the same figure it showed
    // while playing. Every silence proof in this repository is therefore a
    // printed file, never a meter (harness/live/routing-monitoring.test.mjs
    // uses meters only for assertAudible), and this suite follows that rule.
    await adapter.stop();
    for (const track of await adapter.findTracks()) {
      if (!track.name.startsWith('ARR-') || track.name === 'ARR-Control') continue;
      await adapter.stopTrackNow(track.name).catch(() => {});
    }
    await adapter.setSongTime(0);

    // The Song bus is at zero: the show's own fade ramped Song Volume to 0 and
    // left it there, which is correct and is exactly what automationFade
    // measured. Everything downstream of the bus is therefore silent until it
    // is restored - measured, twice: the Loop lane read 0.748 and the Source
    // 0.742 while every printed Main peak read 0.
    const songVolume = engine.currentEngine.bindings.params['Song Volume'];
    assert.equal(await adapter.getParam(songVolume), 0, 'the fade did not land on zero');
    assert.equal(await adapter.setParam(songVolume, 1), 1);

    // The print lane is created through the bridge's dedicated path, which sets
    // exactly what a print needs - Resampling in, monitor off, muted - and
    // leaves the provisioned rig plan untouched.
    const printTrack = await adapter.createResamplingTrack(SHOW_PRINT_TRACK);
    assert.equal(printTrack.name, SHOW_PRINT_TRACK);
    let printSlot = await nextFreePrintSlot(adapter, 0);
    const printMain = async () => {
      await adapter.play();
      const peak = await recordMainPeak(adapter, printSlot);
      printSlot += 1;
      return peak;
    };

    const witness = { ...engine.currentEngine.bindings.loops.Guitar['Guitar A'] };
    const witnessSource = engine.currentEngine.bindings.sources.Guitar.track;
    const witnessBus = engine.currentEngine.bindings.rig.songBus.track;
    // Sources are provisioned muted - their sound reaches the room through
    // monitoring, not the mixer - so the witness has to be routed and unmuted
    // exactly as the ten-song gate does before anything can reach Main.
    await adapter.configureTrack(witness.track, {
      outputRouting: witnessSource, monitorState: 'off', muted: false,
    });
    await adapter.configureTrack(witnessSource, {
      outputRouting: witnessBus, muted: false,
    });
    assert.equal((await adapter.inspectTrack(witness.track)).outputRouting, witnessSource);
    assert.equal((await adapter.inspectTrack(witnessSource)).outputRouting, witnessBus);
    assert.match((await adapter.inspectTrack(witnessBus)).outputRouting, /Main/u);

    // A silent baseline first. Without it, a "Main went quiet" measurement
    // proves nothing: it could have been quiet all along.
    const baselinePrintPeak = await printMain();
    assert.ok(
      baselinePrintPeak <= SIGNAL_FLOOR,
      `the rig was not silent before the printed measurements: ${baselinePrintPeak}`,
    );

    await adapter.deleteClip(witness.track, witness.slot);
    const seededAudio = await adapter.createAudioClip(witness.track, witness.slot, {
      filePath: ASSET_FILE,
      looping: true,
      name: 'V8 acceptance witness',
    });
    assert.equal(seededAudio.hasClip, true);

    const playWitness = async () => {
      await adapter.fireSlot(witness.track, witness.slot, { quantization: 'bar' });
      await adapter.play();
      await adapter.waitForSlot(witness.track, witness.slot, (slot) => slot.isPlaying, {
        timeoutMs: 10_000,
      });
    };

    // audioCapture (the lane sounds) and audibleMainRouting (it reaches Main).
    await playWitness();
    const loopLanePeak = await settledPeak(adapter, witness.track);
    const playingPrintPeak = await printMain();

    // playbackStopToggle: the scheduled Stop must return Main to silence, not
    // merely stop reporting isPlaying.
    await adapter.queueStopTrack(witness.track, witness.stopSlot, { quantization: 'bar' });
    await adapter.waitForSlot(
      witness.track,
      witness.slot,
      (slot) => !slot.isPlaying && !slot.isTriggered && !slot.isRecording,
      { timeoutMs: 10_000 },
    );
    const stoppedPrintPeak = await printMain();

    // panic: nothing reaches Main, and the performer's own path is left alone.
    // The second half matters as much as the first - a Panic that also killed
    // the live input would pass a loops-are-quiet check and be useless on
    // stage. The witness has to be sounding again first, or a silent lane would
    // pass this by having nothing to silence.
    await playWitness();
    assert.ok(
      await settledPeak(adapter, witness.track) > SIGNAL_FLOOR,
      'the Panic witness was silent before Panic',
    );
    const monitoringBefore = (await adapter.inspectTrack(witnessSource)).monitoringState;
    await engine.panic();
    const transportPlayingAfter = (await adapter.getTransport()).isPlaying;
    const mainPrintPeakAfterPanic = await printMain();
    const monitoringAfter = (await adapter.inspectTrack(witnessSource)).monitoringState;

    // T3: the Series 2 ear (harness/live/acceptance-series2.mjs) needs a Rig
    // the RUNTIME prepared, because the rail's writes are the runtime's own.
    // The V8 walk above drove a harness-side ShowEngine and ended in Panic, so
    // the Set is cleaned and the device loaded afresh before it.
    await cleanup(adapter);
    adapter = null;
    const earLoadedAt = Date.now();
    await loadArranger(TEST_SET);
    const earRecord = await waitForRuntimeHandoff({ notBeforeUnixMs: earLoadedAt });
    assert.equal((await waitForHealthyRuntime(earRecord, 30_000)).bridge.values[0], BRIDGE_BUILD);
    adapter = new RealLiveAdapter(earRecord);
    await adapter.stop();
    await adapter.setTempo(TEMPO);
    await adapter.setSongTime(0);
    const ear = await measureSeries2Ear({ adapter, record: earRecord });

    // S3c: the join-rule ear (harness/live/acceptance-series3.mjs) drives a
    // harness-side ShowEngine on a Rig it provisions itself, as the V8 walk
    // does, so the Set is cleaned and the device loaded afresh before it.
    await cleanup(adapter);
    adapter = null;
    const joinLoadedAt = Date.now();
    await loadArranger(TEST_SET);
    const joinRecord = await waitForRuntimeHandoff({ notBeforeUnixMs: joinLoadedAt });
    assert.equal((await waitForHealthyRuntime(joinRecord, 30_000)).bridge.values[0], BRIDGE_BUILD);
    adapter = new RealLiveAdapter(joinRecord);
    await adapter.stop();
    await adapter.setTempo(TEMPO);
    await adapter.setSongTime(0);
    await writeFile(JOIN_FILE, waveFile({
      frequency: 110, seconds: 2, amplitude: 0.3, sampleScale: 24_000, fade: false,
    }), 'binary');
    const joinAdapter = adapter;
    const joinRoutes = Object.fromEntries(show.rig.sourceBank.map(({ id, type }) => [id, type === 'midi'
      ? { inputRouting: 'All Ins', outputRouting: '' }
      : { inputRouting: 'Ext. In', inputSubRouting: '1' }]));
    const joinEar = await measureSeries3Ear({
      adapter: joinAdapter,
      routes: joinRoutes,
      seedTake: async (track, slot) => {
        const seeded = await joinAdapter.createAudioClip(track, slot, {
          filePath: JOIN_FILE, looping: true, name: 'S3c join take',
        });
        assert.equal(seeded.hasClip, true);
      },
      beforeStart: async () => {
        assert.equal((await joinAdapter.createResamplingTrack(SHOW_PRINT_TRACK)).name, SHOW_PRINT_TRACK);
      },
      waitUntil: async (predicate, label) => {
        const deadline = Date.now() + 60_000;
        while (Date.now() < deadline) {
          if (await predicate()) return;
          await delay(40);
        }
        throw new Error(`the join ear did not reach ${label}`);
      },
      printBeats: async ({ fromBeat, beats }) => {
        const slot = await nextFreePrintSlot(joinAdapter, 0);
        assert.equal(await joinAdapter.arm(SHOW_PRINT_TRACK, true), true);
        const queued = await joinAdapter.fireSlot(SHOW_PRINT_TRACK, slot, {
          recordLengthBeats: beats, quantization: 'bar',
        });
        assert.equal(queued.isTriggered, true);
        await joinAdapter.waitForSlot(SHOW_PRINT_TRACK, slot, (state) => state.isRecording, { timeoutMs: 10_000 });
        const startedAt = (await joinAdapter.getTransport()).beats;
        // The print must begin on the bar the windows are counted from.
        assert.ok(
          startedAt >= fromBeat && startedAt < fromBeat + 1,
          `the print began at beat ${startedAt}, not on the bar at ${fromBeat}`,
        );
        const completed = await joinAdapter.waitForSlot(
          SHOW_PRINT_TRACK,
          slot,
          (state) => state.hasClip && !state.isRecording,
          { timeoutMs: (beats * 60 / TEMPO) * 1_000 + 15_000 },
        );
        assert.equal(await joinAdapter.arm(SHOW_PRINT_TRACK, false), false);
        await access(completed.filePath);
        return recordedAudioWindowPeaks(await readFile(completed.filePath), 60 / TEMPO).slice(0, beats);
      },
    });

    const acceptance = await writeAcceptanceMeasurements({
      producedBy: 'harness/live/acceptance.test.mjs via npm run test:live:acceptance',
      run: {
        liveVersion: gate.liveVersion,
        observerBuild: gate.heartbeatBuild,
        setPath: path.relative(REPO_ROOT, TEST_SET),
        bpm: TEMPO,
        // What the runtime's own prepare left on the rail's Source.
        series2RailSource: ear.railSource,
        // S3c: where the join ear's windows sit, and every window it printed.
        series3JoinEar: joinEar.evidence,
      },
      measurements: {
        preparedMaterial: { assetLanePeak },
        audioCapture: { loopLanePeak },
        midiCapture: { sourceLanePeak },
        playbackStopToggle: { playingPrintPeak, stoppedPrintPeak },
        automationFade: { samples: fadeReadbacks, target: 0 },
        panic: {
          mainPrintPeakAfterPanic,
          monitoringBefore,
          monitoringAfter,
          transportPlayingAfter,
        },
        audibleMainRouting: { mainPrintPeak: playingPrintPeak },
        ...ear.measurements,
        ...joinEar.measurements,
      },
    });
    // Judge here. A gate that writes a red artifact
    // and exits 0 has told nobody anything.
    const judged = judgeAcceptanceChecks(acceptance.measurements);
    context.diagnostic(`acceptance measurements ${JSON.stringify(acceptance.measurements)}`);
    assert.deepEqual(judged.failures, [], JSON.stringify(acceptance.measurements));
  } finally {
    try {
      await cleanup(adapter);
    } finally {
      await staging?.restoreProduction();
    }
  }
});
