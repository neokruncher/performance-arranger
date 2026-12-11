// G3 (2026-09-16): one Live session runs every gate that drives the same Set.
//
// Maintainer, 2026-09-15, hearing the acceptance run open the harness Set and play it
// from the top minutes after the manual sweep had done exactly that: "but the
// sound I hear now I just heard - why?". Each Live gate launched Live, opened
// the canonical Set, worked, and quit - about 90 s of launch and guarded quit
// every time, and the same music again at the start of each.
//
// This runner launches once, runs a named list of members in order against that
// session, stamps the ones that are gates, and quits once through the guarded
// path. Every gate keeps its own entry point: `node
// harness/live/semantics-gate.mjs` still launches, runs and quits on its own,
// which is what you want when you are iterating on one thing.
//
// Three rules it exists to keep:
//
//   1. A member that fails does not take the session down. Later members still
//      run and still report. A second launch to find the next failure is
//      precisely the cost this plan removes - on 2026-09-15 the day's first
//      failure cost a relaunch to reach the next one.
//   2. Every member starts from the state a solo launch would have given it.
//      A solo gate gets its reset from `quitVerifiedLive`; here
//      `cleanupLoadedArranger` does it between members - shut the runtime down,
//      settle the bridge, reset the disposable ARR- tracks.
//   3. Staging stays with the suite, not with the session. DEVELOPMENT_TEST
//      staging swaps the TEST device into the User Library and restores
//      production in a `finally`; hoisting that up here would widen the window
//      in which a crash leaves the test build installed in the maintainer's real library,
//      which is the 2026-09-02 fault by name.
//
// WHAT IS NOT HERE, and why. The ten-song `test:live` gate is not a session
// member and cannot be one: it asserts `liveIsRunning() === false` and then
// MEASURES the cold Set load of a fresh persistence copy
// (`durationsMs.setLoad`, and G4's `timingsMs.setOpen` after it). That
// measurement is one of its checks. Folding it into a warm shared session would
// not make it cheaper, it would delete a check - and this series is cheaper,
// never weaker. It keeps its own launch, and says so in `SESSION_LISTS`.
//
// usage: node harness/live/live-session.mjs --list release
//        node harness/live/live-session.mjs --lists
//   Requires stopped Live and an unlocked screen.
import { spawn } from 'node:child_process';
import { access } from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { REPO_ROOT, TEST_SET } from './config.mjs';
import { launchCanonicalTestSet } from './launch-test-set.mjs';
import { cleanupLoadedArranger } from './live.mjs';
import {
  LIVE_GATE_OUTCOME_ENV,
  clearLiveGateOutcome,
  consumeLiveGateOutcome,
} from './live-gate-outcome.mjs';
import { RUNNING_LIVE_SUITES } from './manual-suites.mjs';
import { waitForSettledHeartbeat } from './preflight.mjs';
import { assertScreenUnlocked, liveIsRunning } from './process.mjs';
import { quitVerifiedLive } from './quit-live.mjs';
import { RUNTIME_HANDOFF } from './shell-runtime.mjs';
import { whileGateInFlight } from './gate-in-flight.mjs';
import {
  PRODUCTION_AMXD,
  formatDuration,
  productionDeviceSha256,
  stampGate,
} from '../../tools/gate-stamps.mjs';

export const TEST_AMXD = path.join(REPO_ROOT, 'device', 'build', 'Arranger-test.amxd');

/**
 * What a member is: a suite this session can drive, and the gate it stamps.
 *
 * `stamps` names the gate a green member records, and `stampDevice` which
 * container that stamp is about - the semantics gate stamps the TEST container
 * it loaded (T4), the acceptance gate stamps the PRODUCTION container its
 * measurements will name. A member with no `stamps` is a suite that proves
 * something and records nothing, which is what the manual sweep is.
 */
export const SESSION_MEMBERS = Object.freeze({
  'test:live:semantics': Object.freeze({
    suite: 'harness/live/adapter.test.mjs',
    stamps: 'test:live:semantics',
    stampDevice: 'test',
    whenItFails: 'BLOCKED: real-Live adapter conformance failed — the adapter contract does '
      + 'not hold on this Live. Fix the contract (or the code that relies on it) before '
      + 'spending a ten-song gate run.',
  }),
  'test:live:acceptance': Object.freeze({
    suite: 'harness/live/acceptance.test.mjs',
    stamps: 'test:live:acceptance',
    stampDevice: 'production',
    whenItFails: 'BLOCKED: the acceptance walk did not measure a passing signal path. Read the '
      + 'measurements it printed before re-running: a silent lane here is the same defect that '
      + 'reached the rig on 2026-09-07, found four minutes earlier.',
  }),
  // H4's sweep, shared half. These six were written against an already-open
  // canonical Set and stage, load and clean up the device themselves.
  ...Object.fromEntries(RUNNING_LIVE_SUITES.map((suite) => [
    `manual:${suite}`,
    Object.freeze({ suite: `harness/live/${suite}` }),
  ])),
});

