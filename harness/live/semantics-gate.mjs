// The cheap rung: prove the adapter CONTRACT against real Live before
// spending eight minutes on the ten-song gate.
//
// core/adapter/conformance.js is the only place adapter semantics are pinned
// against both FakeLive and real Live, and on 2026-09-01 it was found to have
// been unrunnable since the Live 12.4.5 upgrade. Two release-gate cycles were
// then burned discovering, one per cycle, that stopTrackNow does not converge
// on this Live — something this suite reports in seconds.
//
// usage: node harness/live/semantics-gate.mjs
//   Requires stopped Live and an unlocked screen. Boots the canonical harness
//   Set, runs the real-adapter conformance suite, and quits Live natively.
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
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { stampGate } from '../../tools/gate-stamps.mjs';

const TEST_AMXD = path.join(REPO_ROOT, 'device', 'build', 'Arranger-test.amxd');

const SUITE = path.join('harness', 'live', 'adapter.test.mjs');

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
export async function runSemanticsGate() {
  return withCaffeinate('test:live:semantics', runSemanticsGateUncaffeinated);
}

async function runSemanticsGateUncaffeinated() {
  await assertScreenUnlocked('the live semantics gate');
  if (await liveIsRunning()) {
    throw new Error('BLOCKED: the semantics gate requires stopped Live');
  }
  const launched = await launchCanonicalTestSet();
  let exitCode;
  let gateOutcome;
  // G4: what it cost, so `npm run gates:stamps` can add it up.
  const startedAt = Date.now();
  try {
    // H5: say so while running, so a doctor read mid-gate is not mistaken for a
    // staging fault.
    ({ exitCode, outcome: gateOutcome } = await whileGateInFlight('test:live:semantics', runSuite));
  } finally {
    // Quit whatever the suite left behind, even when it failed — an abandoned
    // Live holds the audio device and blocks every later step.
    await quitVerifiedLive({
      expectedLoadedBuild: launched.heartbeatBuild,
      expectedSetPath: TEST_SET,
    });
  }
  if (exitCode !== 0) {
    if (gateOutcome?.code === 'live_gate.inconclusive') {
      throw new Error(gateOutcome.message);
    }
    throw new Error(
      'BLOCKED: real-Live adapter conformance failed — the adapter contract does '
      + 'not hold on this Live. Fix the contract (or the code that relies on it) '
      + 'before spending a ten-song gate run.',
    );
  }
  // H1: record what this green was about, so a later run can tell whether it
  // still applies instead of proving it again.
  // T4: with the test container it loaded, so the stamp names what it proved.
  const durationMs = Date.now() - startedAt;
  await stampGate('test:live:semantics', {
    deviceSha256: createHash('sha256').update(await readFile(TEST_AMXD)).digest('hex'),
    durationMs,
  });
  return { ok: true, observerBuild: launched.heartbeatBuild, durationMs };
}

if (process.argv[1] === new URL(import.meta.url).pathname) {
  try {
    process.stdout.write(`${JSON.stringify(await runSemanticsGate(), null, 2)}\n`);
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 2;
  }
}
