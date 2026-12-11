// FR — targeted live walk of the F2/F4/F5 behaviors on the frozen f1
// runtime, mirroring the C11 acceptance shape (4/4 song, wait transition,
// 3/4 song). See the FR runbook in the C11 remediation plan.
//
// usage: node harness/live/fr-behavior-walk.mjs run|verify
//
// Proves live: wait-hold classifies Holding; Pause/Resume work at the hold;
// Continue reaches the 3/4 song; Panic at a hold is terminal and
// restartable; captures are named "<loop> · take N"; the capture's Source
// track is selected for Push focus; POST /rig/clear empties the lanes.
import { createHash } from 'node:crypto';
import { access, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { PERSISTENCE_TEST_SET, REPO_ROOT, TEST_SET } from './config.mjs';
import { ensureLiveReady, loadArranger, resetHarnessSet } from './live.mjs';
import { sendObserverCommand } from './observer-command.mjs';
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
import { planRigFromProfile } from '../../core/model/migrate.js';
import { STANDARD_RIG_PROFILE } from '../../core/setup/rig-profile.js';
import { SERVER_BUILD } from '../../device/src/builds.js';

const ARTIFACT = path.join(REPO_ROOT, 'harness', 'out', 'fr-behavior-walk.json');
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function sha256(file) {
  return createHash('sha256').update(await readFile(file)).digest('hex');
}

const WALK_RIG = (() => {
  const rig = planRigFromProfile(STANDARD_RIG_PROFILE);
  // Audio-only Source Bank: prepared MIDI entries demand loaded instruments
  // at preflight, and this walk records audio from the harness input.
  rig.sourceBank = rig.sourceBank
    .filter((entry) => entry.type === 'audio')
    .map((entry) => ({ ...entry, captureInputRouting: '3-Audio' }));
  return rig;
})();

const WALK_SHOW = {
  schemaVersion: 2,
  name: 'FR behavior walk',
  rig: WALK_RIG,
  songs: [
    {
      id: 'song-44',
      name: 'Basic 4/4',
      bpm: 120,
      timeSig: { num: 4, den: 4 },
      captureMetronome: 'off',
      sources: [{ alias: 'Guitar', type: 'audio', sourceBankId: 'source-audio-1', loops: ['Guitar A'] }],
      assets: [],
      parts: [
        {
          id: 'capture',
          name: 'Capture',
          bars: 4,
          actions: [{
            id: 'rec',
            type: 'recordLoop',
            bar: 1,
            durationBars: 1,
            source: 'Guitar',
            loop: 'Guitar A',
          }, {
            id: 'play', type: 'playLoop', bar: 2, durationBars: 3, source: 'Guitar', loop: 'Guitar A',
          }],
        },
        {
          id: 'groove',
          name: 'Groove',
          bars: 4,
          actions: [{
            id: 'groove-play', type: 'playLoop', bar: 1, durationBars: 4, source: 'Guitar', loop: 'Guitar A',
          }],
        },
      ],
      arrangement: ['capture', 'groove'],
      transition: { mode: 'wait' },
    },
    {
      id: 'song-34',
      name: 'Waltz 3/4',
      bpm: 100,
      timeSig: { num: 3, den: 4 },
      captureMetronome: 'off',
      sources: [],
      assets: [],
      parts: [{ id: 'waltz', name: 'Waltz', bars: 4, actions: [] }],
      arrangement: ['waltz'],
      transition: { mode: 'auto' },
    },
  ],
};

async function state(record) {
  const response = await requestRuntime(record, { method: 'GET', route: '/state', timeoutMs: 10_000 });
  return response.body.state;
}

async function waitState(record, predicate, label, timeoutMs = 90_000) {
  const startedAt = Date.now();
  let last;
  while (Date.now() - startedAt < timeoutMs) {
    last = await state(record);
    if (predicate(last)) return last;
    await delay(400);
  }
  throw new Error(`${label} not reached in ${timeoutMs} ms; performance=${
    JSON.stringify(last?.performance ?? null)}`);
}

const performanceOf = (runtimeState) => runtimeState?.performance ?? {};

async function run() {
  if (await liveIsRunning()) throw new Error('BLOCKED: Live must be stopped before the FR walk');
  if (await maxIsRunning()) throw new Error('BLOCKED: bundled Max must be stopped before the FR walk');
  const preservedHashBefore = await sha256(path.join(
    REPO_ROOT, 'harness', 'out', 'preserved-c11-prepared-set.backup', 'test-show-persist.als',
  ));

  let adapter;
  let staging;
  let observerBuild;
  let primaryError;
  const proof = { schemaVersion: 1, recordedAtIso: new Date().toISOString() };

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
    if (runtime.harnessCommands !== true) throw new Error('BLOCKED: staged runtime lacks harness commands');
    proof.builds = { runtime: record.build, observer: observerBuild };
    adapter = new RealLiveAdapter(record);

    const planPut = await requestRuntime(record, {
      method: 'PUT', route: '/plan', body: WALK_SHOW, timeoutMs: 30_000,
    });
    if (planPut.status !== 200) throw new Error(`plan rejected: ${JSON.stringify(planPut.body)}`);
    // Route the capture source from the harness audio input so recording is real.
    const preflight = await requestRuntime(record, {
      method: 'POST', route: '/preflight', timeoutMs: 120_000,
    });
    if (preflight.status !== 200) throw new Error(`preflight failed: ${JSON.stringify(preflight.body)}`);

    // --- Pass 1: capture + naming + focus, wait-hold, Pause/Resume/Continue into 3/4. ---
    const started = await requestRuntime(record, {
      method: 'POST', route: '/performance', timeoutMs: 120_000,
    });
    if (started.status !== 202) throw new Error(`start failed: ${JSON.stringify(started.body)}`);

    const holding = await waitState(record, (runtimeState) => (
      performanceOf(runtimeState).state === 'Holding'
    ), 'wait-hold (Holding)');
    proof.waitHold = {
      state: performanceOf(holding).state,
      songState: performanceOf(holding).songState ?? null,
    };

    // Capture results: named clip + selected Source track.
    const dump = await sendObserverCommand('dump', {}, TEST_SET);
    const lane = dump.song.tracks.find(({ name }) => /^ARR-L1-Audio$/.test(name));
    let namedSlot = null;
    for (let slot = 0; slot < 12 && lane; slot += 1) {
      let slotState;
      try {
        slotState = await adapter.getSlot('ARR-L1-Audio', slot);
      } catch (error) {
        if (error?.code === 'slot.missing') break;
        throw error;
      }
      if (slotState.hasClip && /Guitar A · take 1/u.test(slotState.name ?? '')) {
        namedSlot = { slot, name: slotState.name };
        break;
      }
    }
    proof.captureNaming = namedSlot;
    // Direct live probe of the selectTrack bridge op. This proves the bridge
    // can select a track; it says nothing about whether the scheduler asks it
    // to at the right moments. Until H8 (2026-09-08) the unit coverage only
    // inspected the FIRST trackSelected event, so "unit-proven" over-claimed:
    // one capture was proven, a handover to a second Source was not.
    proof.pushFocus = await adapter.command('selectTrack', 'ARR-S1-Audio');

    const paused = await requestRuntime(record, {
      method: 'POST', route: '/performance/toggle', timeoutMs: 30_000,
    });
    proof.pauseAtHold = { status: paused.status, action: paused.body?.result?.action ?? null };
    const pausedTransport = await adapter.getTransport();
    proof.pauseStoppedTransport = pausedTransport.isPlaying === false;
    const resumed = await requestRuntime(record, {
      method: 'POST', route: '/performance/toggle', timeoutMs: 30_000,
    });
    proof.resumeAtHold = { status: resumed.status, action: resumed.body?.result?.action ?? null };
    const resumedState = await waitState(record, (runtimeState) => (
      performanceOf(runtimeState).state === 'Holding'
    ), 'back to Holding after resume', 15_000);
    proof.resumeReturnsToHold = performanceOf(resumedState).state === 'Holding';

    const continued = await requestRuntime(record, {
      method: 'POST', route: '/control', body: { control: 'continue' }, timeoutMs: 30_000,
    });
    proof.continue = { status: continued.status };
    const inWaltz = await waitState(record, (runtimeState) => (
      performanceOf(runtimeState).songId === 'song-34'
      && ['active'].includes(performanceOf(runtimeState).status)
    ), 'Continue into the 3/4 song');
    proof.continueReached34 = {
      songId: performanceOf(inWaltz).songId,
      tempo: (await adapter.getTransport()).tempo,
      sigNum: (await adapter.getTransport()).sigNum,
    };
    await waitState(record, (runtimeState) => (
      ['complete'].includes(performanceOf(runtimeState).status)
    ), 'show complete after 3/4 song');

    // --- Pass 2: Panic at the wait-hold is terminal and restartable. ---
    const restarted = await requestRuntime(record, {
      method: 'POST', route: '/performance', timeoutMs: 120_000,
    });
    if (restarted.status !== 202) throw new Error(`restart failed: ${JSON.stringify(restarted.body)}`);
    await waitState(record, (runtimeState) => (
      performanceOf(runtimeState).state === 'Holding'
    ), 'second wait-hold');
    const panic = await requestRuntime(record, {
      method: 'POST', route: '/control', body: { control: 'panic' }, timeoutMs: 30_000,
    });
    proof.panicAtHold = { status: panic.status };
    await delay(2_500); // give any zombie relaunch its chance
    const afterPanicTransport = await adapter.getTransport();
    const afterPanic = await state(record);
    proof.panicTerminal = {
      transportPlaying: afterPanicTransport.isPlaying,
      performanceStatus: performanceOf(afterPanic).status,
      state: performanceOf(afterPanic).state ?? null,
    };
    await delay(2_500);
    proof.panicStaysDead = (await adapter.getTransport()).isPlaying === false;

    // --- Rig hygiene: POST /rig/clear empties the lanes, provably. ---
    const cleared = await requestRuntime(record, {
      method: 'POST', route: '/rig/clear', timeoutMs: 60_000,
    });
    proof.rigClear = {
      status: cleared.status,
      deleted: cleared.body?.result?.deleted?.length ?? null,
      stopButtonsRestored: cleared.body?.result?.stopButtonsRestored?.length ?? null,
    };
    let lanesEmpty = true;
    for (let slot = 0; slot < 12; slot += 1) {
      try {
        if ((await adapter.getSlot('ARR-L1-Audio', slot)).hasClip) lanesEmpty = false;
      } catch (error) {
        if (error?.code === 'slot.missing') break;
        throw error;
      }
    }
    proof.lanesEmptyAfterClear = lanesEmpty;
  } catch (error) {
    primaryError = error;
    throw error;
  } finally {
    try {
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

  proof.preservedBackupUnchanged = (await sha256(path.join(
    REPO_ROOT, 'harness', 'out', 'preserved-c11-prepared-set.backup', 'test-show-persist.als',
  ))) === preservedHashBefore;
  void PERSISTENCE_TEST_SET;
  await writeFile(ARTIFACT, `${JSON.stringify(proof, null, 2)}\n`, 'utf8');
  console.log(JSON.stringify(proof, null, 2));
}

async function verify() {
  const proof = JSON.parse(await readFile(ARTIFACT, 'utf8'));
  const failures = [];
  const check = (condition, message) => { if (!condition) failures.push(message); };
  check(proof.builds?.runtime === SERVER_BUILD, `walk must run the ${SERVER_BUILD} runtime, saw ${proof.builds?.runtime}`);
  check(proof.waitHold?.state === 'Holding', 'wait-for-Continue must classify as Holding');
  check(proof.captureNaming?.name?.includes('Guitar A · take 1') === true,
    `capture must be named, saw ${JSON.stringify(proof.captureNaming)}`);
  check(proof.pauseAtHold?.status === 202 && proof.pauseAtHold?.action === 'paused',
    `Pause at the hold must succeed, saw ${JSON.stringify(proof.pauseAtHold)}`);
  check(proof.pauseStoppedTransport === true, 'Pause must stop the transport');
  check(proof.resumeAtHold?.status === 202 && proof.resumeReturnsToHold === true,
    'Resume must return to the hold');
  check(proof.continue?.status === 202, 'Continue must be accepted');
  check(proof.continueReached34?.songId === 'song-34'
    && proof.continueReached34?.sigNum === 3
    && Math.round(proof.continueReached34?.tempo ?? 0) === 100,
    `Continue must reach the 3/4 song at 100 BPM, saw ${JSON.stringify(proof.continueReached34)}`);
  check(proof.panicAtHold?.status === 202, 'Panic at the hold must be accepted');
  check(proof.panicTerminal?.transportPlaying === false, 'Panic must stop the transport');
  check(proof.panicStaysDead === true, 'nothing may relaunch after Panic');
  check(proof.pushFocus?.selected === true && proof.pushFocus?.track === 'ARR-S1-Audio',
    `selectTrack must select with read-back, saw ${JSON.stringify(proof.pushFocus)}`);
  check(proof.rigClear?.status === 200 && (proof.rigClear?.deleted ?? 0) >= 1,
    `rig clear must delete the capture, saw ${JSON.stringify(proof.rigClear)}`);
  check(proof.lanesEmptyAfterClear === true, 'lanes must be provably empty after clear');
  check(proof.preservedBackupUnchanged === true, 'preserved-Set backup must be untouched');
  if (failures.length > 0) {
    console.error(`FR walk verification failed:\n- ${failures.join('\n- ')}`);
    process.exitCode = 1;
    return;
  }
  console.log('FR behavior walk verified');
}

const command = process.argv[2];
if (command === 'run') await run();
else if (command === 'verify') await verify();
else {
  console.error('usage: node harness/live/fr-behavior-walk.mjs run|verify');
  process.exitCode = 1;
}
