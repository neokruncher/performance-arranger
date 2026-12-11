import assert from 'node:assert/strict';
import test from 'node:test';
import {
  MACHINE_QUIET_LIMITS,
  admitMachineConditions,
  assessMachineQuiet,
  formatMachineQuietRefusal,
} from '../harness/live/machine-quiet.mjs';

const iostat = (samples) => `
              disk0
    KB/t xfrs   MB
   64.55 60009452 3782626.39
${samples.map((transfers) => `   10.00 ${transfers}  0.10`).join('\n')}
`;

const tmutilIdle = `
Backup session status:
{
    ClientID = "com.apple.backupd";
    Percent = "-1";
    Running = 0;
}
`;

const spotlight = (mdsStores, mdworker) => `
 ${mdsStores.toFixed(1)} /System/Library/Frameworks/CoreServices.framework/Versions/A/Support/mds_stores
 ${mdworker.toFixed(1)} /System/Library/Frameworks/CoreServices.framework/Versions/A/Support/mdworker_shared
`;

function command(stdout, exitCode = 0) {
  return { available: true, exitCode, stdout };
}

function observation(overrides = {}) {
  return {
    iostat: command(iostat([12, 18, 9])),
    tmutil: command(tmutilIdle),
    restic: command('', 1),
    spotlight: [
      command(spotlight(0, 0)),
      command(spotlight(0.4, 0)),
      command(spotlight(0, 0)),
    ],
    logicalCores: 28,
    loadAverage: [3.2, 3.6, 4.1],
    ...overrides,
  };
}

test('quiet command outputs admit a Live launch', () => {
  const result = assessMachineQuiet(observation());
  assert.equal(result.ok, true);
  assert.deepEqual(result.blockers, []);
  assert.deepEqual(result.metrics.diskTransfersPerSecond, [12, 18, 9]);
  assert.deepEqual(result.metrics.spotlightCpuPercent, [0, 0.4, 0]);
});

test('Time Machine running refuses with one actionable line', () => {
  const result = assessMachineQuiet(observation({
    tmutil: command(tmutilIdle.replace('Running = 0', 'Running = 1')),
  }));
  assert.equal(result.ok, false);
  assert.equal(result.dominant.signal, 'time-machine');
  assert.match(formatMachineQuietRefusal(result), /^BLOCKED: machine is not quiet: Time Machine is running; wait for the backup to finish, then rerun$/u);
});

test('a running restic process refuses admission', () => {
  const result = assessMachineQuiet(observation({ restic: command('84321\n') }));
  assert.equal(result.ok, false);
  assert.equal(result.dominant.signal, 'restic');
  assert.match(formatMachineQuietRefusal(result), /restic is running/u);
});

test('a sustained Spotlight burst refuses but a single spike does not', () => {
  const burst = assessMachineQuiet(observation({
    spotlight: [
      command(spotlight(61, 48)),
      command(spotlight(74, 39)),
      command(spotlight(4, 3)),
    ],
  }));
  assert.equal(burst.ok, false);
  assert.equal(burst.dominant.signal, 'spotlight');
  assert.match(formatMachineQuietRefusal(burst), /Spotlight used at least one full CPU core in 2 of 3 samples/u);

  const spike = assessMachineQuiet(observation({
    spotlight: [
      command(spotlight(61, 48)),
      command(spotlight(4, 3)),
      command(spotlight(2, 1)),
    ],
  }));
  assert.equal(spike.ok, true);
});

test('sustained busy disk0 is the dominant refusal signal', () => {
  const result = assessMachineQuiet(observation({
    iostat: command(iostat([1_859, 1_721, 1_904])),
    tmutil: command(tmutilIdle.replace('Running = 0', 'Running = 1')),
  }));
  assert.equal(result.ok, false);
  assert.equal(result.dominant.signal, 'disk0');
  assert.match(formatMachineQuietRefusal(result), /disk0 reached 1904 tps/u);
  assert.equal(MACHINE_QUIET_LIMITS.diskTransfersPerSecond, 300);
});

