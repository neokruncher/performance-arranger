import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

const harness = await readFile('harness/live/live.mjs', 'utf8');
const preflight = await readFile('harness/live/preflight.mjs', 'utf8');
const commands = await readFile('harness/live/observer-command.mjs', 'utf8');
const caffeinate = await readFile('harness/live/caffeinate.mjs', 'utf8');
const persistence = await readFile('harness/live/persist.test.mjs', 'utf8');
const meterGrid = await readFile('harness/live/meter-grid.test.mjs', 'utf8');
const refreezeCapture = await readFile('harness/live/capture-refreeze.mjs', 'utf8');
const refreezeSource = await readFile('harness/live/prepare-refreeze-source.mjs', 'utf8');
const releaseRefresh = await readFile('harness/live/release-refresh.mjs', 'utf8');
const repositoryRules = await readFile('AGENTS.md', 'utf8');
const migratedStagingProofs = await Promise.all([
  'control-workflow',
  'asset-discovery',
  'controllers',
  'routing-monitoring',
  'adapter',
  'hardening',
  'asset-discovery-capability',
].map((name) => readFile(`harness/live/${name}.test.mjs`, 'utf8')));

test('promoted harness verifies or launches only an approved exact Set', () => {
  assert.match(harness, /assertAllowedTestSet\(expectedSetPath\)/u);
  assert.match(harness, /if \(!\(await liveIsRunning\(\)\)\) return launchTestSet\(approved\)/u);
  assert.match(harness, /getLivePreflight\(approved\)/u);
  assert.match(harness, /sendObserverCommand\('load_device'/u);
  assert.match(harness, /sendObserverCommand\('reload_device'/u);
  assert.doesNotMatch(harness + preflight + commands, /Log\.txt/u);
});

test('observer commands and persistence copies stay in their exact scopes', () => {
  assert.match(commands, /path\.join\(OBSERVER_DIR, 'cmd'\)/u);
  assert.match(commands, /path\.join\(OBSERVER_DIR, 'res'\)/u);
  assert.match(commands, /assertAllowedTestSet\(expectedSetPath\)/u);
  assert.match(harness, /rm\(projectDirectory, \{ recursive: true, force: true \}\)/u);
  assert.match(harness, /path\.join\(projectDirectory, 'Ableton Project Info'\)/u);
  assert.match(harness, /path\.join\(projectDirectory, 'Icon\\r'\)/u);
  assert.match(harness, /copyFile\(TEST_SET, PERSISTENCE_TEST_SET\)/u);
});

test('loaded Arranger cleanup shuts down the runtime and prepares guarded native quit', () => {
  assert.match(harness, /shutdownShellRuntime/u);
  assert.match(harness, /resetHarnessSet/u);
  assert.match(harness, /liveLeftOpen: true/u);
  assert.match(harness, /nativeQuitReady: true/u);
  assert.match(harness, /Run quit-live\.mjs with the exact loaded observer build/u);
  assert.doesNotMatch(harness, /quitVerifiedLive|kill -9|SIGKILL/u);
});

test('long GUI work uses one task-scoped caffeinate supervisor with guarded cleanup', () => {
  assert.match(caffeinate, /spawn\(CAFFEINATE_BIN, \['-dimsu'\]/u);
  assert.match(caffeinate, /caffeinate-guard\.json/u);
  assert.match(caffeinate, /supervisorPid/u);
  assert.match(caffeinate, /childPid/u);
  assert.match(caffeinate, /SIGTERM/u);
  assert.doesNotMatch(caffeinate, /SIGKILL|kill -9|pmset/u);
  assert.match(repositoryRules, /Before every Computer Use or other direct GUI-automation task/u);
  assert.match(repositoryRules, /verify that both its supervisor and[\s\S]*caffeinate -dimsu[` ]+child are active/u);
});

test('persistence proof uses the C0A guarded frozen staging transaction', () => {
  assert.match(persistence, /stageAuthorized\(\{/u);
  assert.match(persistence, /mode: STAGING_MODES\.DEVELOPMENT_TEST/u);
  assert.match(persistence, /expectedSetPath: PERSISTENCE_TEST_SET/u);
  assert.match(persistence, /staging\?\.restoreProduction\(\)/u);
  assert.doesNotMatch(persistence, /copyAuthorizedStagingFiles|copyFile\(/u);
});

test('meter-grid proof uses one canonical guarded staging transaction', () => {
  assert.match(meterGrid, /stageAuthorized\(\{/u);
  assert.match(meterGrid, /mode: STAGING_MODES\.DEVELOPMENT_TEST/u);
  assert.match(meterGrid, /expectedSetPath: TEST_SET/u);
  assert.match(meterGrid, /staging\?\.restoreProduction\(\)/u);
  assert.match(meterGrid, /quitVerifiedLive\(\{/u);
  assert.doesNotMatch(meterGrid, /copyFile\(|fixed-length|recordLengthBeats/u);
});

test('Live proofs use only the centralized guarded staging transaction', () => {
  for (const source of migratedStagingProofs) {
    assert.match(source, /stageAuthorized\(\{/u);
    assert.match(source, /mode: STAGING_MODES\.DEVELOPMENT_TEST/u);
    assert.match(source, /staging\?\.restoreProduction\(\)/u);
    assert.doesNotMatch(source, /copyAuthorizedStagingFiles|assertProductionRestored/u);
    assert.doesNotMatch(source, /copyFile\([^)]*staging\./u);
  }
});

test('refreeze capture is exact-Set authorized and writes only the two repository artifacts', () => {
  assert.match(refreezeCapture, /preflight = getLivePreflight/u);
  assert.match(refreezeCapture, /await preflight\(expectedSetPath\)/u);
  assert.match(refreezeCapture, /if \(!observer\.authorized\)/u);
  assert.match(refreezeCapture, /device', 'Arranger\.amxd'/u);
  assert.match(refreezeCapture, /build', 'Arranger-test\.amxd'/u);
  assert.match(refreezeCapture, /sourceHash !== targetHash/u);
  assert.doesNotMatch(refreezeCapture, /User Library|server-runtime\.mjs|spike-v8\.js/u);
});

test('refreeze source helper is authorized and confines absolute paths to ignored output', () => {
  assert.match(refreezeSource, /preflight = getLivePreflight/u);
  assert.match(refreezeSource, /await preflight\(expectedSetPath\)/u);
  assert.match(refreezeSource, /path\.join\(REPO_ROOT, 'harness', 'out'\)/u);
  assert.match(refreezeSource, /Arranger-\$\{SERVER_BUILD\}-\$\{mode\}-absolute\.maxpat/u);
  assert.doesNotMatch(refreezeSource, /User Library|Arranger\.amxd/u);
});

// H3 (2026-09-08): the release refresh quits the Set the run actually left
// open, not the one it started from.
//
// The ten-song gate ends on PERSISTENCE_TEST_SET - it saves a scratch copy and
// reopens it - while cleanup passed TEST_SET. Every refresh therefore ended
// `cleanup: guarded Live quit failed: BLOCKED: open Set path does not match`
// and left Live running, which then blocks the next gate on "requires stopped
// Live". It cost a manual quit three times across 2026-09-07 and 2026-09-08.
//
// The guard stays: the observed path is passed through assertAllowedTestSet, so
// a Live holding anything other than an approved harness fixture is refused
// rather than quit.
test('the release refresh quits the Set the run actually left open', () => {
  assert.match(releaseRefresh, /observedSetPath\(\)/u);
  assert.match(releaseRefresh, /assertAllowedTestSet\(await observedSetPath\(\)/u);
  assert.match(releaseRefresh, /resetHarnessSet\(openSetPath\)/u);
  assert.match(releaseRefresh, /expectedSetPath: openSetPath/u);
  // Scoped to the cleanup deliberately. The provenance cold-load a few hundred
  // lines above opens TEST_SET itself and quits it by name, which is correct;
  // an assertion forbidding that constant outright would have forced a wrong
  // change there, and did on the first attempt.
});

// H4 (2026-09-08): the guard and the sweep read one list.
//
// Three suites were retired here - fixed-pool, song-logic and show - all
// labelled "superseded by the ten-song gate", none run in weeks, and song-logic
// proven on 2026-09-07 to no longer provision at all. What remains is worth
// keeping, so it gets run on a day someone owns rather than retired too.
test('the manual-suite guard and the manual-suite sweep cannot drift apart', async () => {
  const { MANUAL_SUITES } = await import('./manual-suites.mjs');
  const { MANUAL_SUITE_FILES } = await import('../harness/live/manual-suites.mjs');
  assert.deepEqual(MANUAL_SUITE_FILES, Object.keys(MANUAL_SUITES).sort());
  assert.ok(MANUAL_SUITE_FILES.length > 0);
  for (const retired of ['fixed-pool.test.mjs', 'song-logic.test.mjs', 'show.test.mjs']) {
    assert.equal(MANUAL_SUITE_FILES.includes(retired), false, `${retired} was retired`);
  }
  const guard = await readFile('tools/check-live-suites.mjs', 'utf8');
  assert.match(guard, /import \{ MANUAL_SUITES \} from '\.\/manual-suites\.mjs'/u);
  assert.doesNotMatch(guard, /const MANUAL_SUITES = Object\.freeze/u);
});

test('the manual sweep keeps going after a failure, so one rotten suite cannot hide the rest', async () => {
  const { runManualSuites, MANUAL_SUITE_FILES, RUNNING_LIVE_SUITES, suiteClasses } = await import('../harness/live/manual-suites.mjs');
  const ran = [];
  let launches = 0;
  let quits = 0;
  const results = await runManualSuites({
    run: async (suite) => { ran.push(suite); return suite.startsWith('asset') ? 1 : 0; },
    launch: async () => { launches += 1; ran.push('<launch>'); return { async quit() { quits += 1; ran.push('<quit>'); } }; },
  });
  // PFR (2026-09-09): two classes. Stopped-Live suites first, then one launch,
  // the running-Live suites in series, one guarded quit - and every listed
  // suite ran exactly once.
  const { stoppedLive, runningLive } = suiteClasses();
  assert.deepEqual(ran, [...stoppedLive, '<launch>', ...runningLive, '<quit>']);
  assert.deepEqual([...stoppedLive, ...runningLive].sort(), [...MANUAL_SUITE_FILES]);
  assert.equal(launches, 1);
  assert.equal(quits, 1);
  assert.equal(results.filter(({ exitCode }) => exitCode !== 0).length, 2);
  for (const suite of RUNNING_LIVE_SUITES) assert.ok(MANUAL_SUITE_FILES.includes(suite), `${suite} is listed`);
});

// 2026-09-16 (the Series E post-mortem): persist.test.mjs left Live up on a
// save prompt and the ten suites after it failed on "requires stopped Live" -
// a cascade that said nothing. The sweep now quits a Live an own-Live suite
// leaves behind, says so on that suite's row, and the next suite still runs.
test('an own-Live suite that leaves Live running is quit before the next suite, and says so', async () => {
  const { runManualSuites, suiteClasses } = await import('../harness/live/manual-suites.mjs');
  const { stoppedLive } = suiteClasses();
  const leaver = stoppedLive[1];
  const ran = [];
  let liveUp = false;
  const recovered = [];
  const results = await runManualSuites({
    run: async (suite) => { ran.push(suite); if (suite === leaver) { liveUp = true; return 1; } return 0; },
    launch: async () => ({ async quit() {} }),
    isLiveRunning: async () => liveUp,
    recover: async (suite) => { recovered.push(suite); liveUp = false; },
  });
  assert.deepEqual(recovered, [leaver]);
  const row = results.find(({ suite }) => suite === leaver);
  assert.equal(row.exitCode, 1, 'the suite that left Live running still fails');
  assert.equal(row.recovered, true);
  assert.match(row.reason, /left Live running, quit it for the next suite/u);
  // Every suite after it ran, and none of them was marked failed by the cascade.
  const after = stoppedLive.slice(stoppedLive.indexOf(leaver) + 1);
  for (const suite of after) {
    assert.ok(ran.includes(suite), `${suite} ran after the leaver`);
    assert.equal(results.find((entry) => entry.suite === suite).exitCode, 0);
  }
  // Without the injections, nothing is ever recovered and nothing is touched.
  const untouched = await runManualSuites({ run: async () => 0, launch: async () => ({ async quit() {} }) });
  assert.ok(untouched.every((entry) => entry.recovered === undefined));
});

test('a launch failure marks every running-Live suite failed and still reports the rest', async () => {
  const { runManualSuites, suiteClasses } = await import('../harness/live/manual-suites.mjs');
  const results = await runManualSuites({
    run: async () => 0,
    launch: async () => { throw new Error('screen locked'); },
  });
  const { runningLive } = suiteClasses();
  const failed = results.filter(({ exitCode }) => exitCode !== 0);
  assert.deepEqual(failed.map(({ suite }) => suite), runningLive);
  assert.ok(failed.every(({ reason }) => /screen locked/u.test(reason)));
});

// S3R (2026-09-11): the first shared-Live suite after the sweep's launch was
// refused at staging on a stale heartbeat, twice, while later suites staged
// the same way and passed. The sweep now waits until the heartbeat has stayed
// fresh for a settle window before the first suite, and reports the ages seen.
test('the sweep waits for a heartbeat that stays fresh before its first shared suite', async () => {
  const { waitForSettledHeartbeat } = await import('../harness/live/manual-suites.mjs');
  let clock = 0;
  // Fresh, then a 3 s pause (stale), then fresh again.
  const staleFrom = 2_000;
  const staleUntil = 5_000;
  const preflight = async () => {
    const observedAt = clock >= staleFrom && clock < staleUntil ? staleFrom : clock;
    const age = clock - observedAt;
    return { authorized: age <= 2_000, heartbeatObservedAtUnixMs: observedAt, reasons: age <= 2_000 ? [] : ['observer heartbeat is stale'] };
  };
  const settled = await waitForSettledHeartbeat({
    preflight, now: () => clock, sleep: async (ms) => { clock += ms; }, settleMs: 5_000, intervalMs: 250,
  });
  assert.ok(settled.settledAtMs >= staleUntil + 5_000, `settled at ${settled.settledAtMs}`);
  assert.ok(settled.maxAgeMs > 2_000, 'the pause is reported');

  clock = 0;
  await assert.rejects(waitForSettledHeartbeat({
    preflight: async () => ({ authorized: false, heartbeatObservedAtUnixMs: 0, reasons: ['observer heartbeat is stale'] }),
    now: () => clock, sleep: async (ms) => { clock += ms; }, settleMs: 5_000, intervalMs: 250, timeoutMs: 20_000,
  }), /BLOCKED: the observer heartbeat did not settle/u);
});
