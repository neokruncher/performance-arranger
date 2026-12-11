// Overdub spike (maintainer, 2026-09-30): can Live's Session Record overdub a
// playing Session MIDI clip through the LOM, and what else does it touch?
//
// Hypothesis, stated before the boot. Setting `Song.session_record` to 1
// while a MIDI clip plays on an ARMED track adds the notes arriving at that
// track's input into the playing clip, and setting it back to 0 ends the
// overdub with the clip still looping. Nothing offline answers it: FakeLive
// has no session record, and the only overdub this repository has ever run
// is a second lane recording a fresh clip.
//
// Questions the artifact answers:
//   Q1  does the playing clip on the armed target lane take the feed's notes?
//   Q2  do the on and off land immediately or on the bar line? (the feed's
//       notes sit at 0.3 and 2.7 of every bar; the switch is thrown at beat 1
//       of a bar, so an immediate start captures 2.7 of that bar and a
//       bar-quantized one starts at 0.3 of the next)
//   Q3  does Live's record quantization move the notes? (0.3 stays 0.3 or
//       lands on a grid)
//   Q4  does an OTHER armed lane with a playing clip take the notes too?
//   Q5  does an OTHER armed lane with empty slots start a new clip, and where?
//   Q6  with the other lanes disarmed for the window, do they stay clean, and
//       what does a bulk disarm / re-arm cost?
//   Q7  does the target clip keep playing and looping across on and off?
//
// usage: node harness/live/session-record-probe.mjs
//   Requires stopped Live, an unlocked screen and the test build staged by
//   release-refresh --offline on a bridge that carries setSessionRecord.
//   Writes harness/out/session-record-probe.json. The artifact is the answer;
//   the exit status is the probe's own health.
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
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

const ARTIFACT = path.join(REPO_ROOT, 'harness', 'out', 'session-record-probe.json');
const TEMPO = 120;
const BAR = 4;
const FEED = 'ARR-OD-Feed';
const TARGET = 'ARR-OD-Target';
const OTHER_PLAYING = 'ARR-OD-OtherPlaying';
const OTHER_EMPTY = 'ARR-OD-OtherEmpty';
const TRACKS = [FEED, TARGET, OTHER_PLAYING, OTHER_EMPTY];
const TARGET_LENGTH = 2 * BAR; // one target cycle = two bars
const FEED_NOTES = [
  { pitch: 72, startTime: 0.3, duration: 0.2 },
  { pitch: 74, startTime: 2.7, duration: 0.2 },
];

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function attempt(label, fn) {
  const startedAt = Date.now();
  try {
    const result = await fn();
    return { label, ok: true, elapsedMs: Date.now() - startedAt, result };
  } catch (error) {
    return {
      label,
      ok: false,
      elapsedMs: Date.now() - startedAt,
      code: error?.code ?? 'unknown',
      message: error?.message,
      details: error?.details ?? null,
    };
  }
}

async function slot(adapter, track, index) {
  try {
    const { isPlaying, isRecording, isTriggered, hasClip, lengthBeats, name } = await adapter.getSlot(track, index);
    return { isPlaying, isRecording, isTriggered, hasClip, lengthBeats, name };
  } catch (error) {
    return { error: error?.code ?? 'unknown' };
  }
}

async function notes(adapter, track, index) {
  try {
    const read = await adapter.command('getClipNotes', track, index, { limit: 64 });
    return { count: read.count, lengthBeats: read.lengthBeats, notes: read.notes };
  } catch (error) {
    return { error: error?.code ?? 'unknown' };
  }
}

/** Wait until the transport sits at `phase` beats into a bar (±0.1). */
async function waitForPhase(adapter, phase) {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    const transport = await adapter.getTransport();
    const current = ((transport.beats % BAR) + BAR) % BAR;
    if (Math.abs(current - phase) < 0.1) return transport;
    await delay(10);
  }
  throw new Error(`transport never reached phase ${phase}`);
}

