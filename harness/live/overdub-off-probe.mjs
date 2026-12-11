// Series OD, ODR finding (2026-10-01): on the maintainer's rig the session-record OFF
// written 0.02 beat before the window's end bar was refused by Live for a
// whole bar — seven polled writes — and landed at the NEXT bar line
// (28.0 wanted, 32.02 got, twice). The spike's off, written mid-bar, had been
// immediate. So where in the bar the off is written decides whether Live
// applies it at once or quantizes it a bar later.
//
// Hypothesis, stated before the boot: an off written inside Live's pre-roll
// before a bar line (the last few tens of ms) is treated as a quantized
// change and applied one bar later; written earlier in the bar, or just
// after the line, it is immediate. The lead the engine uses must be larger
// than that pre-roll, or sit after the line.
//
// Method: one armed MIDI lane playing a clip (a recorded take, as on the rig;
// a created clip once, as a control), the switch on mid-bar, then off at a
// chosen phase relative to a bar line two bars on, and the beat at which
// `session_record` actually reads false. Phases swept: -0.5, -0.25, -0.1,
// -0.05, -0.02, +0.02, +0.1 beats (negative = before the line).
//
// usage: node harness/live/overdub-off-probe.mjs
//   Requires stopped Live and an unlocked screen; the test build staged by
//   release-refresh --offline. Writes harness/out/overdub-off-probe.json.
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

const ARTIFACT = path.join(REPO_ROOT, 'harness', 'out', 'overdub-off-probe.json');
const TEMPO = 120;
const BAR = 4;
const TAKE = 'ARR-OD-Take';
const MADE = 'ARR-OD-Made';
const PHASES = [-0.5, -0.25, -0.1, -0.05, -0.02, 0.02, 0.1];

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function attempt(fn) {
  const startedAt = Date.now();
  try {
    return { ok: true, elapsedMs: Date.now() - startedAt, result: await fn() };
  } catch (error) {
    return { ok: false, elapsedMs: Date.now() - startedAt, code: error?.code ?? 'unknown', details: error?.details ?? null };
  }
}

async function waitUntilBeat(adapter, target) {
  const deadline = Date.now() + 20_000;
  let transport = await adapter.getTransport();
  while (transport.beats < target && Date.now() < deadline) {
    await delay(5);
    transport = await adapter.getTransport();
  }
  return transport;
}

/** Poll until session record reads `expected`; return the beat it did. */
async function settle(adapter, expected) {
  const deadline = Date.now() + 6_000;
  while (Date.now() < deadline) {
    if ((await adapter.command('getSessionRecord')) === expected) return (await adapter.getTransport()).beats;
    await delay(10);
  }
  return null;
}

async function sweep(adapter, record, track, label) {
  const results = [];
  for (const phase of PHASES) {
    // Anchor: the next bar line at least two bars away.
    const now = await adapter.getTransport();
    const base = Math.ceil(now.beats / BAR) * BAR + BAR;
    const onAt = base + 1; // mid-bar, proved immediate
    const line = base + 2 * BAR; // the bar line the off aims at
    const offAt = line + phase;
    await waitUntilBeat(adapter, onAt);
    const on = await attempt(() => adapter.command('setSessionRecord', true));
    const onSettled = await settle(adapter, true);
    await waitUntilBeat(adapter, offAt);
    const wrote = (await adapter.getTransport()).beats;
    const off = await attempt(() => adapter.command('setSessionRecord', false));
    const offSettled = await settle(adapter, false);
    results.push({
      label, phase, onAt, onWroteOk: on.ok, onSettledBeat: onSettled, line, offWroteAt: wrote,
      offFirstWriteOk: off.ok, offFirstWriteCode: off.code ?? null, offSettledBeat: offSettled,
      lateBy: offSettled === null ? null : Number((offSettled - line).toFixed(3)),
    });
    // Leave a bar clear before the next case.
    await waitUntilBeat(adapter, line + BAR + 0.5);
  }
  record.sweeps.push(...results);
  return results;
}

async function run() {
  await assertScreenUnlocked('the overdub-off probe');
  if (await liveIsRunning()) throw new Error('BLOCKED: the probe requires stopped Live');
  const proof = { schemaVersion: 1, recordedAtIso: new Date().toISOString(), tempo: TEMPO, phases: PHASES, sweeps: [] };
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
    await adapter.createMidiTrack(TAKE);
    await adapter.createMidiTrack(MADE);
    await adapter.setMonitor(TAKE, 'off');
    await adapter.setMonitor(MADE, 'off');
    await adapter.setSongTime(0);
    await adapter.play();

    // The rig's shape: a two-bar take Live records fixed-length and rolls into
    // playback on an armed lane; the lane stays armed as a standing lane does.
    await adapter.arm(TAKE, true);
    await adapter.fireSlot(TAKE, 0, { recordLengthBeats: 2 * BAR, quantization: 'bar' });
    await adapter.waitForBeats(BAR);
    await adapter.waitForBeats(2 * BAR);
    await adapter.waitForBeats(1);
    proof.takeSlot = await adapter.getSlot(TAKE, 0);
    await sweep(adapter, proof, TAKE, 'recorded take');

    // Control: a created clip, as the spike had.
    await adapter.arm(TAKE, false);
    await adapter.createMidiClip(MADE, 0, { lengthBeats: 2 * BAR, name: 'made' });
    await adapter.command('addMidiNotes', MADE, 0, [{ pitch: 60, startTime: 0, duration: 0.5 }]);
    await adapter.arm(MADE, true);
    await adapter.fireSlot(MADE, 0, { quantization: 'bar' });
    await adapter.waitForBeats(BAR);
    await adapter.waitForBeats(1);
    await sweep(adapter, proof, MADE, 'created clip');

    await adapter.command('setSessionRecord', false).catch(() => {});
    await adapter.stop();
    for (const name of [TAKE, MADE]) { try { await adapter.deleteTrackByName(name); } catch { /* discarded on quit */ } }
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
  if (proof.failed) process.stdout.write(`FAILED after ${proof.sweeps.length} cases: ${JSON.stringify(proof.failed)}\n`);
  return proof;
}

try {
  const proof = await run();
  for (const s of proof.sweeps) {
    process.stdout.write(`${s.label.padEnd(14)} phase ${String(s.phase).padStart(6)}  wrote@${s.offWroteAt.toFixed(3)} line ${s.line}  first write ${s.offFirstWriteOk ? 'ok' : s.offFirstWriteCode}  off landed ${s.offSettledBeat === null ? 'NEVER' : s.offSettledBeat.toFixed(3)}  late by ${s.lateBy}\n`);
  }
  process.stdout.write(`\nartifact: ${ARTIFACT}\n`);
} catch (error) {
  process.stderr.write(`${error.message}\n`);
  process.exitCode = 2;
}
