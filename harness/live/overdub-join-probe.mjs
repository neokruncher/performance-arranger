// Series OD, rule 1 (maintainer, 2026-10-01 night): can a DUB follow a REC with no
// bar between them? The compiler refuses an OVERDUB on the bar a REC of the
// same loop ends (`overdub.after_record`) on a design-time caution: the
// window's switch goes on 20 ms before its bar, while the take is in the
// last 20 ms of its fixed-length recording. Live's behaviour at that bar
// with session record on has never been measured.
//
// Hypothesis, stated before the boot: the fixed length belongs to the fire,
// not to the switch — the take closes on its bar and loops, and because the
// lane is still armed under session record the notes arriving next are
// written into the looping take (the clip stays 8 beats and gains the next
// bar's notes). The alternative: Live keeps the take recording past its
// length (the clip grows past 8 beats, is_recording stays true).
//
// Method: an armed MIDI lane fed by a one-bar clip (two notes a bar, 0.3 and
// 2.7, routed in Pre FX), a two-bar fixed-length record, and the switch
// thrown in two orders — (A) ON a bar before the fire, held through the end
// bar and one bar beyond; (B) ON 20 ms before the end bar (today's lead).
// Measured: the beat the slot stopped reading is_recording, the clip's
// length and note count one bar after the end bar (4 = take only; 6 = the
// next bar dubbed in), and the same after the OFF.
//
// usage: node harness/live/overdub-join-probe.mjs
//   Requires stopped Live and an unlocked screen; the test build staged by
//   release-refresh --offline. Writes harness/out/overdub-join-probe.json.
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { REPO_ROOT, TEST_SET } from './config.mjs';
import { loadArranger, resetHarnessSet } from './live.mjs';
import { assertScreenUnlocked, liveIsRunning } from './process.mjs';
import { quitVerifiedLive } from './quit-live.mjs';
import { RealLiveAdapter } from './real-live-adapter.mjs';
import { launchCanonicalTestSet } from './launch-test-set.mjs';
import { shutdownShellRuntime, waitForHealthyRuntime, waitForRuntimeHandoff } from './shell-runtime.mjs';
import { STAGING_MODES, stageAuthorized } from './staging.mjs';

const ARTIFACT = path.join(REPO_ROOT, 'harness', 'out', 'overdub-join-probe.json');
const TEMPO = 120;
const BAR = 4;
const TAKE_BEATS = 2 * BAR;
const TAKE = 'ARR-OD-Take';
const FEED = 'ARR-OD-Feed';
const FEED_NOTES = [{ pitch: 60, startTime: 0.3, duration: 0.2 }, { pitch: 62, startTime: 2.7, duration: 0.2 }];
const LEAD = 0.02;

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitUntilBeat(adapter, target) {
  const deadline = Date.now() + 30_000;
  let transport = await adapter.getTransport();
  while (transport.beats < target && Date.now() < deadline) {
    await delay(5);
    transport = await adapter.getTransport();
  }
  return transport.beats;
}

async function settle(adapter, expected) {
  const deadline = Date.now() + 6_000;
  while (Date.now() < deadline) {
    if ((await adapter.command('getSessionRecord')) === expected) return (await adapter.getTransport()).beats;
    await delay(10);
  }
  return null;
}

/** Poll the take's slot until is_recording reads false (or the deadline beat). */
async function recordingEnd(adapter, deadlineBeat) {
  let beats = (await adapter.getTransport()).beats;
  while (beats < deadlineBeat) {
    const slot = await adapter.getSlot(TAKE, 0);
    beats = (await adapter.getTransport()).beats;
    if (slot.hasClip && !slot.isRecording) return { beat: beats, lengthBeats: slot.lengthBeats, isPlaying: slot.isPlaying };
    await delay(10);
  }
  return null;
}

async function readTake(adapter) {
  const slot = await adapter.getSlot(TAKE, 0);
  const read = slot.hasClip ? await adapter.command('getClipNotes', TAKE, 0, { limit: 64 }) : { count: 0, notes: [] };
  return { hasClip: slot.hasClip, isRecording: slot.isRecording, isPlaying: slot.isPlaying, lengthBeats: slot.lengthBeats, count: read.count, starts: (read.notes ?? []).map((n) => (Array.isArray(n) ? n[1] : n.start)) };
}

