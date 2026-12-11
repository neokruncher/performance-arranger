// K6 (2026-09-15): is a kit change heard at a Song transition?
//
// Hypothesis. On the harness Set, the observer loads the maintainer's disposable copy
// of the Drum Machine Selector Kit onto the MIDI Source track ARR-S1-MIDI (the
// Rig reuses a track of that name); the runtime imports a two-Song plan whose
// Songs recall variation 0 (909) and 1 (808) on that Source, prepares, and
// starts. A stand-in drummer — a MIDI clip of all sixteen pads, routed into
// the Source through the monitor rail, the way Push's notes arrive — plays
// through both Songs. Printed Main (four beats, bar-quantized) twice inside
// each Song: the two prints of one Song agree, the prints across the
// Continue into Song B do not, and every print is above the signal floor.
// The Source's track holds no saved variations in the harness Set, so the
// transition's index-only read-back runs. Nothing offline answers whether a
// recall at a transition changes what is heard.
//
// usage: node harness/live/kit-transition-probe.mjs
//   Requires stopped Live and an unlocked screen. Writes
//   harness/out/kit-transition-probe.json; exits 0 whether or not the kits
//   are heard apart (the artifact's `judgement` is the answer, the exit status
//   the probe's own health).
//   --control: the negative control, both Songs on 909 (writes
//   harness/out/kit-transition-control.json); its judgement must FAIL.
import assert from 'node:assert/strict';
import { access, mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { compileSong } from '../../core/compile/compile.js';
import { provisionRig } from '../../core/setup/provision.js';
import { SIGNAL_FLOOR } from '../../tools/acceptance-checks.mjs';
import {
  CONTROL_VARIATIONS, ENVELOPE_WINDOW_SECONDS, KIT_SONGS, KIT_SOURCE_BANK_ID, KIT_TRACK, PAD_NOTES,
  judgeKitTransition, kitTransitionPlan,
} from '../../tools/kit-transition-checks.mjs';
import { recordedAudioPeak, recordedAudioWindowPeaks } from './audio-peak.mjs';
import { REPO_ROOT, TEST_SET } from './config.mjs';
import { launchCanonicalTestSet } from './launch-test-set.mjs';
import { ensureLiveReady, loadArranger, releaseArrangerAndReset } from './live.mjs';
import { SHOW_PRINT_TRACK, nextFreePrintSlot } from './main-print.mjs';
import { sendObserverCommand } from './observer-command.mjs';
import { assertScreenUnlocked, liveIsRunning } from './process.mjs';
import { quitVerifiedLive } from './quit-live.mjs';
import { RealLiveAdapter } from './real-live-adapter.mjs';
import { requestRuntime, waitForHealthyRuntime, waitForRuntimeHandoff } from './shell-runtime.mjs';
import { STAGING_MODES, stageAuthorized } from './staging.mjs';

const OUT = path.join(REPO_ROOT, 'harness', 'out');
const CONTROL = process.argv.includes('--control');
export const ARTIFACT = path.join(OUT, CONTROL ? 'kit-transition-control.json' : 'kit-transition-probe.json');
const FEEDER = 'ARR-Drummer';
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

async function performance(record) {
  return (await requestRuntime(record, { route: '/state' })).body?.state?.performance;
}

async function waitForPerformance(record, predicate, label, timeoutMs = 60_000) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    last = await performance(record);
    if (predicate(last)) return last;
    if (last?.status === 'error') break;
    await delay(250);
  }
  throw new Error(`${label}: ${JSON.stringify(last)}`);
}

async function firePlaying(adapter, track) {
  if ((await adapter.getSlot(track, 0)).isPlaying) return;
  await adapter.fireSlot(track, 0, { quantization: 'bar' });
  await adapter.waitForSlot(track, 0, (slot) => slot.isPlaying, { timeoutMs: 10_000 });
}

