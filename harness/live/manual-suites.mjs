// H4: run every suite that is listed as manual, so rot surfaces on a known day.
//
// The three suites retired in H4 were each labelled "superseded by the ten-song
// gate" and none had been run in weeks. `song-logic` had stopped working
// altogether: driven cold on 2026-09-07 it could not even provision, because
// MIDI Sources without instruments can no longer take an output route to an
// audio track. Nothing noticed, because being listed as manual coverage looks
// like coverage.
//
// The suites left are genuinely worth keeping - capability probes and focused
// proofs that the ten-song gate does not replace - so the answer is not to
// retire more of them, it is to run them on a schedule someone owns. The
// release milestone runs this once.
//
// PFR (2026-09-09): the first real sweep found seven of twelve failing in
// under a second, six of them with "Live is not running". Those six were
// written in the U era against an already-open harness Set and stage, load
// and clean up the device themselves but never launch Live; the other five
// (the probes, persist, development-loader, meter-grid, transport-clock)
// require STOPPED Live and manage their own session. Two classes, one sweep:
// the stopped-Live suites run first, then Live is launched once on the
// canonical Set, the running-Live suites run in series, and the guarded quit
// closes it.
//
// usage: node harness/live/manual-suites.mjs [--list]
//   Requires stopped Live and an unlocked screen. Writes one summary.
import { spawn } from 'node:child_process';
import { access } from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { REPO_ROOT, TEST_SET } from './config.mjs';
import { MANUAL_SUITES } from '../../tools/manual-suites.mjs';
import { launchCanonicalTestSet } from './launch-test-set.mjs';
// G3 (2026-09-16): waitForSettledHeartbeat moved to preflight.mjs, where the
// suites that need it can reach it without importing the manual sweep. It is
// re-exported here because that is the name this module published.
export { waitForSettledHeartbeat } from './preflight.mjs';
import { waitForSettledHeartbeat } from './preflight.mjs';
import { cleanupLoadedArranger } from './live.mjs';
import { liveIsRunning } from './process.mjs';
import { quitLiveForTesting, quitVerifiedLive } from './quit-live.mjs';
import { withCaffeinate } from './caffeinate-guard.mjs';
import { RUNTIME_HANDOFF } from './shell-runtime.mjs';

export const MANUAL_SUITE_FILES = Object.freeze(Object.keys(MANUAL_SUITES).sort());

/** The suites that expect Live already open on the canonical Set (see the header). */
export const RUNNING_LIVE_SUITES = Object.freeze([
  'asset-discovery-capability.test.mjs',
  'asset-discovery.test.mjs',
  'control-workflow.test.mjs',
  'controllers.test.mjs',
  'routing-monitoring.test.mjs',
  'shell.test.mjs',
]);

export function suiteClasses(files = MANUAL_SUITE_FILES) {
  const running = new Set(RUNNING_LIVE_SUITES);
  return {
    stoppedLive: files.filter((suite) => !running.has(suite)),
    runningLive: files.filter((suite) => running.has(suite)),
  };
}

/**
 * How a listed suite is invoked. A `.test.mjs` file runs under node:test; a
 * plain `.mjs` (PF1's latency probe) is a script whose exit status is the
 * result, so it runs under plain node.
 */
export function suiteArguments(suite) {
  const file = path.join('harness', 'live', suite);
  return suite.endsWith('.test.mjs') ? ['--test', file] : [file];
}

function runSuite(suite) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, suiteArguments(suite), {
      cwd: REPO_ROOT,
      stdio: 'inherit',
      env: process.env,
    });
    child.on('exit', (code) => resolve(code ?? 1));
    child.on('error', reject);
  });
}

async function launchForSuites() {
  const launched = await launchCanonicalTestSet();
  const settled = await waitForSettledHeartbeat();
  process.stdout.write(`shared Live settled after ${settled.settledAtMs} ms (oldest heartbeat ${settled.maxAgeMs} ms)\n`);
  return {
    async quit() {
      try {
        await access(RUNTIME_HANDOFF);
        await cleanupLoadedArranger(TEST_SET);
      } catch (error) {
        if (error?.code !== 'ENOENT') throw error;
      }
      await quitVerifiedLive({
        expectedLoadedBuild: launched.heartbeatBuild,
        expectedSetPath: TEST_SET,
      });
    },
  };
}