/**
 * The lists, cheapest first.
 *
 * A broken adapter contract must not cost the acceptance walk (2026-09-01 spent
 * two release cycles learning that), and the sweep must not cost the contract.
 * `test:live` is deliberately absent from every list: see the header.
 */
export const SESSION_LISTS = Object.freeze({
  gates: Object.freeze(['test:live:semantics', 'test:live:acceptance']),
  release: Object.freeze([
    'test:live:semantics',
    ...RUNNING_LIVE_SUITES.map((suite) => `manual:${suite}`),
    'test:live:acceptance',
  ]),
});

export const SESSION_LIST_NAMES = Object.freeze(Object.keys(SESSION_LISTS));

function spawnSuite(file) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--test', file], {
      cwd: REPO_ROOT,
      stdio: 'inherit',
      env: { ...process.env, [LIVE_GATE_OUTCOME_ENV]: '1' },
    });
    child.on('exit', (code) => resolve(code ?? 1));
    child.on('error', reject);
  });
}

/** Run one member and return its exit code plus whatever outcome it recorded. */
export async function runMemberSuite(name, member) {
  await clearLiveGateOutcome();
  // H5: say so while running, so a doctor read mid-session is not mistaken for
  // a staging fault.
  const exitCode = await whileGateInFlight(name, () => spawnSuite(member.suite));
  return { exitCode, outcome: await consumeLiveGateOutcome() };
}

/**
 * Put the Set back the way the next member expects to find it.
 *
 * A solo gate gets this from `quitVerifiedLive`. Between members there is no
 * quit, so it happens here: the runtime is shut down, the bridge settles, and
 * the disposable ARR- tracks are removed. No handoff file means nothing loaded
 * the device, which is not an error.
 *
 * Then WAIT for the observer heartbeat to settle, and this is not optional.
 * Boot 27 (2026-09-16) ran this list with no settle between members and two of
 * the eight failed with "BLOCKED: observer heartbeat is stale" at staging —
 * control-workflow and routing-monitoring, both of which pass alone and passed
 * in the 2026-09-15 sweep. Shutting the runtime down and resetting the Set is
 * exactly what makes the observer miss a beat, and the next member staged into
 * that gap. S3R learned the same thing about the first suite after launch; the
 * cleanup is the second place it happens.
 */
export async function cleanupBetweenMembers(expectedSetPath = TEST_SET, {
  settle = waitForSettledHeartbeat,
  handoffFile = RUNTIME_HANDOFF,
  release = cleanupLoadedArranger,
} = {}) {
  let cleaned = false;
  try {
    await access(handoffFile);
    cleaned = true;
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
  }
  if (cleaned) await release(expectedSetPath);
  const settled = await settle();
  return { cleaned, settledAtMs: settled.settledAtMs, maxHeartbeatAgeMs: settled.maxAgeMs };
}

async function launchSharedLive() {
  await assertScreenUnlocked('a shared live gate session');
  // 2026-09-16: a running Live is quit by the launcher (approved testing
  // quit), not refused here.
  const launched = await launchCanonicalTestSet();
  // S3R: the first shared-Live suite after launch was refused twice at staging
  // on a stale heartbeat. Wait for the heartbeat to settle before the first
  // member, and put the oldest age seen on the record.
  const settled = await waitForSettledHeartbeat();
  process.stdout.write(
    `shared Live settled after ${settled.settledAtMs} ms (oldest heartbeat ${settled.maxAgeMs} ms)\n`,
  );
  return {
    heartbeatBuild: launched.heartbeatBuild,
    async quit() {
      await cleanupBetweenMembers();
      await quitVerifiedLive({
        expectedLoadedBuild: launched.heartbeatBuild,
        expectedSetPath: TEST_SET,
      });
    },
  };
}

async function stampDeviceSha256(which) {
  return productionDeviceSha256(which === 'test' ? TEST_AMXD : PRODUCTION_AMXD);
}

/**
 * Run a named list against one Live session.
 *
 * Returns one row per member, in order, whatever happened - including when the
 * launch itself failed, because "nothing ran" told once is less useful than
 * "none of these ran, and here is why".
 */
