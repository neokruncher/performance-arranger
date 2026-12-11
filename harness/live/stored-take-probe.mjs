// KR fix (2026-09-15): does a stored take stop at its end on Live?
//
// Hypothesis. On the harness Set, the runtime imports a one-Song plan: an
// Operator on the MIDI Source ARR-S1-MIDI, REC one bar at bar 3, nothing in
// bar 4, PLAY one bar at bar 5, nothing in bar 6. A stand-in player — a MIDI
// clip with one hit on every beat, routed into the Source the way Push's notes
// arrive — plays throughout. The compiler stops the stored take at bar 4, so a
// stop is queued on the loop lane while the take still records. Printed Main
// from the take's end over three bars: bar 4 is silent after its first beat
// (the capture input's half-beat close clearance), bar 5 has a hit on every
// beat (the take kept its last beat), bar 6 is silent after its first beat;
// the take clip is four beats; polled, the take slot never plays in bar 4.
// Nothing offline answers whether Live lets a take finish when its stop is
// queued mid-recording.
//
// usage: node harness/live/stored-take-probe.mjs
//   Requires stopped Live and an unlocked screen. Writes
//   harness/out/stored-take-probe.json; exits 0 whether or not the take
//   stops (the artifact's `judgement` is the answer, the exit status the
//   probe's own health).
import assert from 'node:assert/strict';
import { access, mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { compileSong } from '../../core/compile/compile.js';
import { provisionRig } from '../../core/setup/provision.js';
import { SIGNAL_FLOOR } from '../../tools/acceptance-checks.mjs';
import {
  BEAT_NOTES, TAKE_LOOP, TAKE_SONG_ID, TAKE_SOURCE_TRACK, judgeStoredTake, storedTakePlan,
} from '../../tools/stored-take-checks.mjs';
import { recordedAudioWindowPeaks } from './audio-peak.mjs';
import { REPO_ROOT, TEST_SET } from './config.mjs';
import { launchCanonicalTestSet } from './launch-test-set.mjs';
import { ensureLiveReady, loadArranger, releaseArrangerAndReset } from './live.mjs';
import { SHOW_PRINT_TRACK, nextFreePrintSlot } from './main-print.mjs';
import { assertScreenUnlocked, liveIsRunning } from './process.mjs';
import { quitVerifiedLive } from './quit-live.mjs';
import { RealLiveAdapter } from './real-live-adapter.mjs';
import { requestRuntime, waitForHealthyRuntime, waitForRuntimeHandoff } from './shell-runtime.mjs';
import { STAGING_MODES, stageAuthorized } from './staging.mjs';

const OUT = path.join(REPO_ROOT, 'harness', 'out');
export const ARTIFACT = path.join(OUT, 'stored-take-probe.json');
const PLAYER = 'ARR-Player';
const TAKE_LANE = 'ARR-L1-MIDI';
const TAKE_SLOT = 0;
const PRINT_BEATS = 12;
const BEAT_SECONDS = 0.5; // 120 BPM
const OPERATION_TIMEOUT_MS = 300_000;

const delay = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));

async function stageWhenLiveSettles(attempts = 4) {
  let lastError;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      await ensureLiveReady(TEST_SET);
      return await stageAuthorized({ mode: STAGING_MODES.DEVELOPMENT_TEST, expectedSetPath: TEST_SET });
    } catch (error) {
      if (!/heartbeat is stale/u.test(error?.message ?? '')) throw error;
      lastError = error;
      await delay(2_000);
    }
  }
  throw lastError;
}

const step = async (steps, label, work) => {
  try {
    const value = await work();
    steps.push({ label, ok: true, value });
    return value;
  } catch (error) {
    steps.push({ label, ok: false, code: error?.code ?? null, message: error?.message ?? String(error), details: error?.details ?? null });
    throw error;
  }
};

async function waitForPerformance(record, predicate, label, timeoutMs = 60_000) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    last = (await requestRuntime(record, { route: '/state' })).body?.state?.performance;
    if (predicate(last)) return last;
    if (last?.status === 'error') break;
    await delay(250);
  }
  throw new Error(`${label}: ${JSON.stringify(last)}`);
}

/** Print PRINT_BEATS of Main from the next bar line (the take's end, when fired during the take). */
async function printFromNextBar(adapter) {
  const slot = await nextFreePrintSlot(adapter, 0);
  assert.equal(await adapter.arm(SHOW_PRINT_TRACK, true), true);
  const queued = await adapter.fireSlot(SHOW_PRINT_TRACK, slot, { recordLengthBeats: PRINT_BEATS, quantization: 'bar' });
  assert.equal(queued.isTriggered, true);
  const recording = await adapter.waitForSlot(SHOW_PRINT_TRACK, slot, (state) => state.isRecording, { timeoutMs: 10_000 });
  const startedAtBeat = (await adapter.getTransport()).beats;
  const completed = await adapter.waitForSlot(
    SHOW_PRINT_TRACK, slot, (state) => state.hasClip && !state.isRecording, { timeoutMs: 20_000 },
  );
  assert.equal(await adapter.arm(SHOW_PRINT_TRACK, false), false);
  await access(completed.filePath);
  return {
    slot,
    startedAtBeat,
    wasRecording: recording.isRecording,
    beatPeaks: recordedAudioWindowPeaks(await readFile(completed.filePath), BEAT_SECONDS),
  };
}