test('high load with idle disk is advisory and never a primary block', () => {
  const result = assessMachineQuiet(observation({ loadAverage: [8.1, 7.8, 7.4] }));
  assert.equal(result.ok, true);
  assert.equal(result.advisories.length, 1);
  assert.equal(result.advisories[0].signal, 'load-average');
  assert.equal(result.metrics.loadAveragePerCore > MACHINE_QUIET_LIMITS.loadAveragePerCore, true);
});

test('unavailable required tools fail closed with the missing observation named', () => {
  const missing = { available: false, exitCode: null, stdout: '', error: 'spawn ENOENT' };
  const fixtures = [
    {
      override: { iostat: missing },
      signal: 'disk0-unavailable',
      message: /cannot assess disk0 because iostat is unavailable/u,
    },
    {
      override: { tmutil: missing },
      signal: 'time-machine-unavailable',
      message: /cannot assess Time Machine because tmutil is unavailable/u,
    },
    {
      override: { restic: missing },
      signal: 'restic-unavailable',
      message: /cannot assess restic because pgrep is unavailable/u,
    },
    {
      override: { spotlight: [missing, missing, missing] },
      signal: 'spotlight-unavailable',
      message: /cannot assess Spotlight activity because ps is unavailable/u,
    },
  ];
  for (const fixture of fixtures) {
    const result = assessMachineQuiet(observation(fixture.override));
    assert.equal(result.ok, false);
    assert.equal(result.dominant.signal, fixture.signal);
    assert.match(formatMachineQuietRefusal(result), fixture.message);
  }
});

// V0: admission is a poll, not a snapshot. On 2026-09-04 step 6/8 of
// release:refresh quit Live and the disk churn from that very quit failed step
// 7/8's admission check, so a run that had passed everything reported BLOCKED.
// Waiting for the machine it just disturbed lowers nothing: a machine that
// never settles is still refused, in the same one actionable line.

// H2 narrowed what polling is FOR: only a hopeless disk waits now, because
// only a hopeless disk still refuses. The property this guards is unchanged and
// still matters - admission is a poll, not a snapshot, or a gate refuses the
// machine it disturbed itself (2026-09-04, step 6/8 quitting Live failed 7/8).
test('a hopeless machine is polled until it settles, never judged on one sample', async () => {
  const samples = [hopelessDisk(), hopelessDisk(), observation()];
  const waits = [];
  let collectCalls = 0;
  const result = await admitMachineConditions({
    collect: async () => {
      collectCalls += 1;
      return samples.shift();
    },
    wait: async (milliseconds) => { waits.push(milliseconds); },
    now: () => 0,
    writeWarning: () => {},
  });
  assert.equal(result.admitted, true);
  assert.equal(result.quiet, true, 'it settled all the way to quiet');
  assert.equal(collectCalls, 3);
  assert.deepEqual(waits, [5_000, 5_000]);
});

test('a machine that never settles is still refused, in one actionable line', async () => {
  let clock = 0;
  await assert.rejects(
    admitMachineConditions({
      collect: async () => hopelessDisk(),
      wait: async (milliseconds) => { clock += milliseconds; },
      now: () => clock,
      settleTimeoutMs: 10_000,
      settleIntervalMs: 5_000,
      writeWarning: () => {},
    }),
    (error) => {
      assert.equal(error.code, 'machine.not_quiet');
      assert.match(
        error.message,
        /^BLOCKED: machine is not quiet: disk0 reached 3139 tps in 3 of 3 one-second samples \(quiet limit is under 300 tps\); wait for disk activity to settle, then rerun \(waited 10s\)$/u,
      );
      return true;
    },
  );
});

test('an explicit observation is judged once and never polled', async () => {
  let collectCalls = 0;
  await assert.rejects(
    admitMachineConditions({
      observation: observation({ iostat: command(iostat([3139, 3005, 2890])) }),
      collect: async () => { collectCalls += 1; return observation(); },
      wait: async () => { throw new Error('an explicit observation must never wait'); },
      writeWarning: () => {},
    }),
    (error) => {
      assert.equal(error.code, 'machine.not_quiet');
      assert.match(
        error.message,
        /^BLOCKED: machine is not quiet: disk0 reached 3139 tps in 3 of 3 one-second samples \(quiet limit is under 300 tps\); wait for disk activity to settle, then rerun$/u,
      );
      return true;
    },
  );
  assert.equal(collectCalls, 0);
});