/** Record four beats of Main (a whole groove bar) and reduce it to peak and envelope. */
function printer(adapter) {
  let slot = 0;
  return async () => {
    slot = await nextFreePrintSlot(adapter, slot);
    assert.equal(await adapter.arm(SHOW_PRINT_TRACK, true), true);
    const queued = await adapter.fireSlot(SHOW_PRINT_TRACK, slot, { recordLengthBeats: 4, quantization: 'bar' });
    assert.equal(queued.isTriggered, true);
    await adapter.waitForSlot(SHOW_PRINT_TRACK, slot, (state) => state.isRecording, { timeoutMs: 10_000 });
    const completed = await adapter.waitForSlot(
      SHOW_PRINT_TRACK, slot, (state) => state.hasClip && !state.isRecording, { timeoutMs: 15_000 },
    );
    assert.equal(await adapter.arm(SHOW_PRINT_TRACK, false), false);
    await access(completed.filePath);
    const bytes = await readFile(completed.filePath);
    slot += 1;
    return {
      slot: slot - 1,
      peak: recordedAudioPeak(bytes),
      envelope: recordedAudioWindowPeaks(bytes, ENVELOPE_WINDOW_SECONDS),
    };
  };
}

async function monitor(record, midi) {
  const response = await requestRuntime(record, {
    method: 'POST', route: '/control', body: { control: 'monitor', midi, audio: [] }, timeoutMs: 30_000,
  });
  assert.equal(response.status, 202, JSON.stringify(response.body));
}

async function measure(steps) {
  let adapter;
  let staging;
  const prints = { a: [], b: [] };
  const evidence = {};
  try {
    staging = await stageWhenLiveSettles();
    const loadedAt = Date.now();
    await loadArranger(TEST_SET);
    const record = await waitForRuntimeHandoff({ notBeforeUnixMs: loadedAt });
    await waitForHealthyRuntime(record, 30_000);
    adapter = new RealLiveAdapter(record);
    await adapter.stop();
    await adapter.setSongTime(0);

    evidence.kit = await step(steps, 'observer loads the kit onto the Source track', async () => (
      (await sendObserverCommand('load_preset', { trackName: KIT_TRACK })).device
    ));
    const plan = kitTransitionPlan(CONTROL ? { variations: CONTROL_VARIATIONS } : {});
    const compiled = plan.songs.map((song) => compileSong(song, { schemaVersion: 2, rig: plan.rig }));
    const routes = Object.fromEntries(plan.rig.sourceBank
      .filter(({ type }) => type === 'midi')
      .map(({ id }) => [id, { outputRouting: '' }]));
    const setup = await step(steps, 'provision the Rig', async () => {
      const provisioned = await provisionRig(adapter, plan.rig, compiled, { mode: 'Idle', printEnabled: false, routes });
      for (const source of provisioned.plan.tracks.filter(({ role, type }) => role === 'Source' && type === 'midi')) {
        if (source.expectedName !== KIT_TRACK) await adapter.ensureStockDevice(source.expectedName, 'Operator');
      }
      return provisioned;
    });
    assert.ok(setup);
    await step(steps, 'import and prepare', async () => {
      const imported = await requestRuntime(record, { method: 'PUT', route: '/plan', body: plan, timeoutMs: 30_000 });
      assert.equal(imported.status, 200, JSON.stringify(imported.body));
      const prepared = await requestRuntime(record, { method: 'POST', route: '/preflight', timeoutMs: OPERATION_TIMEOUT_MS });
      assert.equal(prepared.status, 200, JSON.stringify(prepared.body));
      return prepared.body?.performance?.status ?? null;
    });
    await step(steps, 'the stand-in drummer', async () => {
      await adapter.createMidiTrack(FEEDER);
      await adapter.createMidiClip(FEEDER, 0, { lengthBeats: 4, name: 'K6 pads' });
      const seeded = await adapter.addMidiNotes(FEEDER, 0, PAD_NOTES);
      assert.equal(seeded.addedCount, PAD_NOTES.length);
      await adapter.configureTrack(FEEDER, { outputRouting: KIT_TRACK, muted: false });
      return (await adapter.inspectTrack(FEEDER)).outputRouting;
    });
    await adapter.createResamplingTrack(SHOW_PRINT_TRACK);
    const printMain = printer(adapter);

    await step(steps, `start ${KIT_SONGS[0].id}`, async () => {
      const started = await requestRuntime(record, { method: 'POST', route: '/performance', timeoutMs: OPERATION_TIMEOUT_MS });
      assert.ok([200, 202].includes(started.status), JSON.stringify(started.body));
      return waitForPerformance(record, (state) => state?.state === 'Running' && state?.songId === KIT_SONGS[0].id, 'Song A never ran');
    });
    await monitor(record, KIT_SOURCE_BANK_ID);
    await firePlaying(adapter, FEEDER);
    evidence.selectedInA = (await adapter.rackVariations(KIT_TRACK)).selectedVariationIndex;
    prints.a.push(await step(steps, 'print A1', printMain));
    prints.a.push(await step(steps, 'print A2', printMain));

    await step(steps, `continue into ${KIT_SONGS[1].id}`, async () => {
      await waitForPerformance(record, (state) => state?.waiting === true, 'Song A never waited', 90_000);
      const continued = await requestRuntime(record, { method: 'POST', route: '/control', body: { control: 'continue' }, timeoutMs: OPERATION_TIMEOUT_MS });
      assert.equal(continued.status, 202, JSON.stringify(continued.body));
      return waitForPerformance(record, (state) => state?.state === 'Running' && state?.songId === KIT_SONGS[1].id, 'Song B never ran', 90_000);
    });
    await firePlaying(adapter, FEEDER);
    evidence.selectedInB = (await adapter.rackVariations(KIT_TRACK)).selectedVariationIndex;
    prints.b.push(await step(steps, 'print B1', printMain));
    prints.b.push(await step(steps, 'print B2', printMain));
    return { prints, evidence };
  } catch (error) {
    return { prints, evidence, error: { code: error?.code ?? null, message: error?.message ?? String(error) } };
  } finally {
    try {
      await adapter?.stop().catch(() => {});
      await releaseArrangerAndReset(TEST_SET);
    } finally {
      await staging?.restoreProduction();
    }
  }
}