async function measure(steps) {
  let adapter;
  let staging;
  const evidence = {};
  const polls = [];
  try {
    staging = await stageWhenLiveSettles();
    const loadedAt = Date.now();
    await loadArranger(TEST_SET);
    const record = await waitForRuntimeHandoff({ notBeforeUnixMs: loadedAt });
    await waitForHealthyRuntime(record, 30_000);
    adapter = new RealLiveAdapter(record);
    await adapter.stop();
    await adapter.setSongTime(0);

    const plan = storedTakePlan();
    const compiled = plan.songs.map((song) => compileSong(song, { schemaVersion: 2, rig: plan.rig }));
    evidence.stops = compiled[0].parts.flatMap(({ events }) => events)
      .filter(({ kind }) => kind === 'stopLoop').map(({ songBar, synthetic }) => ({ songBar, synthetic }));
    const routes = Object.fromEntries(plan.rig.sourceBank
      .filter(({ type }) => type === 'midi')
      .map(({ id }) => [id, { outputRouting: '' }]));
    await step(steps, 'provision the Rig with an Operator on every MIDI Source', async () => {
      const provisioned = await provisionRig(adapter, plan.rig, compiled, { mode: 'Idle', printEnabled: false, routes });
      for (const source of provisioned.plan.tracks.filter(({ role, type }) => role === 'Source' && type === 'midi')) {
        await adapter.ensureStockDevice(source.expectedName, 'Operator');
      }
      return provisioned.plan.tracks.length;
    });
    await step(steps, 'import and prepare', async () => {
      const imported = await requestRuntime(record, { method: 'PUT', route: '/plan', body: plan, timeoutMs: 30_000 });
      assert.equal(imported.status, 200, JSON.stringify(imported.body));
      const prepared = await requestRuntime(record, { method: 'POST', route: '/preflight', timeoutMs: OPERATION_TIMEOUT_MS });
      assert.equal(prepared.status, 200, JSON.stringify(prepared.body));
      return prepared.body?.performance?.status ?? null;
    });
    await step(steps, 'the stand-in player', async () => {
      await adapter.createMidiTrack(PLAYER);
      await adapter.createMidiClip(PLAYER, 0, { lengthBeats: 4, name: 'KR beats' });
      const seeded = await adapter.addMidiNotes(PLAYER, 0, BEAT_NOTES);
      assert.equal(seeded.addedCount, BEAT_NOTES.length);
      await adapter.configureTrack(PLAYER, { outputRouting: TAKE_SOURCE_TRACK, muted: false });
      return (await adapter.inspectTrack(PLAYER)).outputRouting;
    });
    await adapter.createResamplingTrack(SHOW_PRINT_TRACK);

    await step(steps, `start ${TAKE_SONG_ID}`, async () => {
      const started = await requestRuntime(record, { method: 'POST', route: '/performance', timeoutMs: OPERATION_TIMEOUT_MS });
      assert.ok([200, 202].includes(started.status), JSON.stringify(started.body));
      return waitForPerformance(record, (state) => state?.state === 'Running' && state?.songId === TAKE_SONG_ID, 'the Song never ran');
    });
    await step(steps, 'the player starts before the take', async () => {
      await adapter.fireSlot(PLAYER, 0, { quantization: 'bar' });
      await adapter.waitForSlot(PLAYER, 0, (slot) => slot.isPlaying, { timeoutMs: 10_000 });
      const [transport, lane] = await Promise.all([adapter.getTransport(), adapter.getSlot(TAKE_LANE, TAKE_SLOT)]);
      assert.equal(lane.isRecording, false, 'the take began before the player');
      return transport.beats;
    });

    let print;
    let takeStartBeat = null;
    let takeEndBeat = null;
    await step(steps, 'poll the take slot and print Main from its end', async () => {
      const deadline = Date.now() + 60_000;
      while (Date.now() < deadline) {
        const [transport, slot] = await Promise.all([adapter.getTransport(), adapter.getSlot(TAKE_LANE, TAKE_SLOT)]);
        polls.push({ beat: transport.beats, isPlaying: slot.isPlaying, isRecording: slot.isRecording, atMs: Date.now() });
        if ((slot.isRecording || slot.isPlaying) && takeStartBeat === null) {
          // Boot 12: Live stops reporting is_recording a moment into a
          // fixed-length take, so the take's end is its bar line, not a flip.
          // Boot 14: a poll can miss that 0.2 beat entirely; the slot reads
          // playing for the rest of the take bar.
          takeStartBeat = transport.beats;
          takeEndBeat = Math.floor(transport.beats / 4) * 4 + 4;
          print = printFromNextBar(adapter);
          // Boot 12: the player sounded live through bars 4–6 and hid the
          // take; it stops on the take's last bar line (its hits are recorded).
          evidence.playerStop = await adapter.queueStopTrack(PLAYER, 1, { quantization: 'bar' });
        }
        if (takeEndBeat !== null && transport.beats > takeEndBeat + PRINT_BEATS + 1) break;
        await delay(30);
      }
      assert.notEqual(takeStartBeat, null, `${TAKE_LANE}/${TAKE_SLOT} never recorded`);
      return { takeStartBeat, takeEndBeat, polls: polls.length };
    });
    const printed = await step(steps, 'the print completes', async () => {
      const value = await print;
      return { slot: value.slot, startedAtBeat: value.startedAtBeat, beats: value.beatPeaks.length };
    });
    assert.ok(printed);
    const take = await step(steps, 'read the take clip', async () => {
      const slot = await adapter.getSlot(TAKE_LANE, TAKE_SLOT);
      assert.ok(slot.name.startsWith(TAKE_LOOP), `the take slot holds ${JSON.stringify(slot.name)}`);
      // Boot 13: the print was silent even in bar 5. The bridge reads notes
      // back only after an insert, so one marker note (pitch 0, velocity 1)
      // counts what the take holds.
      const marked = await adapter.addMidiNotes(TAKE_LANE, TAKE_SLOT, [{ pitch: 0, startTime: 0, duration: 0.01, velocity: 1 }]);
      return { name: slot.name, lengthBeats: slot.lengthBeats, recordedNotes: marked.noteCount - 1 };
    });
    evidence.lanes = await Promise.all([TAKE_LANE, TAKE_SOURCE_TRACK].map(async (name) => {
      const track = await adapter.inspectTrack(name);
      return { name, inputRouting: track.inputRouting, outputRouting: track.outputRouting, muted: track.muted, monitorState: track.monitorState };
    }));
    const { beatPeaks, startedAtBeat } = await print;
    evidence.take = take;
    evidence.printStartedAtBeat = startedAtBeat;
    assert.equal(Math.round(startedAtBeat), takeEndBeat, 'the print did not start at the take\'s end');
    return { observed: { lengthBeats: take.lengthBeats, beatPeaks, polls, takeEndBeat }, evidence };
  } catch (error) {
    return { evidence, polls, error: { code: error?.code ?? null, message: error?.message ?? String(error) } };
  } finally {
    try {
      await adapter?.stop().catch(() => {});
      await releaseArrangerAndReset(TEST_SET);
    } finally {
      await staging?.restoreProduction();
    }
  }
}