async function window(adapter, record, { label, disarm }) {
  const entry = { label, disarm };
  if (disarm) {
    entry.disarmOthers = await attempt('armTracks(false)', () => adapter.armTracks([OTHER_PLAYING, OTHER_EMPTY], false));
  }
  entry.targetBefore = await slot(adapter, TARGET, 0);
  entry.notesBefore = {
    target: await notes(adapter, TARGET, 0),
    otherPlaying: await notes(adapter, OTHER_PLAYING, 0),
  };
  // Throw the switch at beat 1 of a bar: an immediate start takes the 2.7
  // note of this bar, a bar-quantized one starts with 0.3 of the next.
  const atOn = await waitForPhase(adapter, 1);
  entry.on = await attempt('setSessionRecord(true)', () => adapter.command('setSessionRecord', true));
  entry.transportAtOn = atOn.beats;
  entry.duringOn = {
    transport: await adapter.getTransport(),
    target: await slot(adapter, TARGET, 0),
    otherEmptySlots: await Promise.all([0, 1, 2, 3].map((index) => slot(adapter, OTHER_EMPTY, index))),
  };
  await adapter.waitForBeats(BAR);
  entry.midWindow = {
    sessionRecord: await adapter.command('getSessionRecord'),
    target: await slot(adapter, TARGET, 0),
    targetNotes: await notes(adapter, TARGET, 0),
    otherPlaying: await slot(adapter, OTHER_PLAYING, 0),
    otherEmptySlots: await Promise.all([0, 1, 2, 3].map((index) => slot(adapter, OTHER_EMPTY, index))),
  };
  await adapter.waitForBeats(TARGET_LENGTH - BAR); // one full target cycle with the switch on
  const atOff = await adapter.getTransport();
  entry.off = await attempt('setSessionRecord(false)', () => adapter.command('setSessionRecord', false));
  entry.transportAtOff = atOff.beats;
  entry.afterOff = {
    transport: await adapter.getTransport(),
    target: await slot(adapter, TARGET, 0),
    targetNotes: await notes(adapter, TARGET, 0),
    otherPlaying: await slot(adapter, OTHER_PLAYING, 0),
    otherPlayingNotes: await notes(adapter, OTHER_PLAYING, 0),
    otherEmptySlots: await Promise.all([0, 1, 2, 3].map((index) => slot(adapter, OTHER_EMPTY, index))),
  };
  // Live may commit the overdub late; read again one bar on.
  await adapter.waitForBeats(BAR);
  entry.oneBarLater = {
    target: await slot(adapter, TARGET, 0),
    targetNotes: await notes(adapter, TARGET, 0),
    otherPlayingNotes: await notes(adapter, OTHER_PLAYING, 0),
    otherEmptySlots: await Promise.all([0, 1, 2, 3].map((index) => slot(adapter, OTHER_EMPTY, index))),
  };
  if (disarm) {
    entry.rearmOthers = await attempt('armTracks(true)', () => adapter.armTracks([OTHER_PLAYING, OTHER_EMPTY], true));
  }
  // Stop anything a stray new clip started on the empty lane, so the next
  // window starts from the same state.
  for (const index of [0, 1, 2, 3]) {
    const state = entry.oneBarLater.otherEmptySlots[index];
    if (state.hasClip) {
      entry.cleanupEmptyLane = entry.cleanupEmptyLane ?? [];
      entry.cleanupEmptyLane.push({ index, notes: await notes(adapter, OTHER_EMPTY, index), stop: await attempt('stopTrackNow', () => adapter.stopTrackNow(OTHER_EMPTY)), del: await attempt('deleteClip', () => adapter.deleteClip(OTHER_EMPTY, index)) });
    }
  }
  record.windows.push(entry);
  return entry;
}

