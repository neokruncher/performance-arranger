import { execFile } from 'node:child_process';
import os from 'node:os';
import process from 'node:process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const SAMPLE_WINDOWS = 3;

export const MACHINE_QUIET_LIMITS = Object.freeze({
  // The 2026-09-02 release record identifies <300 tps as green and 1,859 tps
  // as red. Require two busy windows so a single instantaneous spike cannot
  // decide admission.
  diskTransfersPerSecond: 300,
  sustainedWindows: 2,
  // A Spotlight burst means its workers sustain at least one complete CPU
  // core. This is capacity-based, and is sampled over the same three windows;
  // it is not inferred from one process snapshot.
  spotlightCpuPercent: 100,
  loadAveragePerCore: 0.25,
  // H2 (approved 2026-09-04, implemented 2026-09-08). Above this, sustained,
  // a run is not worth starting: the 2026-09-02 release record puts 1,859 tps
  // at red, and 2026-09-07 saw 3,139. Everything between the quiet limit and
  // this one now RUNS and records its conditions, because a pass under load is
  // stronger evidence than a pass on an idle machine and only failures are
  // ambiguous. Hopelessness is judged on the disk itself, never on what is
  // driving it: a Time Machine backup that is finishing quietly is not a reason
  // to turn a usable machine away.
  hopelessDiskTransfersPerSecond: 2_000,
  sampleWindows: SAMPLE_WINDOWS,
});