export async function runStoredTakeProbe() {
  await assertScreenUnlocked('the stored-take probe');
  if (await liveIsRunning()) throw new Error('BLOCKED: the stored-take probe requires stopped Live');
  const launched = await launchCanonicalTestSet();
  const steps = [];
  let result;
  try {
    result = await measure(steps);
  } finally {
    await quitVerifiedLive({ expectedLoadedBuild: launched.heartbeatBuild, expectedSetPath: TEST_SET });
  }
  const judgement = result.error ? null : judgeStoredTake(result.observed, { floor: SIGNAL_FLOOR });
  const artifact = {
    schemaVersion: 1,
    artifact: 'KR-stored-take-probe',
    producedAt: new Date().toISOString(),
    observerBuild: launched.heartbeatBuild,
    signalFloor: SIGNAL_FLOOR,
    steps: steps.map(({ value, ...rest }) => ({ ...rest, value })),
    evidence: result.evidence,
    beatPeaks: result.observed?.beatPeaks ?? null,
    polls: result.observed?.polls ?? result.polls,
    judgement,
    ...(result.error ? { error: result.error } : {}),
  };
  await mkdir(OUT, { recursive: true });
  await writeFile(ARTIFACT, `${JSON.stringify(artifact, null, 2)}\n`);
  return artifact;
}

if (process.argv[1] === new URL(import.meta.url).pathname) {
  try {
    const artifact = await runStoredTakeProbe();
    process.stdout.write(`${JSON.stringify({
      judgement: artifact.judgement, beatPeaks: artifact.beatPeaks, evidence: artifact.evidence,
      error: artifact.error ?? null, failed: artifact.steps.filter(({ ok }) => !ok),
    }, null, 2)}\n`);
  } catch (error) {
    process.stderr.write(`${error?.stack ?? error}\n`);
    process.exitCode = 2;
  }
}