// H2 (approved 2026-09-04, implemented 2026-09-08). Admission became a
// qualifier. The evidence for the change is asymmetric and was written down
// long before it was acted on: a PASS under load is STRONGER than a pass on an
// idle machine - scheduler p95 under 5 ms with zero missed bars while the disk
// thrashes is a harder test, and noise cannot make a broken thing look correct.
// Only failures are ambiguous, and `classifyLiveGateFailure` already turns a
// timing failure with measured stalls into `inconclusive`.
//
// The cost of the old rule, measured on 2026-09-07/08: one acceptance run
// refused outright at 3139 tps, one ten-song gate spent 123 s waiting to be
// admitted, and load average sat at 3-4 all evening on a 28-core machine while
// every gate passed.
const busyButRunnable = () => observation({ iostat: command(iostat([980, 1020, 1105])) });
const hopelessDisk = () => observation({ iostat: command(iostat([3139, 3005, 2890])) });

test('a busy but runnable machine is admitted, and its conditions are recorded', async () => {
  const warnings = [];
  const result = await admitMachineConditions({
    collect: async () => busyButRunnable(),
    wait: async () => {},
    now: () => 0,
    writeWarning: (line) => warnings.push(line),
  });
  assert.equal(result.admitted, true);
  assert.equal(result.quiet, false, 'it is not quiet, and the record must say so');
  assert.equal(result.degraded, true);
  assert.ok(result.conditions.some(({ signal }) => signal === 'disk0'));
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /running anyway/u);
  assert.match(warnings[0], /1105 tps/u);
});

test('a quiet machine is admitted with nothing to qualify', async () => {
  const warnings = [];
  const result = await admitMachineConditions({
    collect: async () => observation(),
    wait: async () => {},
    now: () => 0,
    writeWarning: (line) => warnings.push(line),
  });
  assert.equal(result.admitted, true);
  assert.equal(result.quiet, true);
  assert.equal(result.degraded, false);
  assert.deepEqual(warnings, []);
});

// Time Machine wrecked a run today, but a backup that is finishing is not a
// reason to refuse: what makes a run hopeless is the DISK, whatever is driving
// it. Cause-based refusals are how a machine that was perfectly usable got
// turned away.
test('Time Machine running is a recorded condition now, not a refusal', async () => {
  const result = await admitMachineConditions({
    collect: async () => observation({
      tmutil: command(tmutilIdle.replace('Running = 0', 'Running = 1')),
    }),
    wait: async () => {},
    now: () => 0,
    writeWarning: () => {},
  });
  assert.equal(result.admitted, true);
  assert.equal(result.degraded, true);
  assert.ok(result.conditions.some(({ signal }) => signal === 'time-machine'));
});

test('a hopeless disk that settles to merely busy is admitted, not refused', async () => {
  const samples = [hopelessDisk(), hopelessDisk(), busyButRunnable()];
  const result = await admitMachineConditions({
    collect: async () => samples.shift(),
    wait: async () => {},
    now: () => 0,
    writeWarning: () => {},
  });
  assert.equal(result.admitted, true);
  assert.equal(result.degraded, true);
});

test('the hopeless bar sits well above the quiet limit, and above the worst recorded red', () => {
  // 2026-09-02 release record: under 300 tps green, 1,859 tps red.
  assert.equal(MACHINE_QUIET_LIMITS.diskTransfersPerSecond, 300);
  assert.ok(MACHINE_QUIET_LIMITS.hopelessDiskTransfersPerSecond > 1_859);
});

test('restic running is a recorded condition now, not a refusal', async () => {
  const result = await admitMachineConditions({
    collect: async () => observation({ restic: command('84321\n') }),
    wait: async () => {},
    now: () => 0,
    writeWarning: () => {},
  });
  assert.equal(result.admitted, true);
  assert.ok(result.conditions.some(({ signal }) => signal === 'restic'));
});