// 2026-09-16 (the Series E post-mortem): one suite's cleanup failing used to
// poison every suite after it. `persist.test.mjs` left Live up on a save
// prompt, and ten suites then failed with "requires stopped Live" or "the
// harness will not replace its open Set" - 11 of 15 red for one bug. A sweep
// exists to say WHICH suites have rotted, and a cascade says nothing. So
// between own-Live suites the sweep checks whether the last one left Live
// running and, when it did, quits it (the approved testing quit) and records
// that on the suite's row - the suite still fails, and the next one still
// runs. `recover` and `isLiveRunning` are injected by the CLI; the unit tests
// pass neither and can never reach a real Live.
export async function runManualSuites({
  run = runSuite,
  launch = launchForSuites,
  isLiveRunning = null,
  recover = null,
} = {}) {
  const results = [];
  const { stoppedLive, runningLive } = suiteClasses();
  for (const suite of stoppedLive) {
    const exitCode = await run(suite);
    const row = { suite, exitCode, liveSession: 'own' };
    results.push(row);
    // Keep going: the point is to find out which ones have rotted, and stopping
    // at the first one would hide the rest for another few weeks.
    if (recover && isLiveRunning && await isLiveRunning()) {
      try {
        await recover(suite);
        row.recovered = true;
        row.reason = `${row.reason ? `${row.reason}; ` : ''}left Live running, quit it for the next suite`;
      } catch (error) {
        row.reason = `${row.reason ? `${row.reason}; ` : ''}left Live running and it could not be quit: ${error?.message ?? error}`;
      }
    }
  }
  if (!runningLive.length) return results;
  let session;
  try {
    session = await launch();
  } catch (error) {
    for (const suite of runningLive) {
      results.push({ suite, exitCode: 2, liveSession: 'shared', reason: `launch failed: ${error?.message ?? error}` });
    }
    return results;
  }
  let quitError;
  try {
    for (const suite of runningLive) {
      const exitCode = await run(suite);
      results.push({ suite, exitCode, liveSession: 'shared' });
    }
  } finally {
    // A suite that failed before its own cleanup leaves the device loaded;
    // the guarded quit refuses that, so clean up first, and never let the
    // quit's failure hide the per-suite results.
    try {
      await session.quit();
    } catch (error) {
      quitError = error;
    }
  }
  if (quitError) results.push({ suite: '<guarded quit>', exitCode: 2, liveSession: 'shared', reason: quitError.message });
  return results;
}

if (process.argv[1] === new URL(import.meta.url).pathname) {
  if (process.argv.includes('--list')) {
    for (const suite of MANUAL_SUITE_FILES) {
      process.stdout.write(`${suite}  —  ${MANUAL_SUITES[suite]}\n`);
    }
  } else {
    // Maintainer, 2026-09-16: the sweep starts the caffeinate guard itself, and a
    // Live already running is quit rather than refused.
    await withCaffeinate('the manual suite sweep', async () => {
      if (await liveIsRunning()) {
        await quitLiveForTesting({ reason: 'the manual suite sweep requires stopped Live' });
      }
      const results = await runManualSuites({
        isLiveRunning: liveIsRunning,
        recover: (suite) => quitLiveForTesting({ reason: `${suite} left Live running` }),
      });
      const failed = results.filter(({ exitCode }) => exitCode !== 0);
      for (const { suite, exitCode, liveSession, reason } of results) {
        process.stdout.write(`${exitCode === 0 ? 'pass' : `FAIL(${exitCode})`}  ${suite}  [${liveSession} Live]${reason ? `  ${reason}` : ''}\n`);
      }
      if (failed.length) {
        process.stderr.write(
          `BLOCKED: ${failed.length} of ${results.length} manual suites failed; `
            + 'either fix them or retire them, but do not leave them listed as coverage\n',
        );
        process.exitCode = 1;
      }
    });
  }
}
