// Stable test:live entry point. It rejects a known-noisy host before node:test
// starts, then preserves the hardening suite's explicit inconclusive outcome
// as a distinct nonzero child status for release:refresh.
import { spawn } from 'node:child_process';
import path from 'node:path';
import process from 'node:process';
import { REPO_ROOT } from './config.mjs';
import {
  INCONCLUSIVE_LIVE_GATE_EXIT_CODE,
  INCONCLUSIVE_REPEAT_LIMIT,
  LIVE_GATE_OUTCOME_ENV,
  clearInconclusiveHistory,
  clearLiveGateOutcome,
  consumeLiveGateOutcome,
  recordInconclusiveRepeat,
} from './live-gate-outcome.mjs';
import { admitMachineConditions } from './machine-quiet.mjs';
import { observedSetPath } from './preflight.mjs';
import { liveIsRunning } from './process.mjs';
import { quitVerifiedLive } from './quit-live.mjs';
import { assertAllowedTestSet, TEST_SET } from './config.mjs';
import { whileGateInFlight } from './gate-in-flight.mjs';
import { withCaffeinate } from './caffeinate-guard.mjs';
import { stampGate } from '../../tools/gate-stamps.mjs';
import { formatDuration, productionDeviceSha256 } from '../../tools/gate-stamps.mjs';

// The observer build this gate's Sets are authorized against. Same constant the
// release refresh uses; a mismatch is refused by quitVerifiedLive itself.
const OBSERVER_BUILD = 'kr-observer-5';

/**
 * H3: the gate puts the machine back itself.
 *
 * The cleanup used to live only in `release:refresh`, so `npm run test:live` on
 * its own finished with Live still running and the next command died on
 * "requires stopped Live". The Set to quit is the one Live is HOLDING - this
 * gate ends on the persistence copy, not the Set it started from - and the
 * observation is passed through assertAllowedTestSet, so a Live holding
 * anything that is not an approved harness fixture is left strictly alone.
 *
 * A cleanup failure is reported and swallowed: it must never replace the gate's
 * own result.
 */
async function quitGateLive() {
  try {
    if (!(await liveIsRunning())) return;
    const openSetPath = assertAllowedTestSet(await observedSetPath() ?? TEST_SET);
    await quitVerifiedLive({
      expectedLoadedBuild: OBSERVER_BUILD,
      expectedSetPath: openSetPath,
    });
  } catch (error) {
    process.stderr.write(`cleanup: guarded Live quit failed: ${error.message}\n`);
  }
}

const SUITE = path.join('harness', 'live', 'hardening.test.mjs');

function runSuite() {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--test', SUITE], {
      cwd: REPO_ROOT,
      stdio: 'inherit',
      env: { ...process.env, [LIVE_GATE_OUTCOME_ENV]: '1' },
    });
    child.on('exit', (code) => resolve(code ?? 1));
    child.on('error', reject);
  });
}

// Maintainer, 2026-09-16: every test run starts the caffeinate guard itself. Wrapped
// here rather than at the CLI so `release:refresh` and `live-session.mjs`, which
// call this function, get it too (nested guards are not owned twice).
export async function runHardeningGate() {
  return withCaffeinate('test:live', runHardeningGateUncaffeinated);
}

async function runHardeningGateUncaffeinated() {
  if (await liveIsRunning()) throw new Error('BLOCKED: test:live requires stopped Live');
  // H2: conditions qualify the result rather than gating the run. A green here
  // is green - stronger, if anything, for having been earned under load.
  const conditions = await admitMachineConditions();
  if (conditions.degraded) {
    process.stderr.write(`machine conditions: ${JSON.stringify(conditions.conditions)}\n`);
  }
  await clearLiveGateOutcome();
  let exitCode;
  // G4: what it cost. This is the expensive one, and the one whose cost was
  // least visible: twenty minutes that nothing added up.
  const startedAt = Date.now();
  try {
    // H5: say so while running, so a doctor read mid-gate is not mistaken for a
    // staging fault.
    exitCode = await whileGateInFlight('test:live', runSuite);
  } finally {
    // In a finally: a failed gate is precisely when someone wants to rerun, and
    // a rerun cannot start while Live is up.
    await quitGateLive();
  }
  const outcome = await consumeLiveGateOutcome();
  if (exitCode === 0) {
    // A green run says this assertion is not persistently flaky right now.
    await clearInconclusiveHistory();
    // T4: a narrow run (ARRANGER_U8_NARROW) proves a subset of the ten songs
    // and stamps only that; a release requires the full `test:live` stamp.
    const stampName = process.env.ARRANGER_U8_NARROW === '1' ? 'test:live:narrow' : 'test:live';
    const durationMs = Date.now() - startedAt;
    await stampGate(stampName, { deviceSha256: await productionDeviceSha256(), durationMs });
    process.stdout.write(`${stampName} green in ${formatDuration(durationMs)}\n`);
    return 0;
  }
  if (outcome?.code === 'live_gate.inconclusive') {
    // H2's guardrail: an inconclusive must be re-run, but the same assertion
    // going inconclusive over and over is a defect in that assertion, not a
    // noisy machine. Past the limit it is reported as the failure it is, so
    // "rerun until green" cannot launder it.
    const repeat = await recordInconclusiveRepeat(outcome.message);
    if (!repeat.exhausted) return INCONCLUSIVE_LIVE_GATE_EXIT_CODE;
    process.stderr.write(
      `BLOCKED: the same assertion has been inconclusive ${repeat.count} times `
        + `(limit ${INCONCLUSIVE_REPEAT_LIMIT}); treat it as a defect in that `
        + `assertion, not as a noisy machine: ${repeat.key}\n`,
    );
    return exitCode;
  }
  return exitCode;
}

if (process.argv[1] === new URL(import.meta.url).pathname) {
  try {
    process.exitCode = await runHardeningGate();
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 2;
  }
}
