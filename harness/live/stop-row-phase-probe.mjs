// Characterise a bar-quantized Stop Button row queued just after a bar line.
//
// Why: harness/live/adapter.test.mjs:167 asserts that a bar-quantized stop
// queued right after a clip starts is still playing half a beat later. It
// passed in a green gate at 11:19 on 2026-09-02 and failed twice at 12:00 and
// 12:02 on the same bridge code, then passed 3/3 with only diagnostics added.
// The test queues its stop the instant a poll notices the clip playing, i.e.
// a few ms after the bar line. Nobody has measured what Live does with a
// quantized launch that lands that close behind its own boundary.
//
// Method: on one track, repeatedly (re)launch the clip on a bar line, wait
// the way the test waits, sleep a controlled extra `delayMs`, queue the stop,
// then observe the slot half a beat later and again when it finally stops.
// The bridge stamps `requestedAtBeat` from Live's own clock, so the phase of
// every request is exact regardless of poll latency. Every outcome is data.
//
// usage: node harness/live/stop-row-phase-probe.mjs
//   Requires stopped Live and an unlocked screen. Boots the canonical harness
//   Set, probes, deletes its own tracks, quits Live natively.
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { setTimeout as sleep } from 'node:timers/promises';
import { REPO_ROOT, TEST_SET } from './config.mjs';
import { loadArranger, resetHarnessSet } from './live.mjs';
import { assertScreenUnlocked, liveIsRunning } from './process.mjs';
import { quitVerifiedLive } from './quit-live.mjs';
import { RealLiveAdapter } from './real-live-adapter.mjs';
import { launchCanonicalTestSet } from './launch-test-set.mjs';
import {
  shutdownShellRuntime,
  waitForHealthyRuntime,
  waitForRuntimeHandoff,
} from './shell-runtime.mjs';
import { STAGING_MODES, stageAuthorized } from './staging.mjs';

const ARTIFACT = path.join(REPO_ROOT, 'harness', 'out', 'stop-row-phase-probe.json');
const SOURCE_TRACK = 'ARR-Tone';
const TEMPO = 120; // the test's tempo: 500ms per beat, 2s per bar
const BAR_BEATS = 4;
const CHECK_AFTER_BEATS = 0.5; // the test's mid-wait check

// Extra sleep between "poll saw it playing" and "queue the stop". 0 is the
// test's exact shape. The record shape is the test's first launch (a
// fixed-length record into an empty slot); relaunch is a plain re-fire.
const PLAN = [
  ...[0, 0, 0, 40, 120].map((delayMs) => ({ shape: 'record', delayMs })),
  ...[0, 0, 0, 10, 20, 40, 60, 80, 120, 200, 400, 1000].map((delayMs) => ({ shape: 'relaunch', delayMs })),
];

function beatsIntoBar(beats) {
  return ((beats % BAR_BEATS) + BAR_BEATS) % BAR_BEATS;
}

function pick(slot) {
  const { hasClip, isPlaying, isRecording, isTriggered, lengthBeats } = slot;
  return { hasClip, isPlaying, isRecording, isTriggered, lengthBeats };
}

// One fresh track per sample: the first run reused a track and every
// queueStopTrack after the first threw slot.stop_button, so Live's state
// after a fired Stop Button row is itself unknown. Isolation first; the
// reuse question is captured separately by `slotsOnFailure`.
async function sample(adapter, { shape, delayMs }, index) {
  const TRACK = `ARR-Probe-StopRow-${index}`;
  const record = { shape, delayMs, track: TRACK };
  await adapter.createAudioTrack(TRACK);
  await adapter.setMonitor(TRACK, 'off');
  await adapter.arm(TRACK, true);
  // Always record first so the track owns a clip; relaunch then re-fires it.
  await adapter.fireSlot(TRACK, 0, { recordLengthBeats: BAR_BEATS, quantization: 'bar' });
  if (shape === 'relaunch') {
    await adapter.waitForSlot(TRACK, 0, (slot) => slot.hasClip && !slot.isRecording && slot.isPlaying);
    await adapter.stopTrackNow(TRACK);
    await adapter.waitForBeats(1);
    await adapter.fireSlot(TRACK, 0, { quantization: 'bar' });
  }
  const seenPlaying = await adapter.waitForSlot(TRACK, 0, (slot) => slot.hasClip && slot.isPlaying);
  record.slotWhenSeenPlaying = pick(seenPlaying);
  record.seenPlayingAtBeat = (await adapter.getTransport()).beats;
  if (delayMs > 0) await sleep(delayMs);

  const queued = await adapter.queueStopTrack(TRACK, 1, { quantization: 'bar' });
  record.requestedAtBeat = queued.requestedAtBeat;
  record.phaseAtRequest = Number(beatsIntoBar(queued.requestedAtBeat).toFixed(4));
  record.msAfterBarAtRequest = Math.round(record.phaseAtRequest * 60_000 / TEMPO);
  record.queued = {
    isTriggered: queued.isTriggered,
    stopped: queued.stopped,
    launchAccepted: queued.launchAccepted,
    playingSlotIndex: queued.playingSlotIndex,
    firedSlotIndex: queued.firedSlotIndex,
  };

  await adapter.waitForBeats(CHECK_AFTER_BEATS);
  const midWait = await adapter.getSlot(TRACK, 0);
  const midWaitTransport = await adapter.getTransport();
  record.midWait = { ...pick(midWait), atBeat: midWaitTransport.beats };
  record.stillPlayingAtCheck = midWait.isPlaying;

  try {
    await adapter.waitForSlot(TRACK, 0, (slot) => !slot.isPlaying, { timeoutMs: 6_000 });
    const stoppedAt = (await adapter.getTransport()).beats;
    record.stoppedAtBeat = stoppedAt;
    record.beatsFromRequestToStop = Number((stoppedAt - queued.requestedAtBeat).toFixed(3));
    record.stopPhase = Number(beatsIntoBar(stoppedAt).toFixed(3));
  } catch (error) {
    record.stopWait = { error: error?.code ?? 'unknown', message: error?.message };
  }
  await adapter.arm(TRACK, false).catch(() => {});
  await adapter.deleteTrackByName(TRACK).catch(() => {});
  return record;
}