function delay(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

async function runCommand(command, args, { acceptedExitCodes = [0] } = {}) {
  try {
    const { stdout } = await execFileAsync(command, args, {
      encoding: 'utf8',
      maxBuffer: 1024 * 1024,
    });
    return { available: true, exitCode: 0, stdout };
  } catch (error) {
    const exitCode = Number(error?.code);
    if (Number.isInteger(exitCode) && acceptedExitCodes.includes(exitCode)) {
      return {
        available: true,
        exitCode,
        stdout: String(error.stdout ?? ''),
      };
    }
    return {
      available: false,
      exitCode: Number.isInteger(exitCode) ? exitCode : null,
      stdout: String(error?.stdout ?? ''),
      error: error?.message ?? String(error),
    };
  }
}

async function sampleSpotlight(execute, wait) {
  const samples = [];
  for (let index = 0; index < SAMPLE_WINDOWS; index += 1) {
    samples.push(await execute('ps', ['-axo', 'pcpu=,comm=']));
    if (index < SAMPLE_WINDOWS - 1) await wait(1_000);
  }
  return samples;
}

export async function collectMachineQuietObservation({
  execute = runCommand,
  wait = delay,
  logicalCores = os.cpus().length,
  loadAverage = os.loadavg(),
} = {}) {
  const [iostat, tmutil, restic, spotlight] = await Promise.all([
    // iostat's first data row is cumulative since boot. The following three
    // rows are the one-second admission windows.
    execute('iostat', ['-Id', 'disk0', '1', String(SAMPLE_WINDOWS + 1)]),
    execute('tmutil', ['status']),
    execute('pgrep', ['-x', 'restic'], { acceptedExitCodes: [0, 1] }),
    sampleSpotlight(execute, wait),
  ]);
  return { iostat, tmutil, restic, spotlight, logicalCores, loadAverage };
}

function numericRows(output) {
  return String(output).split('\n').map((line) => line.trim()).filter((line) => (
    /^(?:\d+(?:\.\d+)?\s+){2}\d+(?:\.\d+)?$/u.test(line)
  )).map((line) => line.split(/\s+/u).map(Number));
}

export function parseIostatTransfers(output) {
  const rows = numericRows(output);
  if (rows.length < SAMPLE_WINDOWS + 1) {
    throw new Error(`iostat returned ${Math.max(0, rows.length - 1)} of ${SAMPLE_WINDOWS} sample windows`);
  }
  return rows.slice(1, SAMPLE_WINDOWS + 1).map((row) => row[1]);
}

export function parseSpotlightCpu(output) {
  return String(output).split('\n').reduce((total, line) => {
    const match = line.trim().match(/^(\d+(?:\.\d+)?)\s+(.+)$/u);
    if (!match) return total;
    const executable = match[2].trim().split('/').at(-1);
    return /^(?:mds_stores|mdworker|mdworker_shared)$/u.test(executable)
      ? total + Number(match[1])
      : total;
  }, 0);
}

function blocker(signal, summary, action) {
  return { signal, summary, action };
}

function unavailable(signal, tool, subject) {
  return blocker(
    `${signal}-unavailable`,
    `cannot assess ${subject} because ${tool} is unavailable`,
    `restore ${tool}, then rerun`,
  );
}

export function assessMachineQuiet(observation) {
  const blockers = [];
  const advisories = [];
  const metrics = {
    diskTransfersPerSecond: [],
    spotlightCpuPercent: [],
    logicalCores: Number(observation.logicalCores) || 1,
    loadAverage: Array.isArray(observation.loadAverage) ? observation.loadAverage : [],
  };

  if (!observation.iostat?.available) {
    blockers.push(unavailable('disk0', 'iostat', 'disk0'));
  } else {
    try {
      metrics.diskTransfersPerSecond = parseIostatTransfers(observation.iostat.stdout);
      const busy = metrics.diskTransfersPerSecond.filter((value) => (
        value >= MACHINE_QUIET_LIMITS.diskTransfersPerSecond
      ));
      const hopeless = metrics.diskTransfersPerSecond.filter((value) => (
        value >= MACHINE_QUIET_LIMITS.hopelessDiskTransfersPerSecond
      ));
      if (hopeless.length >= MACHINE_QUIET_LIMITS.sustainedWindows) {
        metrics.hopelessDisk = true;
      }
      if (busy.length >= MACHINE_QUIET_LIMITS.sustainedWindows) {
        blockers.push(blocker(
          'disk0',
          `disk0 reached ${Math.round(Math.max(...busy))} tps in ${busy.length} of `
            + `${metrics.diskTransfersPerSecond.length} one-second samples `
            + `(quiet limit is under ${MACHINE_QUIET_LIMITS.diskTransfersPerSecond} tps)`,
          'wait for disk activity to settle, then rerun',
        ));
      }
    } catch {
      blockers.push(unavailable('disk0', 'iostat', 'disk0'));
    }
  }

  if (!observation.tmutil?.available || observation.tmutil.exitCode !== 0) {
    blockers.push(unavailable('time-machine', 'tmutil', 'Time Machine'));
  } else if (/\bRunning\s*=\s*1\s*;/u.test(observation.tmutil.stdout)) {
    blockers.push(blocker(
      'time-machine',
      'Time Machine is running',
      'wait for the backup to finish, then rerun',
    ));
  } else if (!/\bRunning\s*=\s*0\s*;/u.test(observation.tmutil.stdout)) {
    blockers.push(unavailable('time-machine', 'tmutil', 'Time Machine'));
  }

  if (!observation.restic?.available || ![0, 1].includes(observation.restic.exitCode)) {
    blockers.push(unavailable('restic', 'pgrep', 'restic'));
  } else if (observation.restic.exitCode === 0 && observation.restic.stdout.trim()) {
    blockers.push(blocker('restic', 'restic is running', 'wait for restic to finish, then rerun'));
  }

  if (
    !Array.isArray(observation.spotlight)
    || observation.spotlight.length < SAMPLE_WINDOWS
    || observation.spotlight.some((sample) => !sample?.available || sample.exitCode !== 0)
  ) {
    blockers.push(unavailable('spotlight', 'ps', 'Spotlight activity'));
  } else {
    metrics.spotlightCpuPercent = observation.spotlight
      .slice(0, SAMPLE_WINDOWS)
      .map(({ stdout }) => parseSpotlightCpu(stdout));
    const burstWindows = metrics.spotlightCpuPercent.filter((value) => (
      value >= MACHINE_QUIET_LIMITS.spotlightCpuPercent
    ));
    if (burstWindows.length >= MACHINE_QUIET_LIMITS.sustainedWindows) {
      blockers.push(blocker(
        'spotlight',
        `Spotlight used at least one full CPU core in ${burstWindows.length} of `
          + `${metrics.spotlightCpuPercent.length} samples`,
        'wait for indexing to settle, then rerun',
      ));
    }
  }

  const loadOne = Number(metrics.loadAverage[0]);
  metrics.loadAveragePerCore = Number.isFinite(loadOne) ? loadOne / metrics.logicalCores : 0;
  if (metrics.loadAveragePerCore > MACHINE_QUIET_LIMITS.loadAveragePerCore) {
    advisories.push({
      signal: 'load-average',
      summary: `load average ${loadOne.toFixed(2)} is above one quarter of `
        + `${metrics.logicalCores} logical cores`,
    });
  }

  return {
    ok: blockers.length === 0,
    // H2: the only condition that still refuses a run.
    hopeless: metrics.hopelessDisk === true,
    dominant: blockers[0] ?? null,
    blockers,
    advisories,
    metrics,
    conditions: [...blockers, ...advisories],
  };
}

export function formatMachineQuietRefusal(result) {
  const dominant = result?.dominant;
  if (!dominant) return 'BLOCKED: machine quiet state could not be determined; rerun the gate';
  return `BLOCKED: machine is not quiet: ${dominant.summary}; ${dominant.action}`;
}

// V0: admission is a poll, not a snapshot. On 2026-09-04 step 6/8 of
// release:refresh quit Live, and the disk churn from that very quit failed step
// 7/8's admission check — a run that had passed everything reported BLOCKED.
// Asserting once means the gate refuses the machine it just disturbed itself.
//
// This lowers nothing. A machine that never settles is still refused, in the
// same one actionable line, naming the same dominant signal; the refusal only
// gains how long it waited. An explicit `observation` is still asserted once,
// because a fixed sample cannot become quiet by being read again.
export const MACHINE_QUIET_SETTLE = Object.freeze({
  timeoutMs: 120_000,
  intervalMs: 5_000,
});

export async function admitMachineConditions({
  observation,
  collectOptions,
  collect = collectMachineQuietObservation,
  writeWarning = (line) => process.stderr.write(`${line}\n`),
  settleTimeoutMs = MACHINE_QUIET_SETTLE.timeoutMs,
  settleIntervalMs = MACHINE_QUIET_SETTLE.intervalMs,
  wait = delay,
  now = () => Date.now(),
} = {}) {
  const startedAt = now();
  const deadline = startedAt + settleTimeoutMs;
  let announcedWait = false;
  let result;
  for (;;) {
    result = assessMachineQuiet(observation ?? await collect(collectOptions));
    if (!result.hopeless) break;
    const waitedMs = now() - startedAt;
    if (observation || now() >= deadline) {
      const suffix = observation || waitedMs <= 0
        ? ''
        : ` (waited ${Math.round(waitedMs / 1_000)}s)`;
      const error = new Error(`${formatMachineQuietRefusal(result)}${suffix}`);
      error.code = 'machine.not_quiet';
      error.details = { ...result, waitedMs };
      throw error;
    }
    if (!announcedWait) {
      announcedWait = true;
      writeWarning(
        `WARN machine admission: ${result.dominant.summary}; waiting up to `
          + `${Math.round(settleTimeoutMs / 1_000)}s for it to settle`,
      );
    }
    await wait(settleIntervalMs);
  }
  // Not quiet is no longer a refusal — it is a qualifier that travels with the
  // result. A green here is green, and stronger for the conditions; a red is
  // read against them, which is what `classifyLiveGateFailure` already does
  // when a timing failure arrives with measured stalls.
  if (!result.ok) {
    writeWarning(
      `WARN machine admission: ${result.dominant.summary}; running anyway and `
        + 'recording it — a pass under load is stronger evidence than a pass on an '
        + 'idle machine, and only a failure is ambiguous',
    );
  }
  for (const advisory of result.advisories) {
    writeWarning(`WARN machine admission: ${advisory.summary}; recorded, not blocking`);
  }
  return {
    admitted: true,
    quiet: result.ok,
    degraded: !result.ok,
    conditions: result.conditions,
    metrics: result.metrics,
    waitedMs: now() - startedAt,
  };
}
