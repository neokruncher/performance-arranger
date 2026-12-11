import assert from 'node:assert/strict';
import {
  access,
  mkdir,
  readFile,
  writeFile,
} from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { BRIDGE_BUILD } from '../../device/src/builds.js';
import { REPO_ROOT, TEST_SET } from './config.mjs';
import { loadArranger, releaseArrangerAndReset, sendCommand } from './live.mjs';
import { getLivePreflight } from './preflight.mjs';
import { RealLiveAdapter } from './real-live-adapter.mjs';
import {
  waitForHealthyRuntime,
  waitForRuntimeHandoff,
} from './shell-runtime.mjs';
import { STAGING_MODES, stageAuthorized } from './staging.mjs';
import { waveFile } from './wave-file.mjs';

const TEST_DEVICE = path.join(REPO_ROOT, 'device', 'build', 'Arranger-test.amxd');
const TEST_BUNDLE = path.join(REPO_ROOT, 'device', 'build', 'arranger.test.bundle.mjs');
const AUDIO_FILE = path.join(REPO_ROOT, 'harness', 'out', 'u1-route-probe.wav');
const BAR_BEATS = 4;
const TEMPO = 120;
const METER_SAMPLE_MS = 50;
const METER_WINDOW_MS = 1_200;
const SIGNAL_FLOOR = 0.002;
const SHOW_PRINT = 'ARR-Print';

const TRACKS = Object.freeze({
  audioFeed: 'ARR-U1-Audio-Feed',
  audioLoop: 'ARR-U1-Loop-Audio',
  audioSource: 'ARR-U1-Source-Audio',
  midiFeed: 'ARR-U1-MIDI-Feed',
  midiLoop: 'ARR-U1-Loop-MIDI',
  midiSource: 'ARR-U1-Source-MIDI',
  songBus: 'ARR-U1-Song-Bus',
});

