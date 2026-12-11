// F0 — measure real-rig bridge command RTT and Live idle CPU against the
// preserved C11 prepared Set (the maintainer's plugin prep). See the F0 expanded
// protocol in the maintainer's private notes ("2026-08-31-c11-findings-remediation").
//
// usage: node harness/live/f0-bridge-rtt.mjs run|verify
//
// Hard rules: never createFreshPersistenceCopy(), never save the Set; the
// .als must hash-match before and after. Command failures are data.
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { access, readFile, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import process from 'node:process';
import { promisify } from 'node:util';
import { PERSISTENCE_TEST_SET, REPO_ROOT } from './config.mjs';
import { ensureLiveReady, loadArranger, resetHarnessSet } from './live.mjs';
import { percentile, startProcessSampler, summarizeProcessSamples } from './metrics.mjs';
import { sendObserverCommand } from './observer-command.mjs';
import { liveIsRunning, maxIsRunning } from './process.mjs';
import { quitVerifiedLive } from './quit-live.mjs';
import { quitVerifiedMax } from './quit-max.mjs';
import { RealLiveAdapter } from './real-live-adapter.mjs';
import {
  RUNTIME_HANDOFF,
  removeStaleRuntimeHandoff,
  shutdownShellRuntime,
  waitForHealthyRuntime,
  waitForRuntimeHandoff,
} from './shell-runtime.mjs';
import { stageAuthorized, STAGING_MODES } from './staging.mjs';

const execFileAsync = promisify(execFile);
const ARTIFACT = path.join(REPO_ROOT, 'harness', 'out', 'f0-bridge-rtt.json');
const READ_SAMPLES = 100;
const WRITE_SAMPLES = 50;
const IDLE_CPU_WINDOW_MS = 30_000;
const READ_CLASSES = ['transportRead', 'slotRead', 'meterRead'];
const CLASSES_BY_PHASE = {
  idle: [...READ_CLASSES, 'armWrite', 'transportWrite'],
  playing: [...READ_CLASSES, 'armWrite'],
};

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function sha256(file) {
  return createHash('sha256').update(await readFile(file)).digest('hex');
}

async function capture(command, args) {
  try {
    const { stdout } = await execFileAsync(command, args);
    return stdout.trim();
  } catch (error) {
    return `unavailable: ${error.message}`;
  }
}

function summarizeRtt(samples, errors) {
  const finite = samples.filter(Number.isFinite);
  const sorted = finite.toSorted((left, right) => left - right);
  const round = (value) => Math.round(value * 100) / 100;
  return {
    count: finite.length,
    errors,
    minMs: round(sorted[0] ?? 0),
    meanMs: round(finite.reduce((total, value) => total + value, 0) / (finite.length || 1)),
    p50Ms: round(percentile(finite, 0.5)),
    p90Ms: round(percentile(finite, 0.9)),
    p95Ms: round(percentile(finite, 0.95)),
    p99Ms: round(percentile(finite, 0.99)),
    maxMs: round(sorted.at(-1) ?? 0),
  };
}

async function sampleClass(iterations, operation) {
  const samples = [];
  const errorCounts = {};
  for (let index = 0; index < iterations; index += 1) {
    const startedAt = performance.now();
    try {
      await operation(index);
      samples.push(performance.now() - startedAt);
    } catch (error) {
      const code = error?.code ?? 'error';
      errorCounts[code] = (errorCounts[code] ?? 0) + 1;
    }
  }
  return summarizeRtt(samples, errorCounts);
}

async function samplePhase(adapter, { track, slot, includeTransportWrite }) {
  const phase = {};
  phase.transportRead = await sampleClass(READ_SAMPLES, () => adapter.getTransport());
  phase.slotRead = await sampleClass(READ_SAMPLES, () => adapter.getSlot(track, slot));
  phase.meterRead = await sampleClass(READ_SAMPLES, () => adapter.getTrackMeter(track));
  // Toggle ends disarmed because WRITE_SAMPLES is even.
  phase.armWrite = await sampleClass(WRITE_SAMPLES, (index) => adapter.arm(track, index % 2 === 0));
  if (includeTransportWrite) {
    phase.transportWrite = await sampleClass(WRITE_SAMPLES, () => adapter.setSongTime(0));
  }
  return phase;
}

function windowedCpu(samples, fromUnixMs, toUnixMs) {
  const inWindow = samples.filter(({ observedAtUnixMs }) => (
    observedAtUnixMs >= fromUnixMs && observedAtUnixMs <= toUnixMs
  ));
  return summarizeProcessSamples(inWindow);
}

async function run() {
  if (await liveIsRunning()) throw new Error('BLOCKED: Live must be stopped before the F0 run');
  if (await maxIsRunning()) throw new Error('BLOCKED: bundled Max must be stopped before the F0 run');
  await access(PERSISTENCE_TEST_SET);
  const setHashBefore = await sha256(PERSISTENCE_TEST_SET);

  const environment = {
    observedAtIso: new Date().toISOString(),
    uptime: await capture('uptime', []),
    hardware: `${os.type()} ${os.release()} ${os.arch()} ${os.cpus().length} cores`,
    topCpuProcesses: (await capture('ps', ['aux', '-r'])).split('\n').slice(0, 8),
  };

  let adapter;
  let staging;
  let observerBuild;
  let processSampler;
  let processSamples = [];
  let primaryError;
  const marks = {};
  const mark = (name) => { marks[name] = Date.now(); };

  try {
    processSampler = startProcessSampler({ intervalMs: 500 });
    mark('launchStart');
    const ready = await ensureLiveReady(PERSISTENCE_TEST_SET);
    observerBuild = ready.heartbeatBuild;
    mark('liveReady');

    // The Set was saved with the production device loaded; its runtime hands
    // off without /cmd. Retire it before staging the test build.
    try {
      await waitForRuntimeHandoff({ notBeforeUnixMs: 0, timeoutMs: 45_000 });
      await shutdownShellRuntime();
    } catch (error) {
      if (!/handoff/.test(error.message)) throw error;
    }
    await removeStaleRuntimeHandoff();

    staging = await stageAuthorized({
      mode: STAGING_MODES.DEVELOPMENT_TEST,
      expectedSetPath: PERSISTENCE_TEST_SET,
    });
    // reload_device restores the saved production instance via undo, so it
    // can never pick up staged test bytes. Delete only the disposable
    // ARR-Control shell track (in-memory; discarded at the Don't Save quit)
    // and load a fresh device from the staged test AMXD instead.
    const reloadedAt = Date.now();
    await sendObserverCommand(
      'delete_tracks_with_prefix',
      { prefix: 'ARR-Control' },
      PERSISTENCE_TEST_SET,
    );
    await loadArranger(PERSISTENCE_TEST_SET);
    const record = await waitForRuntimeHandoff({ notBeforeUnixMs: reloadedAt, timeoutMs: 60_000 });
    const runtime = await waitForHealthyRuntime(record, 60_000);
    if (runtime.harnessCommands !== true) {
      throw new Error('BLOCKED: staged runtime does not expose harness /cmd');
    }
    mark('runtimeReady');

    adapter = new RealLiveAdapter(record);
    await adapter.stop();
    await adapter.setSongTime(0);

    const dump = await sendObserverCommand('dump', {}, PERSISTENCE_TEST_SET);
    const laneNames = dump.song.tracks
      .map(({ name }) => name)
      .filter((name) => /^ARR-L\d+-(Audio|MIDI)$/.test(name));
    const audioLanes = laneNames.filter((name) => name.endsWith('-Audio'));
    if (laneNames.length === 0) {
      throw new Error('BLOCKED: preserved Set has no ARR-L lanes; expected the saved prepared rig');
    }
    const track = audioLanes[0] ?? laneNames[0];
    let clipSlot = null;
    for (let slot = 0; slot < 9; slot += 1) {
      const state = await adapter.getSlot(track, slot);
      if (state?.hasClip) { clipSlot = slot; break; }
    }

    mark('idleCpuStart');
    await delay(IDLE_CPU_WINDOW_MS);
    mark('idleCpuEnd');

    mark('idleRttStart');
    const idle = await samplePhase(adapter, { track, slot: clipSlot ?? 0, includeTransportWrite: true });
    mark('idleRttEnd');

    mark('playStart');
    await adapter.play();
    if (clipSlot !== null) {
      try {
        await adapter.fireSlot(track, clipSlot, {});
      } catch (error) {
        environment.playingClipNote = `existing clip fire failed: ${error.message}`;
      }
    }
    await delay(5_000);
    const playing = await samplePhase(adapter, { track, slot: clipSlot ?? 0, includeTransportWrite: false });
    mark('playEnd');
    await adapter.stop();
    await adapter.setSongTime(0);

    processSamples = await processSampler.stop();
    processSampler = null;

    const artifact = {
      schemaVersion: 1,
      recordedAtIso: new Date().toISOString(),
      environment,
      set: { path: PERSISTENCE_TEST_SET, sha256Before: setHashBefore },
      builds: { observer: observerBuild, runtime: record.build ?? null },
      measurement: {
        track,
        clipSlot,
        laneCount: laneNames.length,
        readSamplesPerClass: READ_SAMPLES,
        writeSamplesPerClass: WRITE_SAMPLES,
        setupDurationsMs: {
          liveLaunchToReady: marks.liveReady - marks.launchStart,
          readyToRuntime: marks.runtimeReady - marks.liveReady,
        },
      },
      phases: { idle, playing },
      cpu: {
        idle: windowedCpu(processSamples, marks.idleCpuStart, marks.idleCpuEnd),
        idleRtt: windowedCpu(processSamples, marks.idleRttStart, marks.idleRttEnd),
        playing: windowedCpu(processSamples, marks.playStart, marks.playEnd),
      },
    };
    await writeFile(ARTIFACT, `${JSON.stringify(artifact, null, 2)}\n`, 'utf8');
  } catch (error) {
    primaryError = error;
    throw error;
  } finally {
    try {
      if (processSampler) await processSampler.stop().catch(() => {});
      await adapter?.stop().catch(() => {});
      await adapter?.setSongTime(0).catch(() => {});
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
      if (await liveIsRunning()) await resetHarnessSet(PERSISTENCE_TEST_SET);
      await staging?.restoreProduction();
      if (await liveIsRunning() && observerBuild) {
        await quitVerifiedLive({
          expectedLoadedBuild: observerBuild,
          expectedSetPath: PERSISTENCE_TEST_SET,
          decision: 'dont_save',
        });
      }
      if (!(await liveIsRunning()) && await maxIsRunning()) await quitVerifiedMax();
    } catch (cleanupError) {
      if (primaryError) console.error(`cleanup after primary failure: ${cleanupError.message}`);
      else throw cleanupError;
    }
  }

  const setHashAfter = await sha256(PERSISTENCE_TEST_SET);
  const artifact = JSON.parse(await readFile(ARTIFACT, 'utf8'));
  artifact.set.sha256After = setHashAfter;
  artifact.set.unchanged = setHashAfter === setHashBefore;
  await writeFile(ARTIFACT, `${JSON.stringify(artifact, null, 2)}\n`, 'utf8');
  if (!artifact.set.unchanged) {
    throw new Error(`BLOCKED: preserved Set hash changed (${setHashBefore} -> ${setHashAfter})`);
  }
  console.log(JSON.stringify({
    artifact: ARTIFACT,
    setUnchanged: artifact.set.unchanged,
    idle: artifact.phases.idle,
    playing: artifact.phases.playing,
    cpu: artifact.cpu,
  }, null, 2));
}

async function verify() {
  const artifact = JSON.parse(await readFile(ARTIFACT, 'utf8'));
  const failures = [];
  const check = (condition, message) => { if (!condition) failures.push(message); };
  check(artifact.schemaVersion === 1, 'schemaVersion must be 1');
  check(artifact.set?.unchanged === true, 'preserved Set hash must be unchanged');
  for (const [phaseName, classes] of Object.entries(CLASSES_BY_PHASE)) {
    const phase = artifact.phases?.[phaseName];
    check(Boolean(phase), `phase missing: ${phaseName}`);
    if (!phase) continue;
    for (const className of classes) {
      const summary = phase[className];
      check(Boolean(summary), `${phaseName}.${className} missing`);
      if (!summary) continue;
      const minimum = className.endsWith('Write') ? WRITE_SAMPLES : READ_SAMPLES;
      const errorCount = Object.values(summary.errors ?? {})
        .reduce((total, value) => total + value, 0);
      check(
        summary.count + errorCount >= minimum,
        `${phaseName}.${className} sampled ${summary.count}+${errorCount} < ${minimum}`,
      );
      check(summary.count > 0, `${phaseName}.${className} has no successful samples`);
      const ordered = [summary.p50Ms, summary.p90Ms, summary.p95Ms, summary.p99Ms, summary.maxMs];
      check(
        ordered.every((value, index) => (
          Number.isFinite(value) && value >= 0 && (index === 0 || value >= ordered[index - 1])
        )),
        `${phaseName}.${className} percentiles not finite/ascending`,
      );
    }
  }
  for (const window of ['idle', 'idleRtt', 'playing']) {
    check(
      Number.isFinite(artifact.cpu?.[window]?.live?.cpuPercent?.p95),
      `cpu.${window}.live summary missing`,
    );
    check(artifact.cpu?.[window]?.intervalSamples > 0, `cpu.${window} has no samples`);
  }
  if (failures.length > 0) {
    console.error(`F0 artifact verification failed:\n- ${failures.join('\n- ')}`);
    process.exitCode = 1;
    return;
  }
  console.log('F0 artifact verified');
}

const command = process.argv[2];
if (command === 'run') await run();
else if (command === 'verify') await verify();
else {
  console.error('usage: node harness/live/f0-bridge-rtt.mjs run|verify');
  process.exitCode = 1;
}