async function run() {
  await assertScreenUnlocked('the session-record probe');
  if (await liveIsRunning()) throw new Error('BLOCKED: the probe requires stopped Live');

  const proof = { schemaVersion: 1, recordedAtIso: new Date().toISOString(), tempo: TEMPO, windows: [] };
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
    proof.liveVersion = state.liveVersion ?? null;

    const adapter = new RealLiveAdapter(handoff, { source: FEED });
    await adapter.setTempo(TEMPO);
    await adapter.setTimeSignature(4, 4);
    await adapter.ensureSceneCount(4);
    for (const name of TRACKS) await adapter.createMidiTrack(name);

    // The feed: a one-bar clip whose notes reach the lanes through MIDI input
    // routing from the feed track (the way a lane records from a Source).
    await adapter.createMidiClip(FEED, 0, { lengthBeats: BAR, name: 'feed' });
    await adapter.command('addMidiNotes', FEED, 0, FEED_NOTES);
    proof.feedNotes = await notes(adapter, FEED, 0);

    proof.routing = [];
    for (const name of [TARGET, OTHER_PLAYING, OTHER_EMPTY]) {
      proof.routing.push({ name, ...(await attempt('configureTrack', () => adapter.configureTrack(name, { inputRouting: FEED, monitorState: 'off' }))) });
    }
    let inspected = await adapter.inspectTracks([TARGET, OTHER_PLAYING, OTHER_EMPTY], { routings: true });
    proof.inspectedAfterRoute = inspected.map(({ name, inputRouting, inputSubRouting, availableInputSubRoutings, monitoringState }) => ({ name, inputRouting, inputSubRouting, availableInputSubRoutings, monitoringState }));
    // Boot one captured nothing on the target: pick the sub-routing explicitly
    // (the first channel Live offers for a track source) and say which.
    const subRoutings = inspected[0]?.availableInputSubRoutings ?? [];
    const chosenSub = process.argv.find((a) => a.startsWith('--sub='))?.split('=')[1] ?? subRoutings[0];
    proof.subRouting = { available: subRoutings, chosen: chosenSub ?? null };
    if (chosenSub) {
      for (const name of [TARGET, OTHER_PLAYING, OTHER_EMPTY]) {
        proof.routing.push({ name, ...(await attempt('configureTrack(sub)', () => adapter.configureTrack(name, { inputRouting: FEED, inputSubRouting: chosenSub, monitorState: 'off' }))) });
      }
      inspected = await adapter.inspectTracks([TARGET, OTHER_PLAYING, OTHER_EMPTY], { routings: true });
      proof.inspectedAfterSub = inspected.map(({ name, inputRouting, inputSubRouting, monitoringState }) => ({ name, inputRouting, inputSubRouting, monitoringState }));
    }

    await adapter.createMidiClip(TARGET, 0, { lengthBeats: TARGET_LENGTH, name: 'target' });
    await adapter.command('addMidiNotes', TARGET, 0, [{ pitch: 60, startTime: 0, duration: 0.5 }, { pitch: 64, startTime: 4, duration: 0.5 }]);
    await adapter.createMidiClip(OTHER_PLAYING, 0, { lengthBeats: BAR, name: 'other' });
    await adapter.command('addMidiNotes', OTHER_PLAYING, 0, [{ pitch: 48, startTime: 0, duration: 0.5 }]);

    proof.arm = await attempt('armTracks(all,true)', () => adapter.armTracks([TARGET, OTHER_PLAYING, OTHER_EMPTY], true));
    proof.sessionRecordAtStart = await adapter.command('getSessionRecord');

    await adapter.setSongTime(0);
    await adapter.play();
    await adapter.fireSlots([
      { track: FEED, slot: 0, options: { quantization: 'bar' } },
      { track: TARGET, slot: 0, options: { quantization: 'bar' } },
      { track: OTHER_PLAYING, slot: 0, options: { quantization: 'bar' } },
    ]);
    await adapter.waitForBeats(BAR);
    await adapter.waitForBeats(BAR);
    proof.playing = {
      feed: await slot(adapter, FEED, 0),
      target: await slot(adapter, TARGET, 0),
      otherPlaying: await slot(adapter, OTHER_PLAYING, 0),
    };

    // Delivery control: an ordinary bar-quantized fixed-length record on the
    // target's slot 1 (the REC path, proved). Its notes say whether the feed
    // reaches the lane at all; the overdub windows are read against that.
    await waitForPhase(adapter, 3);
    proof.deliveryRec = await attempt('fireSlot(record)', () => adapter.fireSlot(TARGET, 1, { recordLengthBeats: BAR, quantization: 'bar' }));
    await adapter.waitForBeats(BAR + 1);
    await adapter.waitForBeats(BAR);
    proof.deliveryRecSlot = await slot(adapter, TARGET, 1);
    proof.deliveryRecNotes = await notes(adapter, TARGET, 1);
    // Live relaunches a finished fixed-length record into playback on the same
    // track, which stops the target clip in slot 0: put slot 0 back.
    await attempt('deleteClip(rec)', () => adapter.deleteClip(TARGET, 1));
    await adapter.fireSlots([{ track: TARGET, slot: 0, options: { quantization: 'bar' } }]);
    await adapter.waitForBeats(BAR);
    await adapter.waitForBeats(BAR);
    proof.targetRelaunched = await slot(adapter, TARGET, 0);

    await window(adapter, proof, { label: 'others disarmed', disarm: true });
    await window(adapter, proof, { label: 'all armed', disarm: false });
    proof.sessionRecordAtEnd = await adapter.command('getSessionRecord');
    await adapter.stop();
    for (const name of TRACKS) {
      try { await adapter.deleteTrackByName(name); } catch { /* guarded quit discards the Set */ }
    }
  } finally {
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
  process.stdout.write(`sub-routing ${JSON.stringify(proof.subRouting)}\n`);
  process.stdout.write(`delivery REC: slot ${JSON.stringify(proof.deliveryRecSlot)} notes ${JSON.stringify(proof.deliveryRecNotes)}\n`);
  for (const w of proof.windows) {
    process.stdout.write(`\n== ${w.label} ==\n`);
    process.stdout.write(`on  @${w.transportAtOn?.toFixed(2)} ${w.on.ok ? 'ok' : `FAILED ${w.on.code}`} ${JSON.stringify(w.on.result ?? w.on.details ?? {})}\n`);
    process.stdout.write(`mid: sessionRecord ${w.midWindow.sessionRecord} target rec ${w.midWindow.target.isRecording} notes ${w.midWindow.targetNotes.count} other rec ${w.midWindow.otherPlaying.isRecording} empty ${JSON.stringify(w.midWindow.otherEmptySlots.map((s) => s.isRecording))}\n`);
    process.stdout.write(`off @${w.transportAtOff?.toFixed(2)} ${w.off.ok ? 'ok' : `FAILED ${w.off.code}`}\n`);
    process.stdout.write(`target notes before ${w.notesBefore.target.count} -> after ${w.afterOff.targetNotes.count} -> +1 bar ${w.oneBarLater.targetNotes.count}: ${JSON.stringify(w.oneBarLater.targetNotes.notes)}\n`);
    process.stdout.write(`other playing notes before ${w.notesBefore.otherPlaying.count} -> +1 bar ${w.oneBarLater.otherPlayingNotes.count}\n`);
    process.stdout.write(`other empty slots +1 bar: ${JSON.stringify(w.oneBarLater.otherEmptySlots.map((s) => s.hasClip))}\n`);
    process.stdout.write(`target playing during/after/+1: ${w.duringOn.target.isPlaying}/${w.afterOff.target.isPlaying}/${w.oneBarLater.target.isPlaying}\n`);
    if (w.disarmOthers) process.stdout.write(`disarm ${w.disarmOthers.elapsedMs}ms rearm ${w.rearmOthers?.elapsedMs}ms\n`);
    for (const c of w.cleanupEmptyLane ?? []) process.stdout.write(`stray clip slot ${c.index}: ${JSON.stringify(c.notes)}\n`);
  }
  process.stdout.write(`\nartifact: ${ARTIFACT}\n`);
} catch (error) {
  process.stderr.write(`${error.message}\n`);
  process.exitCode = 2;
}
