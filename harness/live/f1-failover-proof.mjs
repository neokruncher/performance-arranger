// F1 — live proof that a wedged bridge fails the performance over to a
// clean, visibly stopped, restartable state instead of holding the
// transport lock. See the F1 expanded protocol in
// the maintainer's private notes ("2026-08-31-c11-findings-remediation").
//
// usage: node harness/live/f1-failover-proof.mjs run|verify
//
// Runs against the canonical harness Set only (never the preserved C11
// prepared Set, whose bytes are asserted untouched). Never saves any Set.
import { createHash } from 'node:crypto';
import { access, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { PERSISTENCE_TEST_SET, REPO_ROOT, TEST_SET } from './config.mjs';
import { ensureLiveReady, loadArranger, resetHarnessSet } from './live.mjs';
import { openHudEventStream } from './metrics.mjs';
import { liveIsRunning, maxIsRunning } from './process.mjs';
import { quitVerifiedLive } from './quit-live.mjs';
import { quitVerifiedMax } from './quit-max.mjs';
import { RealLiveAdapter } from './real-live-adapter.mjs';
import {
  RUNTIME_HANDOFF,
  removeStaleRuntimeHandoff,
  requestRuntime,
  shutdownShellRuntime,
  waitForHealthyRuntime,
  waitForRuntimeHandoff,
} from './shell-runtime.mjs';
import { stageAuthorized, STAGING_MODES } from './staging.mjs';

const ARTIFACT = path.join(REPO_ROOT, 'harness', 'out', 'f1-failover-proof.json');

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function sha256(file) {
  return createHash('sha256').update(await readFile(file)).digest('hex');
}

const song = (id, name) => ({
  id,
  name,
  bpm: 120,
  timeSig: { num: 4, den: 4 },
  captureMetronome: 'off',
  sources: [],
  assets: [],
  parts: [{ id: `${id}-part`, name: 'Part', bars: 32, actions: [] }],
  arrangement: [`${id}-part`],
  transition: { mode: 'wait' },
});

const PROOF_SHOW = {
  schemaVersion: 1,
  name: 'F1 failover proof',
  songs: [song('song-1', 'Song 1'), song('song-2', 'Song 2')],
};

async function pollState(record, predicate, { timeoutMs, intervalMs = 500 }) {
  const startedAt = Date.now();
  let last;
  while (Date.now() - startedAt < timeoutMs) {
    const response = await requestRuntime(record, {
      method: 'GET', route: '/state', timeoutMs: 10_000,
    });
    last = response.body;
    if (predicate(last)) return { state: last, elapsedMs: Date.now() - startedAt };
    await delay(intervalMs);
  }
  throw new Error(`state predicate not reached in ${timeoutMs} ms; last=${
    JSON.stringify(last?.state?.performance ?? null)}`);
}

async function run() {
  if (await liveIsRunning()) throw new Error('BLOCKED: Live must be stopped before the F1 proof');
  if (await maxIsRunning()) throw new Error('BLOCKED: bundled Max must be stopped before the F1 proof');
  const preservedHashBefore = await sha256(PERSISTENCE_TEST_SET);

  let adapter;
  let staging;
  let observerBuild;
  let eventStream;
  let hudEvents = [];
  let primaryError;
  const proof = { schemaVersion: 1, recordedAtIso: new Date().toISOString(), timings: {} };

  try {
    const ready = await ensureLiveReady(TEST_SET);
    observerBuild = ready.heartbeatBuild;
    staging = await stageAuthorized({
      mode: STAGING_MODES.DEVELOPMENT_TEST,
      expectedSetPath: TEST_SET,
    });
    const loadedAt = Date.now();
    await loadArranger(TEST_SET);
    const record = await waitForRuntimeHandoff({ notBeforeUnixMs: loadedAt });
    const runtime = await waitForHealthyRuntime(record, 60_000);
    if (runtime.harnessCommands !== true) {
      throw new Error('BLOCKED: staged runtime does not expose harness commands');
    }
    adapter = new RealLiveAdapter(record);
    eventStream = openHudEventStream(record);
    await eventStream.ready;

    const planPut = await requestRuntime(record, {
      method: 'PUT', route: '/plan', body: PROOF_SHOW, timeoutMs: 30_000,
    });
    if (planPut.status !== 200) throw new Error(`plan rejected: ${JSON.stringify(planPut.body)}`);
    const preflight = await requestRuntime(record, {
      method: 'POST', route: '/preflight', timeoutMs: 120_000,
    });
    if (preflight.status !== 200) throw new Error(`preflight failed: ${JSON.stringify(preflight.body)}`);
    const started = await requestRuntime(record, {
      method: 'POST', route: '/performance', timeoutMs: 120_000,
    });
    if (started.status !== 202) throw new Error(`start failed: ${JSON.stringify(started.body)}`);
    const runningTransport = await adapter.getTransport();
    proof.startedPlaying = runningTransport.isPlaying === true;

    // --- Induce the acceptance wedge: stall the bridge, then press Stop. ---
    const faultArmed = await requestRuntime(record, {
      method: 'POST',
      route: '/harness/adapter-fault',
      body: { dropNext: 50 },
      timeoutMs: 10_000,
    });
    if (faultArmed.status !== 200) throw new Error(`fault injection failed: ${JSON.stringify(faultArmed.body)}`);
    const faultAt = Date.now();

    const stopPressedAt = Date.now();
    const stopPromise = requestRuntime(record, {
      method: 'POST', route: '/performance/stop', timeoutMs: 60_000,
    }).then((response) => ({ response, elapsedMs: Date.now() - stopPressedAt }));

    // Acceptance parity: a control pressed while the stalled operation holds
    // the lock must see performance.busy — but only briefly, never minutes.
    await delay(2_000);
    const busyProbe = await requestRuntime(record, {
      method: 'POST', route: '/performance/toggle', timeoutMs: 30_000,
    });
    proof.busyDuringStall = {
      status: busyProbe.status,
      error: busyProbe.body?.error ?? null,
    };

    const stopOutcome = await stopPromise;
    proof.timings.stopResponseMs = stopOutcome.elapsedMs;
    proof.stopOutcome = {
      status: stopOutcome.response.status,
      error: stopOutcome.response.body?.error ?? null,
    };

    const failed = await pollState(
      record,
      (body) => body?.state?.performance?.status === 'error'
        && body?.state?.performance?.stopped === true,
      { timeoutMs: 30_000 },
    );
    proof.timings.failedStateMsAfterFault = Date.now() - faultAt;
    proof.failedState = {
      status: failed.state.state.performance.status,
      stopped: failed.state.state.performance.stopped,
      errorCode: failed.state.state.performance.error?.code ?? null,
    };

    // --- Bridge recovers: clear the fault, expect self-healing. ---
    const clearedAt = Date.now();
    await requestRuntime(record, {
      method: 'POST',
      route: '/harness/adapter-fault',
      body: { dropNext: 0 },
      timeoutMs: 10_000,
    });
    let recoveredTransport = null;
    while (Date.now() - clearedAt < 30_000) {
      try {
        recoveredTransport = await adapter.getTransport();
        break;
      } catch {
        await delay(1_000);
      }
    }
    if (!recoveredTransport) throw new Error('bridge did not recover after the fault was cleared');
    proof.timings.bridgeRecoveredMsAfterClear = Date.now() - clearedAt;
    // The deferred failover stop must land without any operator action.
    let transportStopped = recoveredTransport.isPlaying === false;
    while (!transportStopped && Date.now() - clearedAt < 30_000) {
      await delay(1_000);
      transportStopped = (await adapter.getTransport()).isPlaying === false;
    }
    proof.timings.transportStoppedMsAfterClear = Date.now() - clearedAt;
    proof.transportStoppedWithoutOperator = transportStopped;

    // --- Recovery controls must be accepted immediately. ---
    const reset = await requestRuntime(record, {
      method: 'POST', route: '/performance/reset', timeoutMs: 120_000,
    });
    proof.reset = { status: reset.status, error: reset.body?.error ?? null };
    const restart = await requestRuntime(record, {
      method: 'POST', route: '/performance', timeoutMs: 120_000,
    });
    proof.restart = { status: restart.status, error: restart.body?.error ?? null };
    const restartTransport = await adapter.getTransport();
    proof.restartPlaying = restartTransport.isPlaying === true;
    const cleanStop = await requestRuntime(record, {
      method: 'POST', route: '/performance/stop', timeoutMs: 60_000,
    });
    proof.cleanStop = { status: cleanStop.status, error: cleanStop.body?.error ?? null };

    hudEvents = await eventStream.close();
    eventStream = null;
    proof.hud = {
      failoverErrorEvent: hudEvents.some((event) => (
        event.type === 'error'
        && /Performance failed to a stopped state/.test(event.message ?? '')
      )),
      failoverShowStateComplete: hudEvents.some((event) => (
        event.type === 'showState' && event.state === 'Complete' && event.failed === true
      )),
    };
  } catch (error) {
    primaryError = error;
    throw error;
  } finally {
    try {
      if (eventStream) await eventStream.close().catch(() => {});
      await adapter?.stop().catch(() => {});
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
      if (await liveIsRunning()) await resetHarnessSet(TEST_SET);
      await staging?.restoreProduction();
      if (await liveIsRunning() && observerBuild) {
        await quitVerifiedLive({
          expectedLoadedBuild: observerBuild,
          expectedSetPath: TEST_SET,
          decision: 'dont_save',
        });
      }
      if (!(await liveIsRunning()) && await maxIsRunning()) await quitVerifiedMax();
    } catch (cleanupError) {
      if (primaryError) console.error(`cleanup after primary failure: ${cleanupError.message}`);
      else throw cleanupError;
    }
  }

  proof.preservedSet = {
    path: PERSISTENCE_TEST_SET,
    unchanged: (await sha256(PERSISTENCE_TEST_SET)) === preservedHashBefore,
  };
  await writeFile(ARTIFACT, `${JSON.stringify(proof, null, 2)}\n`, 'utf8');
  if (!proof.preservedSet.unchanged) {
    throw new Error('BLOCKED: preserved prepared Set hash changed during the F1 proof');
  }
  console.log(JSON.stringify(proof, null, 2));
}

async function verify() {
  const proof = JSON.parse(await readFile(ARTIFACT, 'utf8'));
  const failures = [];
  const check = (condition, message) => { if (!condition) failures.push(message); };
  check(proof.startedPlaying === true, 'performance must start playing');
  check(proof.busyDuringStall?.status === 409 && proof.busyDuringStall?.error === 'performance.busy',
    'control during the stall must see performance.busy');
  check(proof.stopOutcome?.status === 409
    && ['adapter.timeout', 'adapter.unhealthy'].includes(proof.stopOutcome?.error),
    `wedged stop must fail with a bridge error, saw ${JSON.stringify(proof.stopOutcome)}`);
  check(proof.timings?.stopResponseMs < 15_000,
    `wedged stop must settle within 15 s, took ${proof.timings?.stopResponseMs} ms`);
  check(proof.failedState?.status === 'error' && proof.failedState?.stopped === true,
    'performance must land in a failed, stopped state');
  check(proof.timings?.failedStateMsAfterFault < 30_000,
    `failed state must land within 30 s of the fault, took ${proof.timings?.failedStateMsAfterFault} ms`);
  check(proof.transportStoppedWithoutOperator === true,
    'Live transport must stop without operator action once the bridge recovers');
  check(proof.timings?.transportStoppedMsAfterClear < 30_000,
    'deferred failover stop must land within 30 s of bridge recovery');
  check(proof.reset?.status === 202, `Reset after failover must be accepted, saw ${JSON.stringify(proof.reset)}`);
  check(proof.restart?.status === 202, `Start after failover must be accepted, saw ${JSON.stringify(proof.restart)}`);
  check(proof.restartPlaying === true, 'restarted performance must play');
  check(proof.cleanStop?.status === 202, 'clean stop after restart must be accepted');
  check(proof.hud?.failoverErrorEvent === true, 'HUD must carry the failover error cue');
  check(proof.hud?.failoverShowStateComplete === true, 'HUD must carry the failed Complete showState');
  check(proof.preservedSet?.unchanged === true, 'preserved prepared Set must be untouched');
  if (failures.length > 0) {
    console.error(`F1 proof verification failed:\n- ${failures.join('\n- ')}`);
    process.exitCode = 1;
    return;
  }
  console.log('F1 proof verified');
}

const command = process.argv[2];
if (command === 'run') await run();
else if (command === 'verify') await verify();
else {
  console.error('usage: node harness/live/f1-failover-proof.mjs run|verify');
  process.exitCode = 1;
}
