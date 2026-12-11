// V8: the rung that measures what the ear used to be asked.
//
// `test:live:semantics` proves the adapter contract in seconds; `test:live`
// runs the ten-song hardening show in minutes. Neither answered "was it
// audible", so G4 asked the maintainer - and on 2026-09-07 that question cost an hour at
// the rig to answer "no, the sample was offline".
//
// This gate plays known signal through the real path, measures it, and writes
// harness/gates/g4-measurements.json, and judges the eight machine-decidable
// acceptance checks itself (tools/acceptance-checks.mjs).
//
// usage: node harness/live/acceptance-gate.mjs
//   Requires stopped Live and an unlocked screen. Boots the canonical harness
//   Set, runs the acceptance walk, and quits Live natively.
import { spawn } from 'node:child_process';
import path from 'node:path';
import process from 'node:process';
import { REPO_ROOT, TEST_SET } from './config.mjs';
import { launchCanonicalTestSet } from './launch-test-set.mjs';
import {
  LIVE_GATE_OUTCOME_ENV,
  clearLiveGateOutcome,
  consumeLiveGateOutcome,
} from './live-gate-outcome.mjs';
import { assertScreenUnlocked, liveIsRunning } from './process.mjs';
import { quitVerifiedLive } from './quit-live.mjs';
import { whileGateInFlight } from './gate-in-flight.mjs';
import { withCaffeinate } from './caffeinate-guard.mjs';
import { stampGate } from '../../tools/gate-stamps.mjs';
import { productionDeviceSha256 } from '../../tools/gate-stamps.mjs';

const SUITE = path.join('harness', 'live', 'acceptance.test.mjs');

async function runSuite() {
  await clearLiveGateOutcome();
  const exitCode = await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--test', SUITE], {
      cwd: REPO_ROOT,
      stdio: 'inherit',
      env: { ...process.env, [LIVE_GATE_OUTCOME_ENV]: '1' },
    });
    child.on('exit', (code) => resolve(code ?? 1));
    child.on('error', reject);
  });
  return { exitCode, outcome: await consumeLiveGateOutcome() };
}

// Maintainer, 2026-09-16: every test run starts the caffeinate guard itself. Wrapped
// here rather than at the CLI so `release:refresh` and `live-session.mjs`, which
// call this function, get it too (nested guards are not owned twice).
export async function runAcceptanceGate() {
  return withCaffeinate('test:live:acceptance', runAcceptanceGateUncaffeinated);
}

async function runAcceptanceGateUncaffeinated() {
  await assertScreenUnlocked('the live acceptance gate');
  if (await liveIsRunning()) {
    throw new Error('BLOCKED: the acceptance gate requires stopped Live');
  }
  const launched = await launchCanonicalTestSet();
  let exitCode;
  let gateOutcome;
  // G4: what it cost, so `npm run gates:stamps` can add it up.
  const startedAt = Date.now();
  try {
    // H5: say so while running, so a doctor read mid-gate is not mistaken for a
    // staging fault.
    ({ exitCode, outcome: gateOutcome } = await whileGateInFlight('test:live:acceptance', runSuite));
  } finally {
    // Quit whatever the suite left behind, even when it failed - an abandoned
    // Live holds the audio device and blocks every later step.
    await quitVerifiedLive({
      expectedLoadedBuild: launched.heartbeatBuild,
      expectedSetPath: TEST_SET,
    });
  }
  if (exitCode !== 0) {
    if (gateOutcome?.code === 'live_gate.inconclusive') throw new Error(gateOutcome.message);
    throw new Error(
      'BLOCKED: the acceptance walk did not measure a passing signal path. Read the '
      + 'measurements it printed before re-running: a silent lane here is the same '
      + 'defect that reached the rig on 2026-09-07, found four minutes earlier.',
    );
  }
  const durationMs = Date.now() - startedAt;
  await stampGate('test:live:acceptance', {
    deviceSha256: await productionDeviceSha256(),
    durationMs,
  });
  return { ok: true, observerBuild: launched.heartbeatBuild, durationMs };
}

if (process.argv[1] === new URL(import.meta.url).pathname) {
  try {
    process.stdout.write(`${JSON.stringify(await runAcceptanceGate(), null, 2)}\n`);
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 2;
  }
}
