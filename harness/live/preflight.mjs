import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { lstat, readlink } from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import {
  LIVE_VERSION_PATTERN,
  MAX_HEARTBEAT_AGE_MS,
  OBSERVER_BUILD_FILE,
  OBSERVER_HEARTBEAT,
  TEST_SET,
  REPO_ROOT,
} from './config.mjs';
import { assessHeartbeat } from './shared-resource.mjs';
import { liveIsRunning } from './process.mjs';
import { inspectRuntime } from './shell-runtime.mjs';
import { arrangerStagingPaths, resolveUserLibrary } from './user-library.mjs';

async function readJson(file) {
  try {
    return JSON.parse(await readFile(file, 'utf8'));
  } catch (error) {
    if (error?.code === 'ENOENT') return undefined;
    throw error;
  }
}

/**
 * The Set path the observer last reported, or undefined when Live is not
 * running or has never heartbeat.
 *
 * H3: cleanup needs to know what Live is HOLDING, not what a run intended to
 * open. Callers must still pass the result through assertAllowedTestSet - this
 * reports an observation, it does not authorize acting on one.
 */
export async function observedSetPath() {
  if (!(await liveIsRunning())) return undefined;
  const heartbeat = await readJson(OBSERVER_HEARTBEAT);
  const setPath = heartbeat?.setPath;
  return typeof setPath === 'string' && setPath.length > 0 ? setPath : undefined;
}

export async function getLivePreflight(expectedSetPath = TEST_SET, expectedBuild) {
  const [running, heartbeat, buildRecord] = await Promise.all([
    liveIsRunning(),
    readJson(OBSERVER_HEARTBEAT),
    readJson(OBSERVER_BUILD_FILE),
  ]);

  if (!running) {
    return {
      status: 'STOPPED',
      authorized: false,
      expectedSetPath,
      reasons: ['Live is not running'],
    };
  }

  const assessment = assessHeartbeat({
    heartbeat,
    expectedBuild: expectedBuild ?? buildRecord?.build,
    expectedSetPath,
    maxAgeMs: MAX_HEARTBEAT_AGE_MS,
    liveVersionPattern: LIVE_VERSION_PATTERN,
  });
  return {
    status: assessment.authorized ? 'READY' : 'BLOCKED',
    ...assessment,
    expectedSetPath,
    heartbeatBuild: heartbeat?.build,
    heartbeatObservedAtUnixMs: heartbeat?.observedAtUnixMs,
    // Artifacts must record the Live they actually ran on. Two suites were
    // stamping a hardcoded '12.4.3' into their proofs while running 12.4.5.
    liveVersion: heartbeat?.liveVersion,
  };
}

async function sha256(file) {
  return createHash('sha256').update(await readFile(file)).digest('hex');
}

async function assertMatchingFile(reasons, label, installed, source) {
  try {
    if (await sha256(installed) !== await sha256(source)) reasons.push(`${label} staging hash does not match`);
  } catch (error) {
    if (error?.code === 'ENOENT') reasons.push(`${label} staging file is missing`);
    else throw error;
  }
}