export async function runKitTransitionProbe() {
  await assertScreenUnlocked('the kit-transition probe');
  if (await liveIsRunning()) throw new Error('BLOCKED: the kit-transition probe requires stopped Live');
  const launched = await launchCanonicalTestSet();
  const steps = [];
  let result;
  try {
    result = await measure(steps);
  } finally {
    await quitVerifiedLive({ expectedLoadedBuild: launched.heartbeatBuild, expectedSetPath: TEST_SET });
  }
  const judgement = result.error ? null : judgeKitTransition(result.prints, { floor: SIGNAL_FLOOR });
  const artifact = {
    schemaVersion: 1,
    artifact: CONTROL ? 'K6-kit-transition-control' : 'K6-kit-transition-probe',
    control: CONTROL,
    producedAt: new Date().toISOString(),
    observerBuild: launched.heartbeatBuild,
    signalFloor: SIGNAL_FLOOR,
    steps: steps.map(({ value, ...rest }) => ({ ...rest, value: rest.label.startsWith('print') ? { slot: value?.slot, peak: value?.peak } : value })),
    evidence: result.evidence,
    peaks: { a: result.prints.a.map(({ peak }) => peak), b: result.prints.b.map(({ peak }) => peak) },
    envelopes: result.prints,
    judgement,
    ...(result.error ? { error: result.error } : {}),
  };
  await mkdir(OUT, { recursive: true });
  await writeFile(ARTIFACT, `${JSON.stringify(artifact, null, 2)}\n`);
  return artifact;
}

if (process.argv[1] === new URL(import.meta.url).pathname) {
  try {
    const artifact = await runKitTransitionProbe();
    process.stdout.write(`${JSON.stringify({
      judgement: artifact.judgement, peaks: artifact.peaks, evidence: artifact.evidence,
      error: artifact.error ?? null, failed: artifact.steps.filter(({ ok }) => !ok),
    }, null, 2)}\n`);
  } catch (error) {
    process.stderr.write(`${error?.stack ?? error}\n`);
    process.exitCode = 2;
  }
}
