import assert from 'node:assert/strict';
import { open, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { representativeFixedPoolShow } from '../../core/fixtures/representative-12-bars.js';
import { analyzePlanForEditor } from '../../core/model/editor-analysis.js';
import { normalizePlan, serializePlan } from '../../core/model/normalize.js';
import { validatePlan } from '../../core/model/schema.js';
import { PERSISTENCE_TEST_SET, REPO_ROOT } from './config.mjs';
import {
  cleanupLoadedArranger,
  createFreshPersistenceCopy,
  ensureLiveReady,
  loadArranger,
  reloadArranger,
  resetHarnessSet,
} from './live.mjs';
import { getLivePreflight } from './preflight.mjs';
import {
  RUNTIME_HANDOFF,
  requestRuntime,
  shutdownShellRuntime,
  waitForHealthyRuntime,
  waitForRuntimeHandoff,
} from './shell-runtime.mjs';

export const PERSISTENCE_STATE = path.join(
  REPO_ROOT,
  'harness',
  'out',
  'r6-persistence-state.json',
);

const PLAN_RESTORE_TIMEOUT_MS = 10_000;
const PLAN_RESTORE_POLL_MS = 100;

function delay(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

async function writePrivateJson(file, value) {
  const handle = await open(file, 'w', 0o600);
  try {
    await handle.truncate(0);
    await handle.writeFile(`${JSON.stringify(value, null, 2)}\n`, 'utf8');
  } finally {
    await handle.close();
  }
}

export async function readPersistenceState() {
  return JSON.parse(await readFile(PERSISTENCE_STATE, 'utf8'));
}

async function persistencePlan() {
  const plan = representativeFixedPoolShow();
  plan.name = 'R6 Fixed-Pool Persistence Proof';
  const normalized = normalizePlan(plan);
  const validation = validatePlan(normalized);
  assert.equal(validation.ok, true, JSON.stringify(validation.errors));
  assert.deepEqual(analyzePlanForEditor(normalized).issues, []);
  return normalized;
}

async function readRuntimePlan(record) {
  const response = await requestRuntime(record, { route: '/plan' });
  assert.equal(response.status, 200);
  assert.equal(response.body?.ok, true);
  return serializePlan(response.body.plan);
}

async function waitForRuntimePlan(
  record,
  expectedPlanBytes,
  timeoutMs = PLAN_RESTORE_TIMEOUT_MS,
) {
  const deadline = Date.now() + timeoutMs;
  let observedPlanBytes;
  while (Date.now() < deadline) {
    observedPlanBytes = await readRuntimePlan(record);
    if (observedPlanBytes === expectedPlanBytes) return observedPlanBytes;
    await delay(PLAN_RESTORE_POLL_MS);
  }
  assert.equal(
    observedPlanBytes,
    expectedPlanBytes,
    'runtime did not restore the persisted plan before the deadline',
  );
  return observedPlanBytes;
}

async function waitForRuntime(startedAt) {
  const record = await waitForRuntimeHandoff({ notBeforeUnixMs: startedAt });
  await waitForHealthyRuntime(record, 30_000);
  return record;
}

export async function preparePersistenceRoundTrip() {
  const scratchSet = await createFreshPersistenceCopy();
  const copied = await stat(scratchSet);
  await ensureLiveReady(scratchSet);

  const firstLoadAt = Date.now();
  const loaded = await loadArranger(scratchSet);
  const firstRuntime = await waitForRuntime(firstLoadAt);
  const plan = await persistencePlan();
  const expectedPlanBytes = serializePlan(plan);
  const written = await requestRuntime(firstRuntime, {
    method: 'PUT',
    route: '/plan',
    body: plan,
  });
  assert.equal(written.status, 200);
  assert.equal(written.body?.ok, true);
  await waitForRuntimePlan(firstRuntime, expectedPlanBytes);

  await shutdownShellRuntime();
  const reloadAt = Date.now();
  const reloaded = await reloadArranger(scratchSet);
  const secondRuntime = await waitForRuntime(reloadAt);
  await waitForRuntimePlan(secondRuntime, expectedPlanBytes);

  const state = {
    schemaVersion: 2,
    phase: 'ready-to-save',
    scratchSet,
    expectedPlanBytes,
    preparedAtUnixMs: Date.now(),
    copiedSetMtimeMs: copied.mtimeMs,
    preparedSetMtimeMs: (await stat(scratchSet)).mtimeMs,
    deviceReload: {
      loadedTrack: loaded.trackName,
      method: reloaded.method,
      restoredTrack: reloaded.trackName,
      restoredDevice: reloaded.deviceName,
      byteIdentical: true,
    },
  };
  await writePrivateJson(PERSISTENCE_STATE, state);
  return state;
}

export async function resumePersistenceRoundTripPreparation() {
  const scratchSet = PERSISTENCE_TEST_SET;
  const existing = await stat(scratchSet);
  const preflight = await getLivePreflight(scratchSet);
  assert.equal(preflight.authorized, true, preflight.reasons.join('; '));

  const plan = await persistencePlan();
  const expectedPlanBytes = serializePlan(plan);
  const currentRuntime = await waitForRuntimeHandoff();
  await waitForHealthyRuntime(currentRuntime, 30_000);
  await waitForRuntimePlan(currentRuntime, expectedPlanBytes);

  await shutdownShellRuntime();
  const reloadAt = Date.now();
  const reloaded = await reloadArranger(scratchSet);
  const secondRuntime = await waitForRuntime(reloadAt);
  await waitForRuntimePlan(secondRuntime, expectedPlanBytes);

  const state = {
    schemaVersion: 2,
    phase: 'ready-to-save',
    scratchSet,
    expectedPlanBytes,
    preparedAtUnixMs: Date.now(),
    copiedSetMtimeMs: existing.mtimeMs,
    preparedSetMtimeMs: (await stat(scratchSet)).mtimeMs,
    resumedAfterVerifiedPut: true,
    deviceReload: {
      loadedTrack: reloaded.trackName,
      method: reloaded.method,
      restoredTrack: reloaded.trackName,
      restoredDevice: reloaded.deviceName,
      byteIdentical: true,
    },
  };
  await writePrivateJson(PERSISTENCE_STATE, state);
  return state;
}

export async function finishSavedPersistenceGate() {
  const state = await readPersistenceState();
  assert.equal(state.phase, 'ready-to-save');
  assert.equal(state.scratchSet, PERSISTENCE_TEST_SET);
  const preflight = await getLivePreflight(PERSISTENCE_TEST_SET);
  assert.equal(preflight.authorized, true, preflight.reasons.join('; '));
  const record = await waitForRuntimeHandoff();
  await waitForRuntimePlan(record, state.expectedPlanBytes);

  const saved = await stat(PERSISTENCE_TEST_SET);
  assert.ok(
    saved.mtimeMs > state.preparedSetMtimeMs,
    'scratch Set modification time did not advance after Save',
  );
  await shutdownShellRuntime();
  await resetHarnessSet(PERSISTENCE_TEST_SET);

  const next = {
    ...state,
    phase: 'awaiting-reopen',
    savedAtUnixMs: saved.mtimeMs,
    runtimeStoppedBeforeHumanQuit: true,
    disposableDeviceRemovedBeforeHumanQuit: true,
  };
  await writePrivateJson(PERSISTENCE_STATE, next);
  return next;
}

export async function verifyReopenedPersistenceRoundTrip() {
  const state = await readPersistenceState();
  assert.equal(state.phase, 'awaiting-reopen');
  assert.equal(state.scratchSet, PERSISTENCE_TEST_SET);
  await ensureLiveReady(PERSISTENCE_TEST_SET);
  const runtime = await waitForRuntime(state.savedAtUnixMs);
  await waitForRuntimePlan(runtime, state.expectedPlanBytes);

  const next = {
    ...state,
    phase: 'verified',
    verifiedAtUnixMs: Date.now(),
    setReopenByteIdentical: true,
  };
  await writePrivateJson(PERSISTENCE_STATE, next);
  const cleanup = await cleanupLoadedArranger(PERSISTENCE_TEST_SET);
  assert.equal(cleanup.runtime.stopped, true);
  assert.ok(cleanup.reset.deletedTracks.includes('ARR-Control'));
  return next;
}