async function runCase(adapter, order) {
  const result = { order };
  const now = await adapter.getTransport();
  const base = Math.ceil(now.beats / BAR) * BAR + 2 * BAR; // the take's first bar line
  const end = base + TAKE_BEATS; // the bar line the take ends on
  result.base = base;
  result.end = end;
  if (order === 'on-before-fire') {
    await waitUntilBeat(adapter, base - BAR + 1);
    await adapter.command('setSessionRecord', true);
    result.onSettledBeat = await settle(adapter, true);
  }
  await waitUntilBeat(adapter, base - 1);
  await adapter.fireSlot(TAKE, 0, { recordLengthBeats: TAKE_BEATS, quantization: 'bar' });
  result.firedAt = (await adapter.getTransport()).beats;
  if (order === 'on-at-lead') {
    await waitUntilBeat(adapter, end - LEAD);
    result.onWroteAt = (await adapter.getTransport()).beats;
    await adapter.command('setSessionRecord', true);
    result.onSettledBeat = await settle(adapter, true);
  }
  // Boot three (2026-10-01): the clip did not grow in either order, but the
  // feed's notes fall exactly where the take already has them, so a dubbed
  // bar is invisible by count. From the end bar on, the feed sends one new,
  // distinct note per case; the take gains it only if the dub is live.
  await waitUntilBeat(adapter, end + 0.1);
  const marker = order === 'on-before-fire' ? { pitch: 67, startTime: 1.5, duration: 0.2 } : { pitch: 69, startTime: 3.5, duration: 0.2 };
  await adapter.command('addMidiNotes', FEED, 0, [marker]);
  result.marker = marker;
  result.recordingEnd = await recordingEnd(adapter, end + 2 * BAR);
  await waitUntilBeat(adapter, end + BAR + 0.5);
  result.afterOneBar = await readTake(adapter);
  await adapter.command('setSessionRecord', false);
  result.offSettledBeat = await settle(adapter, false);
  await waitUntilBeat(adapter, end + 2 * BAR + 0.5);
  result.afterOff = await readTake(adapter);
  await adapter.stopTrackNow(TAKE).catch(() => {});
  await adapter.deleteClip(TAKE, 0).catch(() => {});
  await waitUntilBeat(adapter, end + 3 * BAR);
  return result;
}

async function run() {
  await assertScreenUnlocked('the overdub-join probe');
  if (await liveIsRunning()) throw new Error('BLOCKED: the probe requires stopped Live');
  const proof = { schemaVersion: 1, recordedAtIso: new Date().toISOString(), tempo: TEMPO, cases: [] };
  const launched = await launchCanonicalTestSet();
  proof.observerBuild = launched.heartbeatBuild;
  let staging;
  try {
    staging = await stageAuthorized({ mode: STAGING_MODES.DEVELOPMENT_TEST, expectedSetPath: TEST_SET });
    const startedAt = Date.now();
    await loadArranger(TEST_SET);
    const handoff = await waitForRuntimeHandoff({ notBeforeUnixMs: startedAt });
    const state = await waitForHealthyRuntime(handoff, 30_000);
    if (state.harnessCommands !== true) throw new Error('BLOCKED: the probe needs the harness runtime (/cmd)');
    const adapter = new RealLiveAdapter(handoff, { source: TAKE });
    await adapter.setTempo(TEMPO);
    await adapter.setTimeSignature(4, 4);
    await adapter.ensureSceneCount(2);
    await adapter.createMidiTrack(FEED);
    await adapter.createMidiTrack(TAKE);
    await adapter.createMidiClip(FEED, 0, { lengthBeats: BAR, name: 'feed' });
    await adapter.command('addMidiNotes', FEED, 0, FEED_NOTES);
    await adapter.configureTrack(TAKE, { inputRouting: FEED, inputSubRouting: 'Pre FX', monitorState: 'off' });
    await adapter.setMonitor(FEED, 'off');
    await adapter.setSongTime(0);
    await adapter.play();
    await adapter.fireSlot(FEED, 0, { quantization: 'bar' });
    await adapter.arm(TAKE, true);
    await adapter.waitForBeats(BAR + 1);
    for (const order of ['on-before-fire', 'on-at-lead']) {
      proof.cases.push(await runCase(adapter, order));
    }
    await adapter.command('setSessionRecord', false).catch(() => {});
    await adapter.arm(TAKE, false).catch(() => {});
    await adapter.stop();
    for (const name of [TAKE, FEED]) { try { await adapter.deleteTrackByName(name); } catch { /* discarded on quit */ } }
  } catch (error) {
    proof.failed = { code: error?.code ?? 'unknown', message: error?.message, details: error?.details ?? null };
  } finally {
    await writeFile(ARTIFACT, `${JSON.stringify(proof, null, 2)}\n`, 'utf8').catch(() => {});
    await shutdownShellRuntime().catch(() => {});
    await resetHarnessSet(TEST_SET).catch((error) => { proof.resetFailed = error?.message; });
    await quitVerifiedLive({ expectedLoadedBuild: launched.heartbeatBuild, expectedSetPath: TEST_SET })
      .catch((error) => { proof.quitFailed = error?.message; });
    await staging?.restoreProduction().catch((error) => { proof.restoreStagingFailed = error?.message; });
  }
  await writeFile(ARTIFACT, `${JSON.stringify(proof, null, 2)}\n`, 'utf8');
  return proof;
}

try {
  const proof = await run();
  if (proof.failed) process.stdout.write(`FAILED after ${proof.cases.length} cases: ${JSON.stringify(proof.failed)}\n`);
  for (const c of proof.cases) {
    process.stdout.write(`${c.order.padEnd(16)} take ${c.base}-${c.end}  marker ${c.marker?.pitch}@${c.marker?.startTime}  on settled @${c.onSettledBeat}  recording ended ${c.recordingEnd ? `@${c.recordingEnd.beat.toFixed(3)} len ${c.recordingEnd.lengthBeats}` : 'NEVER'}\n`);
    process.stdout.write(`  one bar after end: ${JSON.stringify(c.afterOneBar)}\n`);
    process.stdout.write(`  off settled @${c.offSettledBeat}; after off: ${JSON.stringify(c.afterOff)}\n`);
  }
  process.stdout.write(`\nartifact: ${ARTIFACT}\n`);
} catch (error) {
  process.stderr.write(`${error.message}\n`);
  process.exitCode = 2;
}
