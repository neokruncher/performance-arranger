import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  access,
  mkdir,
  readFile,
  writeFile,
} from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { compileSong } from '../../core/compile/compile.js';
import { representativeFixedPoolShow } from '../../core/fixtures/representative-12-bars.js';
import { normalizePlan, serializePlan } from '../../core/model/normalize.js';
import { validatePlan } from '../../core/model/schema.js';
import { BRIDGE_BUILD } from '../../device/src/builds.js';
import { PERSISTENCE_TEST_SET, REPO_ROOT } from './config.mjs';
import {
  createFreshPersistenceCopy,
  ensureLiveReady,
  loadArranger,
  resetHarnessSet,
} from './live.mjs';
import { liveIsRunning, maxIsRunning } from './process.mjs';
import {
  discardHarnessChangesAndReopen,
  quitVerifiedLive,
} from './quit-live.mjs';
import { RealLiveAdapter } from './real-live-adapter.mjs';
import { waveFile } from './wave-file.mjs';
import { savePersistenceScratchSet } from './save-scratch-set.mjs';
import {
  RUNTIME_HANDOFF,
  removeStaleRuntimeHandoff,
  requestRuntime,
  shutdownShellRuntime,
  waitForHealthyRuntime,
  waitForRuntimeHandoff,
} from './shell-runtime.mjs';
import { stageAuthorized, STAGING_MODES } from './staging.mjs';

const ASSET_FILE = path.join(REPO_ROOT, 'harness', 'out', 'u7-persistence-asset.wav');