async function slotsOnFailure(adapter, track) {
  const out = {};
  for (const slot of [0, 1]) {
    try {
      out[slot] = pick(await adapter.getSlot(track, slot));
      out[slot].hasStopButton = (await adapter.getSlot(track, slot)).hasStopButton;
    } catch (error) {
      out[slot] = { error: error?.code ?? 'unknown' };
    }
  }
  return out;
}

async function run() {
  await assertScreenUnlocked('the Stop Button row phase probe');
  if (await liveIsRunning()) throw new Error('BLOCKED: the probe requires stopped Live');

  const proof = { schemaVersion: 1, recordedAtIso: new Date().toISOString(), tempo: TEMPO, samples: [] };
  const launched = await launchCanonicalTestSet();
  proof.observerBuild = launched.heartbeatBuild;
  let staging;
  try {
    staging = await stageAuthorized({
      mode: STAGING_MODES.DEVELOPMENT_TEST,
      expectedSetPath: TEST_SET,
    });
    const startedAt = Date.now();
    await loadArranger(TEST_SET);
    const handoff = await waitForRuntimeHandoff({ notBeforeUnixMs: startedAt });
    const state = await waitForHealthyRuntime(handoff, 30_000);
    if (state.harnessCommands !== true) {
      throw new Error('BLOCKED: the probe needs the harness runtime (/cmd)');
    }
    proof.liveVersion = state.liveVersion ?? null;

    const adapter = new RealLiveAdapter(handoff, { source: SOURCE_TRACK });
    await adapter.command('createAudioTrack', SOURCE_TRACK);
    await adapter.setMonitor(SOURCE_TRACK, 'off');
    await adapter.stop();
    await adapter.setTimeSignature(4, 4);
    await adapter.setTempo(TEMPO);
    await adapter.setSongTime(0);
    await adapter.play();

    for (const [index, step] of PLAN.entries()) {
      const track = `ARR-Probe-StopRow-${index}`;
      try {
        proof.samples.push(await sample(adapter, step, index));
      } catch (error) {
        proof.samples.push({
          ...step,
          track,
          failed: { code: error?.code ?? 'unknown', message: error?.message, details: error?.details ?? null },
          slotsOnFailure: await slotsOnFailure(adapter, track),
        });
        await adapter.stopTrackNow(track).catch(() => {});
        await adapter.arm(track, false).catch(() => {});
        await adapter.deleteTrackByName(track).catch(() => {});
      }
    }

    await adapter.stop();
    await adapter.deleteTrackByName(SOURCE_TRACK).catch(() => {});
  } finally {
    await shutdownShellRuntime().catch(() => {});
    await resetHarnessSet(TEST_SET).catch((error) => {
      proof.resetFailed = error?.message;
    });
    await quitVerifiedLive({
      expectedLoadedBuild: launched.heartbeatBuild,
      expectedSetPath: TEST_SET,
    }).catch((error) => {
      proof.quitFailed = error?.message;
    });
    await staging?.restoreProduction().catch((error) => {
      proof.restoreStagingFailed = error?.message;
    });
  }

  await writeFile(ARTIFACT, `${JSON.stringify(proof, null, 2)}\n`, 'utf8');
  return proof;
}

try {
  const proof = await run();
  for (const s of proof.samples) {
    if (s.failed) {
      process.stdout.write(`${s.shape.padEnd(9)} +${String(s.delayMs).padStart(4)}ms  FAILED ${s.failed.code}: ${s.failed.message} ${JSON.stringify(s.failed.details)} slots=${JSON.stringify(s.slotsOnFailure)}\n`);
      continue;
    }
    process.stdout.write(
      `${s.shape.padEnd(9)} +${String(s.delayMs).padStart(4)}ms  request at bar+${String(s.msAfterBarAtRequest).padStart(4)}ms`
      + ` (phase ${s.phaseAtRequest.toFixed(3)})  triggered=${s.queued.isTriggered} stopped=${s.queued.stopped}`
      + `  @+0.5: playing=${s.stillPlayingAtCheck}${s.midWait.isRecording ? ' recording' : ''}`
      + `  stopped after ${s.beatsFromRequestToStop ?? '?'} beats (phase ${s.stopPhase ?? '?'})\n`,
    );
  }
  for (const key of ['resetFailed', 'quitFailed', 'restoreStagingFailed']) {
    if (proof[key]) process.stdout.write(`${key}: ${proof[key]}\n`);
  }
  process.stdout.write(`\nartifact: ${ARTIFACT}\n`);
} catch (error) {
  process.stderr.write(`${error.message}\n`);
  process.exitCode = 2;
}
