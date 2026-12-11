// Series OD (maintainer, 2026-10-01 night, stacked dubs on the rig): "the prior
// dub isn't played for the next one — I only hear all the dubs on the first
// PLAY after the last dub." In a REC→DUB join the clip read `is_recording`
// through the window (overdub-join-probe) — the notes landed in the 8-beat
// loop, but a clip that is still *recording* may not play back what it has
// recorded, where a true overdub on a *playing* clip does.
//
// Hypothesis, stated before the boot: with the switch on before or 20 ms
// before the take's end bar (orders A and B, the join as shipped) the loop
// is SILENT while the switch stays on and sounds only after the off; with
// the switch written just AFTER the end bar (order C) or over a clip that
// has been playing a while (order D, a dub after a PLAY), the loop sounds
// through the window. If so, a joined window must write its on after the
// line, at the cost of the first few tens of ms of the first dub bar.
//
// Method: an armed MIDI lane, Monitor Off (so the feed is NOT monitored —
// only clip playback leaves the lane), its MIDI output into a separate,
// unarmed instrument track with an Operator (the rig's lane → Source
// shape; boot four had the Operator on the armed lane itself and heard
// nothing, control included), fed two notes a bar
// (0.3, 2.7) by a one-bar clip routed in Pre FX; a two-bar fixed-length
// take. The instrument track's output meter and the lane's own meters are
// polled every 50 ms (boots four and five printed Main to a file and read
// silence, control included — the meters are read straight off the LOM);
// per-beat maxima from the take's first bar: bars 1–2 the take, bars 3–4
// the window (the question), bars 5–6 after the off (the control: the clip
// plays and the Operator sounds). Boot eight: the window is two loop cycles,
// and a marker note fed from the window's first beat tells the current
// period's dub from the take — played back on pass three or not.
//
// usage: node harness/live/overdub-audible-probe.mjs
//   Requires stopped Live and an unlocked screen; the test build staged by
//   release-refresh --offline. Writes harness/out/overdub-audible-probe.json.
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