export async function runLiveSession(listName, {
  lists = SESSION_LISTS,
  members = SESSION_MEMBERS,
  launch = launchSharedLive,
  run = runMemberSuite,
  cleanup = cleanupBetweenMembers,
  stamp = stampGate,
  deviceSha256 = stampDeviceSha256,
  now = Date.now,
} = {}) {
  const names = lists[listName];
  if (!names) {
    throw new Error(
      `BLOCKED: unknown live session list ${JSON.stringify(listName)}; `
      + `have ${Object.keys(lists).join(', ')}`,
    );
  }
  const unknown = names.filter((name) => !members[name]);
  if (unknown.length) {
    throw new Error(`BLOCKED: list ${listName} names members that do not exist: ${unknown.join(', ')}`);
  }

  const sessionStartedAt = now();
  let session;
  try {
    session = await launch();
  } catch (error) {
    return {
      list: listName,
      launched: false,
      results: names.map((member) => ({
        member,
        exitCode: 2,
        stamped: null,
        reason: `launch failed: ${error?.message ?? error}`,
      })),
    };
  }

  const results = [];
  let quitError;
  try {
    for (const name of names) {
      const member = members[name];
      let exitCode;
      let outcome;
      let reason;
      // G4: what this member cost, so the session prints a bill and the stamp
      // carries the number into `npm run gates:stamps`.
      const startedAt = now();
      try {
        ({ exitCode, outcome } = await run(name, member));
      } catch (error) {
        // Rule 1: a member that throws is a failed member, not a failed
        // session. The rest of the list still runs.
        exitCode = 2;
        reason = `member threw: ${error?.message ?? error}`;
      }
      if (exitCode !== 0 && !reason) {
        reason = outcome?.code === 'live_gate.inconclusive'
          ? outcome.message
          : member.whenItFails ?? `suite exited ${exitCode}`;
      }
      const durationMs = now() - startedAt;
      let stamped = null;
      if (exitCode === 0 && member.stamps) {
        try {
          await stamp(member.stamps, {
            deviceSha256: await deviceSha256(member.stampDevice),
            durationMs,
          });
          stamped = member.stamps;
        } catch (error) {
          // A stamp that cannot be written is worth saying out loud; it must
          // never turn a green member red.
          reason = `green, but the stamp failed: ${error?.message ?? error}`;
        }
      }
      results.push({ member: name, exitCode, durationMs, stamped, ...(reason ? { reason } : {}) });
      try {
        const settled = await cleanup();
        if (Number.isFinite(settled?.settledAtMs)) {
          process.stdout.write(
            `  reset after ${name}: heartbeat settled in ${settled.settledAtMs} ms `
            + `(oldest ${settled.maxHeartbeatAgeMs} ms)\n`,
          );
        }
      } catch (error) {
        results.push({
          member: `<cleanup after ${name}>`,
          exitCode: 2,
          stamped: null,
          reason: error?.message ?? String(error),
        });
      }
    }
  } finally {
    try {
      await session.quit();
    } catch (error) {
      quitError = error;
    }
  }
  if (quitError) {
    results.push({
      member: '<guarded quit>',
      exitCode: 2,
      stamped: null,
      reason: quitError.message,
    });
  }
  // G4: the session's own bill. One launch is the saving this runner exists for,
  // and the only way anyone can see it is if the runner says what it spent.
  const sessionMs = now() - sessionStartedAt;
  const memberMs = results.reduce((total, { durationMs }) => (
    Number.isFinite(durationMs) ? total + durationMs : total
  ), 0);
  return {
    list: listName,
    launched: true,
    results,
    sessionMs,
    memberMs,
    // What the members did NOT spend on suites: one launch, one guarded quit,
    // and the settles between members.
    overheadMs: sessionMs - memberMs,
  };
}

function argumentAfter(flag) {
  const index = process.argv.indexOf(flag);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

if (process.argv[1] === new URL(import.meta.url).pathname) {
  if (process.argv.includes('--lists')) {
    for (const name of SESSION_LIST_NAMES) {
      process.stdout.write(`${name}\n`);
      for (const member of SESSION_LISTS[name]) {
        const { suite, stamps } = SESSION_MEMBERS[member];
        process.stdout.write(`  ${member.padEnd(42)} ${suite}${stamps ? `  → stamps ${stamps}` : ''}\n`);
      }
    }
  } else {
    const list = argumentAfter('--list');
    if (!list) {
      process.stderr.write('usage: node harness/live/live-session.mjs --list <name> | --lists\n');
      process.exitCode = 2;
    } else {
      try {
        const report = await runLiveSession(list);
        for (const { member, exitCode, durationMs, stamped, reason } of report.results) {
          process.stdout.write(
            `${exitCode === 0 ? 'pass' : `FAIL(${exitCode})`}  ${member.padEnd(42)}`
            + `  ${formatDuration(durationMs).padStart(9)}`
            + `${stamped ? `  stamped ${stamped}` : ''}${reason ? `  ${reason}` : ''}\n`,
          );
        }
        const failed = report.results.filter(({ exitCode }) => exitCode !== 0);
        process.stdout.write(
          `${report.results.length - failed.length}/${report.results.length} members passed `
          + `in one Live session (${list})\n`,
        );
        // G4: the bill. Run apart, each of these members would have paid its own
        // launch and guarded quit - about 90 s each on the 2026-09-15 numbers.
        process.stdout.write(
          `cost: ${formatDuration(report.sessionMs)} total — `
          + `${formatDuration(report.memberMs)} in the suites, `
          + `${formatDuration(report.overheadMs)} in one launch, one guarded quit and the resets between members\n`,
        );
        if (failed.length) process.exitCode = 1;
      } catch (error) {
        process.stderr.write(`${error.message}\n`);
        process.exitCode = 2;
      }
    }
  }
}