export async function getM7Preflight(expectedSetPath = TEST_SET) {
  const observer = await getLivePreflight(expectedSetPath);
  const reasons = [...observer.reasons];
  let staging;
  try {
    staging = arrangerStagingPaths(await resolveUserLibrary());
    await assertMatchingFile(
      reasons,
      'device',
      staging.device,
      path.join(REPO_ROOT, 'device', 'Arranger.amxd'),
    );
    await assertMatchingFile(
      reasons,
      'runtime',
      staging.runtime,
      path.join(REPO_ROOT, 'device', 'build', 'arranger.bundle.mjs'),
    );
    await assertMatchingFile(
      reasons,
      'bridge',
      staging.bridge,
      path.join(REPO_ROOT, 'device', 'src', 'lom-bridge', 'spike-v8.js'),
    );
    const observerSource = path.join(REPO_ROOT, 'harness', 'observer', 'ArrangerObserver');
    const metadata = await lstat(staging.observer);
    if (!metadata.isSymbolicLink() || path.resolve(await readlink(staging.observer)) !== observerSource) {
      reasons.push('observer install is not the exact repository symlink');
    }
    const productionBundle = await readFile(
      path.join(REPO_ROOT, 'device', 'build', 'arranger.bundle.mjs'),
      'utf8',
    );
    const testBundle = await readFile(
      path.join(REPO_ROOT, 'device', 'build', 'arranger.test.bundle.mjs'),
      'utf8',
    );
    if (productionBundle.includes("'/cmd'") || productionBundle.includes('"/cmd"')) {
      reasons.push('production bundle contains the harness command route');
    }
    if (!testBundle.includes('/cmd')) reasons.push('harness bundle is missing the command route');
  } catch (error) {
    if (error?.code === 'ENOENT') reasons.push('M7 build or staging artifact is missing');
    else if (error?.message?.startsWith('BLOCKED:')) reasons.push(error.message.slice(9));
    else throw error;
  }

  let runtime;
  try {
    runtime = await inspectRuntime({ timeoutMs: 2_000 });
  } catch (error) {
    reasons.push(error.message.replace(/^BLOCKED: /u, ''));
  }
  return {
    status: reasons.length === 0 ? 'READY' : 'BLOCKED',
    authorized: reasons.length === 0,
    reasons,
    observerBuild: observer.heartbeatBuild,
    liveVersionAuthorized: observer.authorized,
    expectedSetPath,
    userLibrary: staging?.userLibrary,
    deviceBuild: runtime && {
      server: runtime.serverBuild,
      shell: runtime.shellBuild,
      bridge: runtime.bridgeBuild,
    },
    tokenFileMode: runtime?.handoffMode,
  };
}

if (process.argv[1] === new URL(import.meta.url).pathname) {
  const result = await getM7Preflight(process.argv[2] || TEST_SET);
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  process.exitCode = result.authorized ? 0 : 2;
}

// S3R (2026-09-11), and G3 (2026-09-16) twice more.
//
// The heartbeat goes stale whenever something shuts the runtime down and
// resets the Set, and whatever reads it next is refused. S3R found it after a
// LAUNCH; boot 27 found it after a shared session's between-member reset; boot
// 29 found it a third time INSIDE control-workflow.test.mjs, between that
// suite's own two tests, where it fails the same way run alone. So the wait
// lives here, beside the preflight it is about, rather than inside the manual
// sweep that happened to need it first.
//
// S3R (2026-09-11): the first shared-Live suite after launch was refused at
// staging on a stale heartbeat twice, while later suites staged the same way
// and passed. Wait until the heartbeat has stayed fresh for a settle window,
// and report the oldest age seen, so a pause after launch is on the record.
export async function waitForSettledHeartbeat({
  preflight = () => getLivePreflight(TEST_SET),
  now = Date.now,
  sleep = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds)),
  settleMs = 5_000,
  intervalMs = 250,
  timeoutMs = 60_000,
} = {}) {
  const startedAt = now();
  let freshSince = null;
  let maxAgeMs = 0;
  while (now() - startedAt <= timeoutMs) {
    const gate = await preflight();
    const at = now();
    if (Number.isFinite(gate.heartbeatObservedAtUnixMs)) {
      maxAgeMs = Math.max(maxAgeMs, at - gate.heartbeatObservedAtUnixMs);
    }
    if (gate.authorized) {
      freshSince ??= at;
      if (at - freshSince >= settleMs) return { settledAtMs: at - startedAt, maxAgeMs };
    } else {
      freshSince = null;
    }
    await sleep(intervalMs);
  }
  throw new Error(`BLOCKED: the observer heartbeat did not settle within ${timeoutMs} ms (oldest ${maxAgeMs} ms)`);
}