const ARTIFACT = path.join(REPO_ROOT, 'harness', 'out', 'overdub-audible-probe.json');
const TEMPO = 120;
const BAR = 4;
const TAKE_BEATS = 2 * BAR;
const TAKE = 'ARR-OD-Take';
const FEED = 'ARR-OD-Feed';
const INST = 'ARR-OD-Inst';
const FEED_NOTES = [{ pitch: 60, startTime: 0.3, duration: 0.2 }, { pitch: 62, startTime: 2.7, duration: 0.2 }];
const MARKER = { pitch: 67, startTime: 1.5, duration: 0.2 };
const LEAD = 0.02;
// 'control': a made clip played on the lane, no switch — proves the ears.
const ORDERS = ['control', 'on-before-fire', 'on-at-lead', 'on-after-line', 'on-over-playing'];

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitUntilBeat(adapter, target) {
  const deadline = Date.now() + 40_000;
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

// The adapter's write throws after 25 polls (250 ms) if the read-back has not
// landed; the join probe's offs settled in 130–300 ms. Write, then wait.
const write = (adapter, enabled) => adapter.command('setSessionRecord', enabled).catch(() => null);

const peaksOf = (perBeat, indices) => indices.map((index) => perBeat?.[index] ?? null);

const mean = (values) => (values.length ? values.reduce((sum, v) => sum + v, 0) / values.length : null);

async function runCase(adapter, order) {
  const result = { order };
  const now = await adapter.getTransport();
  const base = Math.ceil(now.beats / BAR) * BAR + 2 * BAR; // the take's first bar line
  const end = base + TAKE_BEATS;
  // Two loop cycles under the switch (boot eight: one cycle holds no second
  // pass of a note dubbed in it), then a bar of the off.
  const off = end + 4 * BAR;
  result.base = base;
  result.end = end;
  // Meter sampler: runs until the case ends, bucketed per beat from base.
  const samples = [];
  let sampling = true;
  const sampler = (async () => {
    while (sampling) {
      const [transport, inst, lane] = await Promise.all([
        adapter.getTransport(),
        adapter.command('getTrackMeter', INST).catch(() => null),
        adapter.command('getTrackMeter', TAKE).catch(() => null),
      ]);
      samples.push({ beat: transport.beats, inst: inst?.output ?? null, laneOut: lane?.output ?? null, laneIn: lane?.input ?? null });
      await delay(50);
    }
  })();
  if (order === 'on-before-fire') {
    await waitUntilBeat(adapter, base - BAR + 1);
    await write(adapter, true);
    result.onSettledBeat = await settle(adapter, true);
  }
  await waitUntilBeat(adapter, base - 1);
  if (order === 'control') await adapter.fireSlot(TAKE, 1, { quantization: 'bar' });
  else await adapter.fireSlot(TAKE, 0, { recordLengthBeats: TAKE_BEATS, quantization: 'bar' });
  if (order === 'on-at-lead') {
    await waitUntilBeat(adapter, end - LEAD);
    await write(adapter, true);
    result.onSettledBeat = await settle(adapter, true);
  } else if (order === 'on-after-line') {
    await waitUntilBeat(adapter, end + 0.05);
    await write(adapter, true);
    result.onSettledBeat = await settle(adapter, true);
  } else if (order === 'on-over-playing') {
    // A dub after a bar of PLAY: the clip has been playing a bar when the
    // switch goes on. Bars 3 (play) and 4 (window) are both measured.
    await waitUntilBeat(adapter, end + BAR - LEAD);
    await write(adapter, true);
    result.onSettledBeat = await settle(adapter, true);
  }
  // Boot six: the base take's notes leave the lane through the window in
  // every order; the feed's notes sit where the take's are, so a fresh dub
  // is invisible. From the window's first beat the feed also sends a marker
  // at 1.5: recorded on that pass (beat 9 of 24, or 13 for the over-playing
  // case), it is PLAYED BACK on the next pass (beat 13) only if Live plays
  // the current period's dubs; after the off (17, 21) it must sound.
  const windowStart = order === 'on-over-playing' ? end + BAR : end;
  await waitUntilBeat(adapter, windowStart + 0.1);
  await adapter.command('addMidiNotes', FEED, 0, [MARKER]);
  await waitUntilBeat(adapter, end + 1);
  result.duringWindow = await adapter.getSlot(TAKE, order === 'control' ? 1 : 0);
  await waitUntilBeat(adapter, off - LEAD);
  await write(adapter, false);
  result.offSettledBeat = await settle(adapter, false);
  await waitUntilBeat(adapter, off + 2 * BAR);
  sampling = false;
  await sampler;
  const perBeat = (key) => Array.from({ length: 8 * BAR }, (_, index) => {
    const inBeat = samples.filter((sample) => sample.beat >= base + index && sample.beat < base + index + 1 && Number.isFinite(sample[key]));
    return inBeat.length ? Number(Math.max(...inBeat.map((sample) => sample[key])).toFixed(3)) : null;
  });
  const peaks = perBeat('inst');
  result.beatPeaks = peaks;
  result.laneOutPerBeat = perBeat('laneOut');
  result.laneInPerBeat = perBeat('laneIn');
  result.samples = samples.length;
  result.bars = {
    take: mean(peaks.slice(0, 8).filter(Number.isFinite)),
    window: mean(peaks.slice(8, 24).filter(Number.isFinite)),
    afterOff: mean(peaks.slice(24, 32).filter(Number.isFinite)),
  };
  result.after = await adapter.getSlot(TAKE, order === 'control' ? 1 : 0);
  // Loop positions 1.5 and 5.5 fall on beats 9/13 (pass two, where the
  // marker is recorded), 17/21 (pass three, still under the switch: played
  // back only if Live plays this period's dubs) and 25/29 (after the off).
  // The over-playing case opens at 12: recorded at 13, passes 17/21 in the
  // window, 25/29 after.
  result.marker = {
    recordedPass: peaksOf(result.laneOutPerBeat, order === 'on-over-playing' ? [13] : [9, 13]),
    nextPassInWindow: peaksOf(result.laneOutPerBeat, [17, 21]),
    afterOff: peaksOf(result.laneOutPerBeat, [25, 29]),
    base: peaksOf(result.laneOutPerBeat, [8, 10, 12, 14, 16, 18, 20, 22]),
  };
  await adapter.stopTrackNow(TAKE).catch(() => {});
  if (order !== 'control') await adapter.deleteClip(TAKE, 0).catch(() => {});
  // A fresh feed without the marker for the next case, playing again.
  await adapter.stopTrackNow(FEED).catch(() => {});
  await adapter.deleteClip(FEED, 0);
  await adapter.createMidiClip(FEED, 0, { lengthBeats: BAR, name: 'feed' });
  await adapter.command('addMidiNotes', FEED, 0, FEED_NOTES);
  await adapter.fireSlot(FEED, 0, { quantization: 'bar' });
  await waitUntilBeat(adapter, off + 3 * BAR);
  return result;
}

async function run() {
  await assertScreenUnlocked('the overdub-audible probe');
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
    await adapter.ensureSceneCount(8);
    await adapter.createMidiTrack(FEED);
    await adapter.createMidiTrack(TAKE);
    await adapter.createMidiTrack(INST);
    await adapter.ensureStockDevice(INST, 'Operator');
    await adapter.setMonitor(INST, 'in');
    await adapter.createMidiClip(FEED, 0, { lengthBeats: BAR, name: 'feed' });
    await adapter.command('addMidiNotes', FEED, 0, FEED_NOTES);
    await adapter.createMidiClip(TAKE, 1, { lengthBeats: BAR, name: 'control' });
    await adapter.command('addMidiNotes', TAKE, 1, FEED_NOTES);
    await adapter.configureTrack(TAKE, { inputRouting: FEED, inputSubRouting: 'Pre FX', monitorState: 'off', outputRouting: INST });
    proof.routing = await adapter.inspectTrack(TAKE);
    await adapter.setMonitor(FEED, 'off');
    await adapter.setSongTime(0);
    await adapter.play();
    await adapter.fireSlot(FEED, 0, { quantization: 'bar' });
    await adapter.arm(TAKE, true);
    await adapter.waitForBeats(BAR + 1);
    for (const order of ORDERS) proof.cases.push(await runCase(adapter, order));
    await adapter.command('setSessionRecord', false).catch(() => {});
    await adapter.arm(TAKE, false).catch(() => {});
    await adapter.stop();
    for (const name of [TAKE, FEED, INST]) { try { await adapter.deleteTrackByName(name); } catch { /* discarded on quit */ } }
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
  if (proof.routing) process.stdout.write(`lane routing: in ${proof.routing.inputRouting}/${proof.routing.inputSubRouting} out ${proof.routing.outputRouting} monitor ${proof.routing.monitorState}\n`);
  for (const c of proof.cases) {
    process.stdout.write(`${c.order.padEnd(16)} take ${c.base}-${c.end}  on @${c.onSettledBeat}  off @${c.offSettledBeat}  during: rec=${c.duringWindow?.isRecording} play=${c.duringWindow?.isPlaying}  mean peak take ${c.bars?.take?.toFixed(4)} | window ${c.bars?.window?.toFixed(4)} | after off ${c.bars?.afterOff?.toFixed(4)}\n`);
    process.stdout.write(`  lane MIDI out per beat: ${JSON.stringify(c.laneOutPerBeat)}  (${c.samples} samples)\n  marker: recorded-pass ${JSON.stringify(c.marker?.recordedPass)} next-pass-in-window ${JSON.stringify(c.marker?.nextPassInWindow)} after-off ${JSON.stringify(c.marker?.afterOff)} | base in window ${JSON.stringify(c.marker?.base)}\n`);
  }
  process.stdout.write(`\nartifact: ${ARTIFACT}\n`);
} catch (error) {
  process.stderr.write(`${error.message}\n`);
  process.exitCode = 2;
}
