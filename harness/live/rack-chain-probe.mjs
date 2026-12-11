// T3 (2026-09-10): can the acceptance gate build a Rack whose chains sound
// differently, and does the mute-based chain choice decide what reaches Main?
//
// Hypothesis. Live 12.4.5 exposes RackDevice.insert_chain and
// Chain.insert_device, so an empty Instrument Rack on an ARR- MIDI track can
// grow a chain `Empty` (index 0, no device) and a chain `Sound` (index 1,
// Operator). A seeded MIDI clip then reaches Main above the 0.002 floor with
// `Sound` selected by mute, at the floor with `Empty` selected (Sound muted),
// and at the floor with the track muted. Index 1 matters: the S2b selector
// write reached only chains at 0, so `Sound` at 1 passes only the mute fix.
// Also measured, because the rail sets it: whether the clip still sounds with
// the track's monitoring at In. Nothing offline answers any of it — the Fake
// models chains and mutes by assumption, and the capability record says
// nothing about creating chains.
//
// usage: node harness/live/rack-chain-probe.mjs
//   Requires stopped Live and an unlocked screen. Writes
//   harness/out/rack-chain-probe.json and exits 0 whether or not a check
//   holds: the artifact is the answer, the exit status the probe's own health.
import { access, mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { BRIDGE_BUILD } from '../../device/src/builds.js';
import { SIGNAL_FLOOR } from '../../tools/acceptance-checks.mjs';
import { REPO_ROOT, TEST_SET } from './config.mjs';
import { launchCanonicalTestSet } from './launch-test-set.mjs';
import { ensureLiveReady, loadArranger, resetHarnessSet } from './live.mjs';
import { SHOW_PRINT_TRACK, nextFreePrintSlot, recordMainPeak } from './main-print.mjs';
import { assertScreenUnlocked, liveIsRunning } from './process.mjs';
import { quitVerifiedLive } from './quit-live.mjs';
import { RealLiveAdapter } from './real-live-adapter.mjs';
import {
  RUNTIME_HANDOFF,
  removeStaleRuntimeHandoff,
  shutdownShellRuntime,
  waitForHealthyRuntime,
  waitForRuntimeHandoff,
} from './shell-runtime.mjs';
import { STAGING_MODES, stageAuthorized } from './staging.mjs';

const OUT = path.join(REPO_ROOT, 'harness', 'out');
export const ARTIFACT = path.join(OUT, 'rack-chain-probe.json');
const WITNESS = 'ARR-Chain-Witness';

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

async function measure() {
  const steps = [];
  let adapter;
  let staging;
  const peaks = {};
  try {
    staging = await stageWhenLiveSettles();
    const loadedAt = Date.now();
    await loadArranger(TEST_SET);
    const record = await waitForRuntimeHandoff({ notBeforeUnixMs: loadedAt });
    const runtime = await waitForHealthyRuntime(record, 30_000);
    if (runtime.bridge.values[0] !== BRIDGE_BUILD) {
      throw new Error(`BLOCKED: loaded bridge ${runtime.bridge.values[0]} is not ${BRIDGE_BUILD}`);
    }
    adapter = new RealLiveAdapter(record);
    await adapter.stop();
    await adapter.setTempo(120);
    await adapter.setSongTime(0);

    await step(steps, 'create witness', () => adapter.createMidiTrack(WITNESS));
    await step(steps, 'insert Instrument Rack', () => adapter.ensureStockDevice(WITNESS, 'Instrument Rack'));
    await step(steps, 'insert chain Empty', () => adapter.insertRackChain(WITNESS, 'Empty'));
    await step(steps, 'insert chain Sound with Operator', () => adapter.insertRackChain(WITNESS, 'Sound', 'Operator'));
    await step(steps, 'unmute witness', () => adapter.configureTrack(WITNESS, { muted: false }));
    await step(steps, 'witness routing', async () => (await adapter.inspectTrack(WITNESS)).outputRouting);
    await step(steps, 'seed clip', async () => {
      await adapter.createMidiClip(WITNESS, 0, { lengthBeats: 4, name: 'T3 chain witness' });
      return adapter.addMidiNotes(WITNESS, 0, [{ pitch: 60, startTime: 0, duration: 3.9, velocity: 110 }]);
    });
    await step(steps, 'print track', () => adapter.createResamplingTrack(SHOW_PRINT_TRACK));
    let printSlot = await nextFreePrintSlot(adapter, 0);
    const printMain = async (label) => {
      const peak = await recordMainPeak(adapter, printSlot);
      printSlot += 1;
      peaks[label] = peak;
      return peak;
    };
    await adapter.play();
    peaks.baseline = await printMain('baseline');
    await step(steps, 'fire witness', async () => {
      await adapter.fireSlot(WITNESS, 0, { quantization: 'bar' });
      return adapter.waitForSlot(WITNESS, 0, (slot) => slot.isPlaying, { timeoutMs: 10_000 });
    });
    await step(steps, 'select Sound', () => adapter.setRackChain(WITNESS, 'Sound'));
    await printMain('soundSelected');
    await step(steps, 'select Empty', () => adapter.setRackChain(WITNESS, 'Empty'));
    await printMain('emptySelected');
    await step(steps, 'unmute every chain', () => adapter.setRackChain(WITNESS, null));
    await printMain('allChains');
    await step(steps, 'monitor In', () => adapter.setMonitor(WITNESS, 'in'));
    await printMain('monitorIn');
    await step(steps, 'monitor Off', () => adapter.setMonitor(WITNESS, 'off'));
    await printMain('monitorOff');
    await step(steps, 'mute track', () => adapter.configureTrack(WITNESS, { muted: true }));
    await printMain('trackMuted');
    return { steps, peaks };
  } catch (error) {
    return { steps, peaks, error: { code: error?.code ?? null, message: error?.message ?? String(error) } };
  } finally {
    try {
      await cleanup(adapter);
    } finally {
      await staging?.restoreProduction();
    }
  }
}

export async function runRackChainProbe() {
  await assertScreenUnlocked('the rack-chain probe');
  if (await liveIsRunning()) throw new Error('BLOCKED: the rack-chain probe requires stopped Live');
  const launched = await launchCanonicalTestSet();
  let result;
  try {
    result = await measure();
  } finally {
    await quitVerifiedLive({ expectedLoadedBuild: launched.heartbeatBuild, expectedSetPath: TEST_SET });
  }
  const artifact = {
    schemaVersion: 1,
    artifact: 'T3-rack-chain-probe',
    producedAt: new Date().toISOString(),
    bridgeBuild: BRIDGE_BUILD,
    observerBuild: launched.heartbeatBuild,
    signalFloor: SIGNAL_FLOOR,
    ...result,
  };
  await mkdir(OUT, { recursive: true });
  await writeFile(ARTIFACT, `${JSON.stringify(artifact, null, 2)}\n`);
  return artifact;
}

if (process.argv[1] === new URL(import.meta.url).pathname) {
  try {
    const artifact = await runRackChainProbe();
    process.stdout.write(`${JSON.stringify({ peaks: artifact.peaks, error: artifact.error ?? null, failed: artifact.steps.filter(({ ok }) => !ok) }, null, 2)}\n`);
  } catch (error) {
    process.stderr.write(`${error?.stack ?? error}\n`);
    process.exitCode = 2;
  }
}
