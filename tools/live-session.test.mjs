// G3 (2026-09-16): the session runner, proved on the Fake before it boots.
//
// A new Live phase runs end to end offline before its first boot - T3 spent
// boots 7-10 finding one such fault per boot. Everything here is the runner's
// own logic: ordering, stamping, and the rule that a failed member does not
// take the session down.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import {
  SESSION_LISTS,
  SESSION_MEMBERS,
  runLiveSession,
} from '../harness/live/live-session.mjs';

/** A session that records what happened to it and never touches Live. */
function fakeSession({ members, lists, outcomes = {}, quitThrows, launchThrows } = {}) {
  const log = [];
  const stamps = [];
  let clock = 0;
  return {
    log,
    stamps,
    options: {
      ...(members ? { members } : {}),
      ...(lists ? { lists } : {}),
      launch: async () => {
        if (launchThrows) throw new Error(launchThrows);
        log.push('launch');
        return {
          quit: async () => {
            log.push('quit');
            if (quitThrows) throw new Error(quitThrows);
          },
        };
      },
      run: async (name) => {
        log.push(`run:${name}`);
        const outcome = outcomes[name];
        if (outcome instanceof Error) throw outcome;
        return outcome ?? { exitCode: 0 };
      },
      cleanup: async () => { log.push('cleanup'); },
      stamp: async (gate, options) => { stamps.push({ gate, ...options }); },
      deviceSha256: async (which) => `${which}-device-sha`,
      // A clock that ticks 1000 ms per call, so durations are deterministic.
      now: () => { clock += 1000; return clock; },
    },
  };
}

const TWO = Object.freeze({
  alpha: { suite: 'a.test.mjs', stamps: 'test:live:semantics', stampDevice: 'test' },
  beta: { suite: 'b.test.mjs', stamps: 'test:live:acceptance', stampDevice: 'production' },
});
const LISTS = Object.freeze({ pair: ['alpha', 'beta'] });

test('one launch and one guarded quit run the whole list in order', async () => {
  const session = fakeSession({ members: TWO, lists: LISTS });
  const report = await runLiveSession('pair', session.options);
  assert.equal(report.launched, true);
  assert.deepEqual(session.log, [
    'launch', 'run:alpha', 'cleanup', 'run:beta', 'cleanup', 'quit',
  ]);
  assert.deepEqual(report.results.map(({ member, exitCode }) => [member, exitCode]), [
    ['alpha', 0], ['beta', 0],
  ]);
});

test('a green member stamps its gate against the container it was about', async () => {
  const session = fakeSession({ members: TWO, lists: LISTS });
  await runLiveSession('pair', session.options);
  assert.deepEqual(session.stamps, [
    { gate: 'test:live:semantics', deviceSha256: 'test-device-sha', durationMs: 1000 },
    { gate: 'test:live:acceptance', deviceSha256: 'production-device-sha', durationMs: 1000 },
  ], 'G4: the stamp carries what the run cost');
});

// The rule the plan exists for: a second launch to find the next failure is
// the cost this removes. On 2026-09-15 the day's first failing gate cost a
// relaunch to reach the one after it.
test('a failed member does not take the session down, and the rest still run', async () => {
  const session = fakeSession({
    members: TWO,
    lists: LISTS,
    outcomes: { alpha: { exitCode: 1 } },
  });
  const report = await runLiveSession('pair', session.options);
  assert.deepEqual(session.log, [
    'launch', 'run:alpha', 'cleanup', 'run:beta', 'cleanup', 'quit',
  ]);
  assert.deepEqual(report.results.map(({ member, exitCode }) => [member, exitCode]), [
    ['alpha', 1], ['beta', 0],
  ]);
  assert.deepEqual(session.stamps, [
    { gate: 'test:live:acceptance', deviceSha256: 'production-device-sha', durationMs: 1000 },
  ], 'a red member stamps nothing; a green one after it still does');
});