function delay(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

function observedTrack(dump, name) {
  const track = dump.song.tracks.find((candidate) => candidate.name === name);
  assert.ok(track, `observer did not find ${name}`);
  return track;
}

function routeName(track, property, matcher, label) {
  const route = track[property].find(({ displayName }) => matcher.test(displayName));
  assert.ok(route, `${track.name} lacks ${label}: ${JSON.stringify(track[property])}`);
  return route.displayName;
}

async function peakMeter(read, windowMs = METER_WINDOW_MS) {
  const deadline = Date.now() + windowMs;
  let peak = 0;
  while (Date.now() < deadline) {
    const meter = await read();
    peak = Math.max(peak, meter.output ?? 0, meter.outputLeft ?? 0, meter.outputRight ?? 0);
    await delay(METER_SAMPLE_MS);
  }
  return peak;
}

function recordedWavePeak(buffer) {
  assert.equal(buffer.subarray(0, 4).toString('ascii'), 'RIFF');
  assert.equal(buffer.subarray(8, 12).toString('ascii'), 'WAVE');
  let format;
  let data;
  for (let offset = 12; offset + 8 <= buffer.length;) {
    const id = buffer.subarray(offset, offset + 4).toString('ascii');
    const size = buffer.readUInt32LE(offset + 4);
    const start = offset + 8;
    if (id === 'fmt ') {
      format = {
        code: buffer.readUInt16LE(start),
        bits: buffer.readUInt16LE(start + 14),
      };
    }
    if (id === 'data') data = buffer.subarray(start, Math.min(start + size, buffer.length));
    offset = start + size + (size % 2);
  }
  assert.ok(format, 'ARR-Print WAV lacks a format chunk');
  assert.ok(data, 'ARR-Print WAV lacks a data chunk');
  let peak = 0;
  if (format.code === 1 && format.bits === 16) {
    for (let offset = 0; offset + 2 <= data.length; offset += 2) {
      peak = Math.max(peak, Math.abs(data.readInt16LE(offset)) / 32_768);
    }
  } else if (format.code === 1 && format.bits === 24) {
    for (let offset = 0; offset + 3 <= data.length; offset += 3) {
      let sample = data.readUIntLE(offset, 3);
      if (sample & 0x800000) sample -= 0x1000000;
      peak = Math.max(peak, Math.abs(sample) / 8_388_608);
    }
  } else if (format.code === 1 && format.bits === 32) {
    for (let offset = 0; offset + 4 <= data.length; offset += 4) {
      peak = Math.max(peak, Math.abs(data.readInt32LE(offset)) / 2_147_483_648);
    }
  } else if (format.code === 3 && format.bits === 32) {
    for (let offset = 0; offset + 4 <= data.length; offset += 4) {
      peak = Math.max(peak, Math.abs(data.readFloatLE(offset)));
    }
  } else {
    assert.fail(`unsupported ARR-Print WAV format ${format.code}/${format.bits}`);
  }
  return peak;
}

async function recordMainPeak(adapter, slot) {
  assert.equal(await adapter.arm(SHOW_PRINT, true), true);
  const queued = await adapter.fireSlot(SHOW_PRINT, slot, {
    recordLengthBeats: 1,
    quantization: 'bar',
  });
  assert.equal(queued.isTriggered, true);
  await adapter.waitForSlot(SHOW_PRINT, slot, (state) => state.isRecording);
  const completed = await adapter.waitForSlot(
    SHOW_PRINT,
    slot,
    (state) => state.hasClip && !state.isRecording,
    { timeoutMs: 8_000 },
  );
  assert.equal(await adapter.arm(SHOW_PRINT, false), false);
  await access(completed.filePath);
  return recordedWavePeak(await readFile(completed.filePath));
}

function assertAudible(peak, baseline, label) {
  assert.ok(
    peak > Math.max(SIGNAL_FLOOR, baseline + SIGNAL_FLOOR),
    `${label} lacked a downstream signal: peak=${peak}, baseline=${baseline}`,
  );
}

function assertSilent(peak, baseline, label) {
  assert.ok(
    peak <= Math.max(SIGNAL_FLOOR, baseline + SIGNAL_FLOOR),
    `${label} unexpectedly reached Main: peak=${peak}, baseline=${baseline}`,
  );
}

async function stopTracks(adapter, names) {
  await Promise.all(names.map((name) => adapter.stopTrackNow(name).catch(() => {})));
  await delay(250);
}

async function stopPlayingClip(adapter, track, slot = 0) {
  await adapter.queueStopTrack(track, 15, { quantization: 'bar' });
  await adapter.waitForSlot(track, slot, (state) => !state.isPlaying && !state.isTriggered);
}

async function captureLoop(adapter, {
  feed,
  loop,
  inputRouting,
  inputSubRouting,
}) {
  await adapter.stop();
  await adapter.setSongTime(0);
  await adapter.configureTrack(loop, {
    inputRouting,
    inputSubRouting,
    monitorState: 'off',
    muted: false,
  });
  assert.equal(await adapter.arm(loop, true), true);
  await adapter.fireSlot(feed, 0, { quantization: 'bar' });
  const queued = await adapter.fireSlot(loop, 0, {
    recordLengthBeats: BAR_BEATS,
    quantization: 'bar',
  });
  assert.equal(queued.isTriggered, true);
  assert.equal(await adapter.play(), true);
  await adapter.waitForSlot(loop, 0, (slot) => slot.isRecording);
  const completed = await adapter.waitForSlot(
    loop,
    0,
    (slot) => slot.hasClip && !slot.isRecording && slot.isPlaying,
    { timeoutMs: 12_000 },
  );
  assert.equal(completed.lengthBeats, BAR_BEATS);
  assert.equal(await adapter.arm(loop, false), false);
  await adapter.stop();
  await adapter.stopTrackNow(feed);
  return completed;
}

async function cleanup(adapter, baselineTrackCount, showPrintCreated) {
  if (adapter) {
    await adapter.stop().catch(() => {});
    for (const track of await adapter.findTracks().catch(() => [])) {
      if (!track.name.startsWith('ARR-') || track.name === 'ARR-Control') continue;
      await adapter.arm(track.name, false).catch(() => {});
      await adapter.stopTrackNow(track.name).catch(() => {});
      await adapter.deleteTrackByName(track.name).catch(() => {});
    }
  }
  await releaseArrangerAndReset(TEST_SET);
  const dump = await sendCommand('dump');
  // PFR housekeeping (2026-09-09): the print lane is ARR-Print, so the
  // observer reset removes it with the rest; the Set returns to its baseline
  // whether or not this run created it.
  assert.equal(dump.song.tracks.length, baselineTrackCount, `showPrintCreated=${showPrintCreated}`);
  assert.deepEqual(dump.song.tracks.filter(({ name }) => name.startsWith('ARR-')), []);
  assert.equal(dump.song.isPlaying, false);
}

test('U1 proves always-open audio/MIDI playback and independent selected-input gating', {
  timeout: 180_000,
}, async (context) => {
  const gate = await getLivePreflight(TEST_SET);
  assert.deepEqual(gate.reasons, []);
  assert.equal(gate.authorized, true);
  const baseline = await sendCommand('dump');
  assert.deepEqual(baseline.song.tracks.filter(({ name }) => name.startsWith('ARR-')), []);
  const baselineTrackCount = baseline.song.tracks.length;

  let adapter;
  let staging;
  let showPrintCreated = false;
  try {
    staging = await stageAuthorized({
      mode: STAGING_MODES.DEVELOPMENT_TEST,
      expectedSetPath: TEST_SET,
    });
    const loadedAt = Date.now();
    await loadArranger(TEST_SET);
    const record = await waitForRuntimeHandoff({ notBeforeUnixMs: loadedAt });
    const runtime = await waitForHealthyRuntime(record, 30_000);
    assert.equal(runtime.bridge.values[0], BRIDGE_BUILD);
    adapter = new RealLiveAdapter(record);
    assert.equal(adapter.capabilities.inputGating, true);
    assert.equal(await adapter.setMetronome(false), false);

    await mkdir(path.dirname(AUDIO_FILE), { recursive: true });
    await writeFile(AUDIO_FILE, waveFile({
      frequency: 220, amplitude: 0.35, sampleScale: 24_000, fade: true,
    }), 'binary');
    await access(AUDIO_FILE);
    await adapter.ensureSceneCount(16);
    for (const name of [TRACKS.audioFeed, TRACKS.audioLoop, TRACKS.audioSource, TRACKS.songBus]) {
      await adapter.command('createAudioTrack', name);
    }
    for (const name of [TRACKS.midiFeed, TRACKS.midiLoop, TRACKS.midiSource]) {
      await adapter.createMidiTrack(name);
    }
    if (!(await adapter.findTracks()).some(({ name }) => name === SHOW_PRINT)) {
      await adapter.createResamplingTrack(SHOW_PRINT);
      showPrintCreated = true;
    }
    const operator = await adapter.ensureStockDevice(TRACKS.midiSource, 'Operator');
    assert.equal(operator.classDisplayName, 'Operator');

    await adapter.createAudioClip(TRACKS.audioFeed, 0, {
      filePath: AUDIO_FILE,
      looping: true,
      name: 'U1 audio feed',
    });
    await adapter.createMidiClip(TRACKS.midiFeed, 0, {
      lengthBeats: BAR_BEATS,
      name: 'U1 MIDI feed',
    });
    await adapter.addMidiNotes(TRACKS.midiFeed, 0, [{
      pitch: 60,
      startTime: 0,
      duration: 3.75,
      velocity: 110,
    }]);

    const routes = await sendCommand('dump');
    const audioFeedObserved = observedTrack(routes, TRACKS.audioFeed);
    const midiFeedObserved = observedTrack(routes, TRACKS.midiFeed);
    const audioLoopObserved = observedTrack(routes, TRACKS.audioLoop);
    const midiLoopObserved = observedTrack(routes, TRACKS.midiLoop);
    const audioSourceObserved = observedTrack(routes, TRACKS.audioSource);
    const midiSourceObserved = observedTrack(routes, TRACKS.midiSource);
    const busObserved = observedTrack(routes, TRACKS.songBus);
    const noAudioInput = routeName(
      audioSourceObserved,
      'available_input_routing_types',
      /^No Input$/iu,
      'No Input route',
    );
    const noMidiInput = routeName(
      midiSourceObserved,
      'available_input_routing_types',
      /^No Input$/iu,
      'No Input route',
    );
    const audioFeedRoute = routeName(
      audioSourceObserved,
      'available_input_routing_types',
      new RegExp(`^${TRACKS.audioFeed}$`, 'u'),
      'audio feeder input',
    );
    const midiFeedRoute = routeName(
      midiSourceObserved,
      'available_input_routing_types',
      new RegExp(`^${TRACKS.midiFeed}$`, 'u'),
      'MIDI feeder input',
    );
    const audioLoopInput = routeName(
      audioLoopObserved,
      'available_input_routing_types',
      new RegExp(`^${TRACKS.audioFeed}$`, 'u'),
      'audio capture input',
    );
    const midiLoopInput = routeName(
      midiLoopObserved,
      'available_input_routing_types',
      new RegExp(`^${TRACKS.midiFeed}$`, 'u'),
      'MIDI capture input',
    );
    const sendsOnly = routeName(
      audioFeedObserved,
      'available_output_routing_types',
      /^Sends Only$/iu,
      'Sends Only output',
    );
    const noMidiOutput = routeName(
      midiFeedObserved,
      'available_output_routing_types',
      /^No Output$/iu,
      'No Output route',
    );
    const audioLoopToSource = routeName(
      audioLoopObserved,
      'available_output_routing_types',
      new RegExp(`^${TRACKS.audioSource}$`, 'u'),
      'audio Source output',
    );
    const midiLoopToSource = routeName(
      midiLoopObserved,
      'available_output_routing_types',
      new RegExp(`^${TRACKS.midiSource}$`, 'u'),
      'MIDI Source output',
    );
    const audioSourceToBus = routeName(
      audioSourceObserved,
      'available_output_routing_types',
      new RegExp(`^${TRACKS.songBus}$`, 'u'),
      'Song Bus output',
    );
    const midiSourceToBus = routeName(
      midiSourceObserved,
      'available_output_routing_types',
      new RegExp(`^${TRACKS.songBus}$`, 'u'),
      'Song Bus output',
    );
    const mainOutput = routeName(
      busObserved,
      'available_output_routing_types',
      /^Main$/iu,
      'Main output',
    );

    await adapter.configureTrack(TRACKS.audioFeed, {
      outputRouting: sendsOnly,
      monitorState: 'off',
      muted: false,
    });
    await adapter.configureTrack(TRACKS.midiFeed, {
      outputRouting: noMidiOutput,
      monitorState: 'off',
      muted: false,
    });
    await adapter.configureTrack(TRACKS.audioLoop, {
      outputRouting: audioLoopToSource,
      monitorState: 'off',
      muted: false,
    });
    await adapter.configureTrack(TRACKS.midiLoop, {
      outputRouting: midiLoopToSource,
      monitorState: 'off',
      muted: false,
    });
    await adapter.configureTrack(TRACKS.audioSource, {
      inputRouting: audioFeedRoute,
      outputRouting: audioSourceToBus,
      monitorState: 'in',
      muted: false,
    });
    const audioCaptureSubRoute = (await adapter.inspectTrack(TRACKS.audioSource)).inputSubRouting;
    await adapter.configureTrack(TRACKS.midiSource, {
      inputRouting: midiFeedRoute,
      outputRouting: midiSourceToBus,
      monitorState: 'in',
      muted: false,
    });
    const midiCaptureSubRoute = (await adapter.inspectTrack(TRACKS.midiSource)).inputSubRouting;
    await adapter.configureTrack(TRACKS.songBus, {
      inputRouting: noAudioInput,
      outputRouting: mainOutput,
      monitorState: 'in',
      muted: false,
    });

    assert.ok(audioCaptureSubRoute);
    assert.ok(midiCaptureSubRoute);
    await captureLoop(adapter, {
      feed: TRACKS.audioFeed,
      loop: TRACKS.audioLoop,
      inputRouting: audioLoopInput,
      inputSubRouting: audioCaptureSubRoute,
    });
    await captureLoop(adapter, {
      feed: TRACKS.midiFeed,
      loop: TRACKS.midiLoop,
      inputRouting: midiLoopInput,
      inputSubRouting: midiCaptureSubRoute,
    });

    await stopTracks(adapter, Object.values(TRACKS));
    let printSlot = 0;
    while ((await adapter.getSlot(SHOW_PRINT, printSlot)).hasClip) printSlot += 1;
    const nextMainPeak = () => recordMainPeak(adapter, printSlot++);
    const mainBaseline = 0;

    // Reproduce the observed defect: populated Loop playback cannot cross two
    // downstream tracks whose monitor selectors are Off.
    await adapter.configureTrack(TRACKS.audioSource, {
      inputRouting: noAudioInput,
      monitorState: 'off',
      muted: false,
    });
    await adapter.configureTrack(TRACKS.songBus, {
      inputRouting: noAudioInput,
      monitorState: 'off',
      muted: false,
    });
    await adapter.fireSlot(TRACKS.audioLoop, 0, { quantization: 'bar' });
    await adapter.play();
    await adapter.waitForSlot(TRACKS.audioLoop, 0, (slot) => slot.isPlaying);
    const currentRoutePeak = await nextMainPeak();
    assertSilent(currentRoutePeak, mainBaseline, 'Monitor Off Source -> Song Bus route');

    // Auto is not an independent input gate: unarmed it rejects Loop Track In;
    // armed it opens Track In but adds arm-state coupling.
    await adapter.configureTrack(TRACKS.audioSource, {
      inputRouting: noAudioInput,
      monitorState: 'auto',
      muted: false,
    });
    await adapter.configureTrack(TRACKS.songBus, { monitorState: 'in', muted: false });
    await adapter.arm(TRACKS.audioSource, false);
    await adapter.fireSlot(TRACKS.audioLoop, 0, { quantization: 'bar' });
    await adapter.waitForSlot(TRACKS.audioLoop, 0, (slot) => slot.isPlaying);
    const autoUnarmedPeak = await nextMainPeak();
    assertSilent(autoUnarmedPeak, mainBaseline, 'Auto/unarmed Source');
    assert.equal(await adapter.arm(TRACKS.audioSource, true), true);
    const autoArmedPeak = await nextMainPeak();
    assertAudible(autoArmedPeak, mainBaseline, 'Auto/armed Source');
    assert.equal(await adapter.arm(TRACKS.audioSource, false), false);
    await stopPlayingClip(adapter, TRACKS.audioLoop);

    const observations = {};
    for (const candidate of [
      {
        kind: 'audio',
        feed: TRACKS.audioFeed,
        loop: TRACKS.audioLoop,
        source: TRACKS.audioSource,
        preparedInput: audioFeedRoute,
        preparedSubInput: audioCaptureSubRoute,
        noInput: noAudioInput,
      },
      {
        kind: 'midi',
        feed: TRACKS.midiFeed,
        loop: TRACKS.midiLoop,
        source: TRACKS.midiSource,
        preparedInput: midiFeedRoute,
        preparedSubInput: midiCaptureSubRoute,
        noInput: noMidiInput,
      },
    ]) {
      await adapter.configureTrack(candidate.source, { muted: false });
      const gatedOn = await adapter.setInputGate(candidate.source, {
        enabled: true,
        captureInputRouting: candidate.preparedInput,
        captureInputSubRouting: candidate.preparedSubInput,
        idleInputRouting: candidate.noInput,
      });
      assert.equal(gatedOn.enabled, true);
      assert.equal(gatedOn.inputRouting, candidate.preparedInput);
      assert.equal(gatedOn.inputSubRouting, candidate.preparedSubInput);
      assert.equal(gatedOn.monitoringState, 'in');
      await adapter.fireSlot(candidate.feed, 0, { quantization: 'bar' });
      const gateOnPeak = await nextMainPeak();
      assertAudible(gateOnPeak, mainBaseline, `${candidate.kind} selected input enabled`);

      const gatedOff = await adapter.setInputGate(candidate.source, {
        enabled: false,
        captureInputRouting: candidate.preparedInput,
        captureInputSubRouting: candidate.preparedSubInput,
        idleInputRouting: candidate.noInput,
      });
      assert.equal(gatedOff.enabled, false);
      assert.equal(gatedOff.inputRouting, candidate.noInput);
      assert.equal(gatedOff.monitoringState, 'in');
      const gateOffPeak = await nextMainPeak();
      assertSilent(gateOffPeak, mainBaseline, `${candidate.kind} selected input disabled`);

      await adapter.fireSlot(candidate.loop, 0, { quantization: 'bar' });
      await adapter.waitForSlot(candidate.loop, 0, (slot) => slot.isPlaying);
      const [sourcePeak, busPeak] = await Promise.all([
        peakMeter(() => adapter.getTrackMeter(candidate.source)),
        peakMeter(() => adapter.getTrackMeter(TRACKS.songBus)),
      ]);
      const mainPeak = await nextMainPeak();
      assertAudible(sourcePeak, mainBaseline, `${candidate.kind} Loop -> Source`);
      assertAudible(busPeak, mainBaseline, `${candidate.kind} Source -> Song Bus`);
      assertAudible(mainPeak, mainBaseline, `${candidate.kind} Song Bus -> Main`);
      observations[candidate.kind] = {
        gateOnPeak,
        gateOffPeak,
        sourcePeak,
        busPeak,
        mainPeak,
      };
      await stopPlayingClip(adapter, candidate.loop);
    }

    context.diagnostic(JSON.stringify({
      mainBaseline,
      currentRoutePeak,
      autoUnarmedPeak,
      autoArmedPeak,
      observations,
    }));
  } finally {
    try {
      await cleanup(adapter, baselineTrackCount, showPrintCreated);
    } finally {
      await staging?.restoreProduction();
    }
  }
});
