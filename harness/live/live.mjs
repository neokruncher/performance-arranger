import {
  access,
  copyFile,
  mkdir,
  rm,
  writeFile,
} from 'node:fs/promises';
import path from 'node:path';
import {
  PERSISTENCE_TEST_SET,
  TEST_SET,
  assertAllowedTestSet,
} from './config.mjs';
import { launchTestSet } from './launch-test-set.mjs';
import { sendObserverCommand } from './observer-command.mjs';
import { getLivePreflight } from './preflight.mjs';
import { liveIsRunning, maxIsRunning } from './process.mjs';
import { RUNTIME_HANDOFF, removeStaleRuntimeHandoff, shutdownShellRuntime } from './shell-runtime.mjs';
import { arrangerStagingPaths, resolveUserLibrary } from './user-library.mjs';

const READY_TIMEOUT_MS = 90_000;
const POLL_MS = 250;

function delay(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

function onlyTransientHeartbeatReasons(reasons = []) {
  return reasons.length > 0 && reasons.every((reason) => (
    reason === 'observer heartbeat is stale'
    || reason === 'observer heartbeat is missing'
  ));
}

export async function liveStatus(expectedSetPath = TEST_SET) {
  const running = await liveIsRunning();
  return {
    running,
    maxRunning: await maxIsRunning(),
    preflight: running ? await getLivePreflight(expectedSetPath) : undefined,
  };
}

export async function waitReady(expectedSetPath = TEST_SET, timeoutMs = READY_TIMEOUT_MS) {
  const approved = assertAllowedTestSet(expectedSetPath);
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    last = await getLivePreflight(approved);
    if (last.authorized) return last;
    if (!onlyTransientHeartbeatReasons(last.reasons)) {
      throw new Error(`BLOCKED: ${last.reasons.join('; ')}`);
    }
    await delay(POLL_MS);
  }
  throw new Error(`BLOCKED: Live did not become ready: ${last?.reasons?.join('; ')}`);
}

export async function ensureLiveReady(expectedSetPath = TEST_SET) {
  const approved = assertAllowedTestSet(expectedSetPath);
  if (!(await liveIsRunning())) return launchTestSet(approved);
  const preflight = await getLivePreflight(approved);
  if (onlyTransientHeartbeatReasons(preflight.reasons)) return waitReady(approved);
  if (!preflight.authorized) throw new Error(`BLOCKED: ${preflight.reasons.join('; ')}`);
  return preflight;
}

// Live reloads its control surfaces while Max initialises for the first time
// in a session, which tears down the observer with the load probe in flight.
// Measured on 2026-09-06: cold, the probe was orphaned and the caller timed out
// after 45 seconds even though the device had loaded; warm, the identical
// command returned in 639 ms. The observer now reports the teardown instead of
// vanishing, so this can retry it for what it is — an environmental event, not
// a failed load. Exactly once, and only for that error, so a device that
// genuinely will not load still fails on the first attempt.
const SURFACE_RELOADED = /observer surface reloaded during/u;

export async function loadArranger(expectedSetPath = TEST_SET, { trackIndex } = {}) {
  const approved = assertAllowedTestSet(expectedSetPath);
  await ensureLiveReady(approved);
  const staging = arrangerStagingPaths(await resolveUserLibrary());
  const send = () => sendObserverCommand('load_device', {
    devicePath: staging.device,
    ...(Number.isInteger(trackIndex) ? { trackIndex } : {}),
  }, approved);
  try {
    return await send();
  } catch (error) {
    if (!SURFACE_RELOADED.test(error?.message ?? '')) throw error;
    // The orphaned attempt left its disposable track behind, and the probe
    // refuses to start while one exists.
    await sendObserverCommand('reset', {}, approved);
    return send();
  }
}

export function reloadArranger(expectedSetPath = TEST_SET) {
  const approved = assertAllowedTestSet(expectedSetPath);
  return sendObserverCommand('reload_device', {}, approved);
}

export function sendCommand(operation, args = {}, expectedSetPath = TEST_SET) {
  return sendObserverCommand(operation, args, expectedSetPath);
}

export function resetHarnessSet(expectedSetPath = TEST_SET) {
  return sendObserverCommand('reset', {}, expectedSetPath);
}

export function renameHarnessTrack(expectedName, newName, expectedSetPath = TEST_SET) {
  return sendObserverCommand('rename', { expectedName, newName }, expectedSetPath);
}

export async function createFreshPersistenceCopy() {
  if (await liveIsRunning()) {
    throw new Error('BLOCKED: Live must be stopped before replacing the persistence scratch Set');
  }
  const projectDirectory = path.dirname(PERSISTENCE_TEST_SET);
  await rm(projectDirectory, { recursive: true, force: true });
  await mkdir(projectDirectory, { recursive: true });
  await mkdir(path.join(projectDirectory, 'Ableton Project Info'));
  await writeFile(path.join(projectDirectory, 'Icon\r'), '');
  await copyFile(TEST_SET, PERSISTENCE_TEST_SET);
  return PERSISTENCE_TEST_SET;
}

/**
 * PFR housekeeping (2026-09-09): the runtime's server_stopped reaches the v8
 * bridge as a Max deferred message. Deleting the device's track before that
 * message ran left the bridge releasing ~900 freed objects and crashed Live
 * (Live-2026-09-09-093310.ips, under load). One observer round trip after the
 * server has closed, plus a short settle, gives Live's main thread the turns
 * it needs to run what is queued before anything is deleted.
 */
async function settleDeferredBridgeShutdown(expectedSetPath) {
  await delay(1_500);
  await sendObserverCommand('sample_tempo', {}, expectedSetPath);
  await delay(500);
}

/**
 * 2026-09-14 (S4R): the suites' own releases — shut the runtime down if one is
 * running (a dead one only leaves its handoff behind), give Live the deferred
 * bridge shutdown's turns, then reset. The manual sweep crashed Live when U3
 * reset (and deleted ARR-Control through the bridge) with work still queued;
 * tools/manual-sweep-cleanup.test.mjs pins every shared-Live suite to this.
 */
export async function releaseArrangerAndReset(expectedSetPath = TEST_SET) {
  let stopped = false;
  try {
    await access(RUNTIME_HANDOFF);
    try {
      await shutdownShellRuntime();
      stopped = true;
    } catch (error) {
      if (error?.code !== 'ECONNREFUSED') throw error;
      await removeStaleRuntimeHandoff();
    }
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
  }
  if (stopped) await settleDeferredBridgeShutdown(expectedSetPath);
  return resetHarnessSet(expectedSetPath);
}

export async function cleanupLoadedArranger(expectedSetPath = TEST_SET) {
  const runtime = await shutdownShellRuntime({ handoffFile: RUNTIME_HANDOFF });
  await settleDeferredBridgeShutdown(expectedSetPath);
  const reset = await resetHarnessSet(expectedSetPath);
  return {
    runtime,
    reset,
    liveLeftOpen: true,
    nativeQuitReady: true,
    next: 'Run quit-live.mjs with the exact loaded observer build to discard and quit safely.',
  };
}