test('a member that throws is a failed member, not a failed session', async () => {
  const session = fakeSession({
    members: TWO,
    lists: LISTS,
    outcomes: { alpha: new Error('the child would not spawn') },
  });
  const report = await runLiveSession('pair', session.options);
  assert.equal(report.results[0].exitCode, 2);
  assert.match(report.results[0].reason, /member threw: the child would not spawn/u);
  assert.equal(report.results[1].exitCode, 0);
  assert.ok(session.log.includes('quit'), 'the guarded quit still runs');
});

test('a failed member says why, in its own words or the inconclusive one it recorded', async () => {
  const members = {
    alpha: { suite: 'a.test.mjs', whenItFails: 'BLOCKED: the contract does not hold' },
    beta: { suite: 'b.test.mjs', whenItFails: 'BLOCKED: nothing was audible' },
  };
  const session = fakeSession({
    members,
    lists: LISTS,
    outcomes: {
      alpha: { exitCode: 1 },
      beta: { exitCode: 1, outcome: { code: 'live_gate.inconclusive', message: 'the poll loop stalled' } },
    },
  });
  const report = await runLiveSession('pair', session.options);
  assert.equal(report.results[0].reason, 'BLOCKED: the contract does not hold');
  assert.equal(report.results[1].reason, 'the poll loop stalled');
});

// Nothing ran, said once per member. "Launch failed" alone leaves the reader
// guessing which of eight things they still owe.
test('a launch that fails reports every member as not run, with the reason', async () => {
  const session = fakeSession({ members: TWO, lists: LISTS, launchThrows: 'Live did not reach a heartbeat' });
  const report = await runLiveSession('pair', session.options);
  assert.equal(report.launched, false);
  assert.equal(report.results.length, 2);
  for (const row of report.results) {
    assert.equal(row.exitCode, 2);
    assert.match(row.reason, /launch failed: Live did not reach a heartbeat/u);
  }
  assert.deepEqual(session.stamps, []);
});

test('a guarded quit that fails is reported and never hides the members\' own results', async () => {
  const session = fakeSession({ members: TWO, lists: LISTS, quitThrows: 'the observer build did not match' });
  const report = await runLiveSession('pair', session.options);
  assert.deepEqual(report.results.slice(0, 2).map(({ exitCode }) => exitCode), [0, 0]);
  assert.equal(report.results.at(-1).member, '<guarded quit>');
  assert.match(report.results.at(-1).reason, /the observer build did not match/u);
});

test('a green member whose stamp cannot be written stays green and says so', async () => {
  const session = fakeSession({ members: TWO, lists: LISTS });
  const report = await runLiveSession('pair', {
    ...session.options,
    stamp: async () => { throw new Error('harness/out is read-only'); },
  });
  assert.equal(report.results[0].exitCode, 0);
  assert.equal(report.results[0].stamped, null);
  assert.match(report.results[0].reason, /green, but the stamp failed: harness\/out is read-only/u);
});

test('an unknown list, or a list naming a member that does not exist, is refused before Live', async () => {
  const session = fakeSession({ members: TWO, lists: LISTS });
  await assert.rejects(runLiveSession('imaginary', session.options), /unknown live session list/u);
  await assert.rejects(
    runLiveSession('bad', { ...session.options, lists: { bad: ['alpha', 'ghost'] } }),
    /names members that do not exist: ghost/u,
  );
  assert.deepEqual(session.log, [], 'neither refusal launched Live');
});

// ---------------------------------------------------------------------------
// The real lists, as shipped.

test('every listed member exists and every stamping member names the container it stamps', () => {
  for (const [list, names] of Object.entries(SESSION_LISTS)) {
    assert.ok(names.length > 0, list);
    for (const name of names) {
      const member = SESSION_MEMBERS[name];
      assert.ok(member, `${list} names ${name}, which is not a member`);
      assert.ok(member.suite.startsWith('harness/live/'), name);
      if (member.stamps) assert.ok(['test', 'production'].includes(member.stampDevice), name);
    }
  }
});