function delay(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

function persistencePlan() {
  const plan = representativeFixedPoolShow();
  plan.name = 'U7 Prerecorded Clip Persistence Proof';
  plan.rig.sourceBank.find(({ id }) => id === 'source-audio-1').preparedState = (
    'Scarlett Guitar · amp preset'
  );
  Object.assign(plan.songs[0].assets[0], {
    laneId: 'asset-audio-1',
    slot: 0,
    preparedId: 'asset-audio-1:0',
    label: 'Persistence Drums',
    fileIdentity: ASSET_FILE,
  });
  const normalized = normalizePlan(plan);
  assert.deepEqual(validatePlan(normalized), { ok: true, errors: [] });
  return normalized;
}

async function waitForRuntimePlan(record, expectedPlan, timeoutMs = 15_000) {
  const expected = serializePlan(expectedPlan);
  const deadline = Date.now() + timeoutMs;
  let observed;
  while (Date.now() < deadline) {
    const response = await requestRuntime(record, { route: '/plan' });
    assert.equal(response.status, 200);
    observed = serializePlan(response.body.plan);
    if (observed === expected) return response.body.plan;
    await delay(100);
  }
  assert.equal(observed, expected, 'runtime did not restore the persisted plan');
  return expectedPlan;
}

// T1 prepares on open: a valid plan loaded over a ready bridge and a stopped
// transport starts a full prepare the moment the plan blob loads - exactly
// when waitForRuntimePlan returns. Its provision holds the performance at
// 'preflight', and a plain Asset refresh inside that window is refused
// `asset_refresh.performance_active` (409; runPreparedAssetRefresh in
// device/src/runtime-main.mjs). That was U7's primary failure on `main`
// (2026-09-16): the suite racing the runtime's own prepare, not a fault in the
// refresh. So wait for the prepare to finish (or fail) before asking. A
// starter or refused plan never prepares on open and returns at once.
async function waitForOpenPrepareSettled(record, timeoutMs = 120_000) {
  const deadline = Date.now() + timeoutMs;
  let state;
  while (Date.now() < deadline) {
    const response = await requestRuntime(record, { route: '/state' });
    assert.equal(response.status, 200);
    state = response.body.state;
    const loadStatus = state?.planLoadStatus;
    const performance = state?.performance?.status;
    const preflight = state?.preflight?.status;
    if (loadStatus !== 'unresolved' && !['valid', 'migrated'].includes(loadStatus)) return state;
    if (performance === 'prepared' || performance === 'error' || preflight === 'failed') {
      return state;
    }
    await delay(250);
  }
  assert.fail(`prepare on open did not settle: ${JSON.stringify({
    planLoadStatus: state?.planLoadStatus,
    performance: state?.performance?.status,
    preflight: state?.preflight,
  })}`);
  return state;
}

async function refreshAssets(record) {
  const response = await requestRuntime(record, {
    method: 'POST',
    route: '/editor/assets/refresh',
    timeoutMs: 30_000,
  });
  assert.equal(response.status, 200, JSON.stringify(response.body));
  return response.body.inventory;
}

async function removeRuntimeHandoff() {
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
}

test('U7 saves and reopens a fresh scratch Set with its plan and prerecorded Clip binding', {
  timeout: 360_000,
}, async (context) => {
  let adapter;
  let observerBuild;
  let primaryError;
  let record;
  let staging;
  try {
    assert.equal(await liveIsRunning(), false, 'persistence proof requires stopped Live');
    assert.equal(await maxIsRunning(), false, 'persistence proof requires stopped bundled Max');
    await createFreshPersistenceCopy();
    const ready = await ensureLiveReady(PERSISTENCE_TEST_SET);
    observerBuild = ready.heartbeatBuild;
    staging = await stageAuthorized({
      mode: STAGING_MODES.DEVELOPMENT_TEST,
      expectedSetPath: PERSISTENCE_TEST_SET,
    });
    const loadedAt = Date.now();
    await loadArranger(PERSISTENCE_TEST_SET);
    record = await waitForRuntimeHandoff({ notBeforeUnixMs: loadedAt });
    const runtime = await waitForHealthyRuntime(record, 60_000);
    await waitForOpenPrepareSettled(record);
    assert.equal(runtime.harnessCommands, true);
    assert.equal(runtime.bridge.values[0], BRIDGE_BUILD);
    adapter = new RealLiveAdapter(record);
    await adapter.stop();
    await adapter.setSongTime(0);

    const plan = persistencePlan();
    const compiled = plan.songs.map((song) => compileSong(song, {
      schemaVersion: 2,
      rig: plan.rig,
    }));
    assert.equal(compiled.every(({ errors }) => errors.length === 0), true);
    const sceneCount = await adapter.ensureSceneCount(plan.rig.assetStopSlot + 1);
    assert.ok(sceneCount >= plan.rig.assetStopSlot + 1);
    const preparedAssetLanes = await adapter.provisionTracks(plan.rig.assetLanes.map((lane) => ({
      name: lane.trackAlias,
      type: lane.type,
      stopSlots: [plan.rig.assetStopSlot],
      monitorState: 'off',
      muted: false,
      armed: false,
    })));
    assert.equal(preparedAssetLanes.length, plan.rig.assetLanes.length);
    await mkdir(path.dirname(ASSET_FILE), { recursive: true });
    await writeFile(ASSET_FILE, waveFile(), 'binary');
    const reservation = compiled[0].assetBindings.Drums;
    const assetTrack = plan.rig.assetLanes.find(({ id }) => (
      id === reservation.laneId
    )).trackAlias;
    const created = await adapter.createAudioClip(assetTrack, reservation.slot, {
      filePath: ASSET_FILE,
      looping: true,
      name: 'Persistence Drums',
    });
    assert.equal(created.filePath, ASSET_FILE);

    const written = await requestRuntime(record, {
      method: 'PUT', route: '/plan', body: plan, timeoutMs: 30_000,
    });
    assert.equal(written.status, 200, JSON.stringify(written.body));
    await waitForRuntimePlan(record, plan);
    const beforeSave = await refreshAssets(record);
    assert.deepEqual(beforeSave.issues, []);
    assert.deepEqual(beforeSave.references['twelve-bars'].Drums, {
      ...reservation,
      status: 'ready',
      track: assetTrack,
      resolvedLabel: 'Persistence Drums',
      fileIdentitySupported: true,
      discoveredFileIdentity: ASSET_FILE,
    });

    const saved = await savePersistenceScratchSet({
      expectedLoadedBuild: observerBuild,
      expectedSetPath: PERSISTENCE_TEST_SET,
    });
    assert.equal(saved.method, 'native-file-menu');
    await shutdownShellRuntime();
    record = null;
    const reset = await resetHarnessSet(PERSISTENCE_TEST_SET);
    assert.ok(reset.deletedTracks.includes('ARR-Control'));

    const reopenAt = Date.now();
    const reopened = await discardHarnessChangesAndReopen({
      expectedLoadedBuild: observerBuild,
      expectedSetPath: PERSISTENCE_TEST_SET,
    });
    assert.equal(reopened.reopenDecision, 'dont-save');
    record = await waitForRuntimeHandoff({ notBeforeUnixMs: reopenAt });
    await waitForHealthyRuntime(record, 90_000);
    await waitForRuntimePlan(record, plan);
    const settled = await waitForOpenPrepareSettled(record);
    adapter = new RealLiveAdapter(record);

    const afterReopen = await refreshAssets(record);
    assert.deepEqual(afterReopen.issues, []);
    const restored = afterReopen.references['twelve-bars'].Drums;
    assert.equal(restored.preparedId, 'asset-audio-1:0');
    assert.equal(restored.resolvedLabel, 'Persistence Drums');
    assert.equal(restored.discoveredFileIdentity, ASSET_FILE);
    assert.equal(restored.status, 'ready');
    context.diagnostic(JSON.stringify({
      planByteIdentical: true,
      preparedAssetRebound: true,
      openPrepare: settled.performance?.status ?? null,
      openPrepareError: settled.preflight?.errors?.[0]?.code ?? null,
      preparedId: restored.preparedId,
      resolvedLabel: restored.resolvedLabel,
    }));
  } catch (error) {
    primaryError = error;
    throw error;
  } finally {
    try {
      await adapter?.stop().catch(() => {});
      await removeRuntimeHandoff();
      if (await liveIsRunning()) await resetHarnessSet(PERSISTENCE_TEST_SET);
      await staging?.restoreProduction();
      if (await liveIsRunning() && observerBuild) {
        // 2026-09-16 (the Series E post-mortem): this quit met `Save changes to
        // "test-show-persist" before closing?` every time and nobody pressed
        // Don't Save, so it timed out, Cancel was pressed, Live was left
        // running, and every later suite in the manual sweep refused to
        // launch - ten cascades from one cleanup. The reopen inside the quit
        // restarts the Arranger runtime, which prepares on open (T1) and
        // dirties the Set AFTER the Don't-Save reopen; S4b (2026-09-14) added
        // the verified-scratch discard for exactly that and this suite never
        // passed it. The bytes on disk are what this test just saved, so
        // hashing them here is the assertion that path asks for.
        const onDisk = createHash('sha256')
          .update(await readFile(PERSISTENCE_TEST_SET))
          .digest('hex');
        await quitVerifiedLive({
          expectedLoadedBuild: observerBuild,
          expectedSetPath: PERSISTENCE_TEST_SET,
          discardVerifiedScratchSha256: onDisk,
        });
      }
    } catch (cleanupError) {
      if (!primaryError) throw cleanupError;
      context.diagnostic(`cleanup after primary failure: ${cleanupError.message}`);
    }
  }
});