test('the release list runs the cheap contract first and the measurement last', () => {
  const release = SESSION_LISTS.release;
  assert.equal(release[0], 'test:live:semantics');
  assert.equal(release.at(-1), 'test:live:acceptance');
});

// The ten-song gate MEASURES a cold Set load - it asserts stopped Live and
// times the open of a fresh persistence copy. Folding it into a warm shared
// session would delete that check rather than make it cheaper, and this series
// is cheaper, never weaker. The assertion that makes it impossible is pinned
// here so a later reader cannot quietly add it to a list.
test('the ten-song gate is in no session list, and its own suite is why', async () => {
  for (const names of Object.values(SESSION_LISTS)) {
    assert.equal(names.includes('test:live'), false);
  }
  assert.equal(SESSION_MEMBERS['test:live'], undefined);
  const hardening = await readFile('harness/live/hardening.test.mjs', 'utf8');
  assert.match(hardening, /liveIsRunning\(\), false, 'U8 Set-load metric requires stopped Live'/u);
});

// Every gate keeps its own entry point, so iterating on one thing does not mean
// running a list.
test('the standalone gate entry points still launch and quit on their own', async () => {
  for (const file of ['harness/live/semantics-gate.mjs', 'harness/live/acceptance-gate.mjs']) {
    const source = await readFile(file, 'utf8');
    assert.match(source, /launchCanonicalTestSet\(\)/u, file);
    assert.match(source, /quitVerifiedLive\(/u, file);
  }
});

// ---------------------------------------------------------------------------
// Boot 27 (2026-09-16) found this one, and it is the reason G3 needed a boot.
//
// The list ran with no settle between members and two of eight failed at
// staging with "BLOCKED: observer heartbeat is stale" — control-workflow and
// routing-monitoring, both of which pass alone and passed in the 2026-09-15
// sweep. Shutting the runtime down and resetting the Set is what makes the
// observer miss a beat; the next member staged into the gap. S3R learned the
// same about the first suite after LAUNCH. The cleanup is the second place.

test('the between-member reset waits for the heartbeat to settle, whether or not it cleaned', async () => {
  const { cleanupBetweenMembers } = await import('../harness/live/live-session.mjs');
  const order = [];
  const settle = async () => {
    order.push('settle');
    return { settledAtMs: 120, maxAgeMs: 900 };
  };

  const cleaned = await cleanupBetweenMembers('/fake/set.als', {
    settle,
    handoffFile: 'tools/live-session.test.mjs',
    release: async () => { order.push('release'); },
  });
  assert.deepEqual(order, ['release', 'settle'], 'the runtime goes down first, then the heartbeat settles');
  assert.equal(cleaned.cleaned, true);
  assert.equal(cleaned.settledAtMs, 120);
  assert.equal(cleaned.maxHeartbeatAgeMs, 900);

  order.length = 0;
  const nothingLoaded = await cleanupBetweenMembers('/fake/set.als', {
    settle,
    handoffFile: 'tools/no-such-handoff-file.json',
    release: async () => { order.push('release'); },
  });
  assert.deepEqual(order, ['settle'], 'nothing to release still settles before the next member');
  assert.equal(nothingLoaded.cleaned, false);
});

// G4 (2026-09-16): one launch is the saving this runner exists for, and nobody
// can see it unless the runner says what it spent.
test('the session reports what it cost, and how much of that was not the suites', async () => {
  const session = fakeSession({ members: TWO, lists: LISTS });
  const report = await runLiveSession('pair', session.options);
  assert.equal(report.memberMs, 2000, 'the suites themselves');
  assert.ok(report.sessionMs > report.memberMs, 'the session is longer than its suites');
  assert.equal(report.overheadMs, report.sessionMs - report.memberMs);
  assert.deepEqual(report.results.map(({ durationMs }) => durationMs), [1000, 1000]);
});
