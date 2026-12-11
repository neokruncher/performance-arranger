import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

const source = await readFile('harness/live/process.mjs', 'utf8');
const launcher = await readFile('harness/live/launch-test-set.mjs', 'utf8');
const releaseRefresh = await readFile('harness/live/release-refresh.mjs', 'utf8');
const productionColdLoad = await readFile('harness/live/production-cold-load.mjs', 'utf8');
const semanticsGate = await readFile('harness/live/semantics-gate.mjs', 'utf8');
const hardeningSuite = await readFile('harness/live/hardening.test.mjs', 'utf8');
const hardeningGate = await readFile('harness/live/hardening-gate.mjs', 'utf8');
const packageJson = JSON.parse(await readFile('package.json', 'utf8'));
const quitter = await readFile('harness/live/quit-live.mjs', 'utf8');
const saver = await readFile('harness/live/save-scratch-set.mjs', 'utf8');
const maxQuitter = await readFile('harness/live/quit-max.mjs', 'utf8');
const spike = await readFile('harness/live/spike-platform.test.mjs', 'utf8');

test('the guarded quit re-presses Quit when an idle Live has not begun exiting', () => {
  // PFR housekeeping (2026-09-09): a Quit pressed a few seconds after the
  // reopen twice aborted on a silently cancelled message box and left Live
  // idle; the wait now presses Quit again, only while the menu item is
  // enabled, and still never force-quits.
  assert.match(quitter, /const QUIT_REPRESS_AFTER_MS = 8_000;/u);
  assert.match(quitter, /const QUIT_MAX_REPRESSES = 3;/u);
  assert.match(quitter, /if not \(enabled of menu item "Quit Live" of liveMenu\) then return "disabled"/u);
  assert.match(quitter, /pressed Quit again/u);
  assert.match(quitter, /no force-quit attempted/u);
  assert.doesNotMatch(quitter, /kill -9|SIGKILL|force quit/iu);
});

test('the quit wait presses Don\'t Save only on the scratch Set\'s own dialog, only on the verified-scratch path', async () => {
  // S4b (2026-09-14): a template Set's runtime prepares on open and dirties
  // the reopened scratch Set, so Quit meets its Save dialog.
  const { SCRATCH_SAVE_DIALOG_TEXT } = await import('../harness/live/quit-live.mjs');
  assert.equal(SCRATCH_SAVE_DIALOG_TEXT, 'Save changes to "test-show-persist" before closing?');
  assert.match(quitter, /\(value of t as text\) is "\$\{SCRATCH_SAVE_DIALOG_TEXT/u);
  assert.match(quitter, /if \(discardScratchAtQuit && !pressedScratchDontSave/u);
  assert.match(quitter, /waitForLiveStop\(\{ discardScratchAtQuit: Boolean\(discardVerifiedScratchSha256\) \}\)/u);
  assert.match(quitter, /verified-scratch discard is restricted to the persistence scratch Set/u);
});

test('Live launcher refuses an existing process and opens only approved harness fixtures', () => {
  assert.match(source, /if \(await liveIsRunning\(\)\) throw new Error\('BLOCKED:/u);
  assert.match(source, /if \(await maxIsRunning\(\)\) throw new Error\('BLOCKED: stale Live 12 Max helper/u);
  assert.match(source, /spawn\('open', \['-a', liveApplicationPath, testSetPath\]/u);
  assert.match(launcher, /assertAllowedTestSet\(expectedSetPath\)/u);
  assert.match(launcher, /requestOpenTestSet\(approvedSetPath, LIVE_APP\)/u);
  assert.match(launcher, /getLivePreflight\(approvedSetPath\)/u);
  assert.match(launcher, /heartbeatObservedAtUnixMs > firstAuthorizedHeartbeat/u);
  assert.doesNotMatch(source + launcher, /Log\.txt/u);
});

test('the machine-conditions qualifier precedes every centralized Live launch', () => {
  const admission = launcher.indexOf('await admitMachineConditions()');
  const open = launcher.indexOf('await requestOpenTestSet(');
  assert.ok(admission >= 0, 'shared Live launcher lacks the machine-quiet admission check');
  assert.ok(open > admission, 'shared Live launcher can open Live before machine admission');
  assert.match(semanticsGate, /launchCanonicalTestSet\(\)/u);
  assert.match(hardeningSuite, /ensureLiveReady\(PERSISTENCE_TEST_SET\)/u);
  assert.match(releaseRefresh, /await admitMachineConditions\(\)/u);
  assert.match(releaseRefresh, /proveStagedProduction\(\)/u);
  assert.match(productionColdLoad, /await ensureLiveReady\(TEST_SET\)/u);
  assert.match(releaseRefresh, /await runSemanticsGate\(\)/u);
  assert.match(releaseRefresh, /await runReleaseLiveGate\(\)/u);
});

// H2 (2026-09-08): the qualifier still runs BEFORE node:test, and still refuses
// in one line — but only for a hopeless disk. Ordinary busyness now runs and is
// recorded, because a pass under load is stronger evidence than a pass on an
// idle machine. What must not change is the ordering: conditions are observed
// before the suite starts, or they describe a machine the suite already
// disturbed.
test('test:live qualifies the machine in one line before node:test starts', () => {
  const admission = hardeningGate.indexOf('await admitMachineConditions()');
  const suiteStart = hardeningGate.indexOf("exitCode = await whileGateInFlight('test:live', runSuite)");
  assert.ok(admission >= 0);
  assert.ok(suiteStart > admission);
  assert.match(hardeningGate, /process\.stderr\.write\(`\$\{error\.message\}\\n`\)/u);
  assert.match(hardeningGate, /conditions\.degraded/u);
  // The failure end of the policy is deliberately NOT loosened: a red is
  // inconclusive only when the run itself measured stalls
  // (classifyLiveGateFailure), never merely because the machine was busy.
  // Otherwise load would launder a real defect into "rerun it".
  assert.match(hardeningGate, /outcome\?\.code === 'live_gate\.inconclusive'/u);
  assert.equal(packageJson.scripts['test:live'], 'node harness/live/hardening-gate.mjs');
  assert.match(packageJson.scripts['test:live:narrow'], /hardening-gate\.mjs/u);
});

test('M0A gate verifies versioned live evidence without reopening or quitting Live', () => {
  assert.match(spike, /mode: 'versioned-live-evidence'/u);
  assert.match(spike, /proof\.quitSave\.status, 'human-gated'/u);
  assert.doesNotMatch(spike, /launchTestSet|quitVerifiedLive|sendObserverCommand/u);
});

test('guarded native quit discards only the clean exact harness Set and never force-quits', () => {
  assert.match(quitter, /getLivePreflight\(expectedSetPath, expectedBuild\)/u);
  assert.match(quitter, /sendObserverCommand\('dump', \{\}, expectedSetPath\)/u);
  assert.match(quitter, /RUNTIME_HANDOFF/u);
  assert.match(quitter, /name\.startsWith\('ARR-'\)/u);
  assert.match(quitter, /song\?\.isPlaying !== false/u);
  assert.match(quitter, /execFileAsync\('open', \['-a', LIVE_APP, expectedSetPath\]/u);
  assert.match(quitter, /description of b as text\) is "Don’t Save"/u);
  assert.match(quitter, /heartbeatObservedAtUnixMs > previousHeartbeat/u);
  assert.match(quitter, /menu item "Quit Live"/u);
  assert.match(quitter, /quitVerifiedMax\(\)/u);
  assert.match(quitter, /quitPath: 'native-live-menu'/u);
  assert.match(quitter, /saving is restricted to the persistence scratch Set/u);
  assert.match(quitter, /native Live Quit menu item did not become available/u);
  assert.match(quitter, /waitForAuthorizedPreflight/u);
  assert.match(quitter, /exact-set-reopen-already-clean/u);
  assert.match(quitter, /recoverAfterResetFailure/u);
  assert.match(quitter, /dirty-reset recovery is restricted to discarding the canonical harness Set/u);
  assert.match(quitter, /assertRuntimeAbsent\(\)/u);
  assert.match(quitter, /exact-set-reset-failure-recovery-native-dont-save/u);
  assert.match(quitter, /no force-quit attempted/u);
  assert.doesNotMatch(quitter, /tell application id|quit saving|kill -9|pkill|SIGKILL/u);
  assert.match(saver, /expectedSetPath !== PERSISTENCE_TEST_SET/u);
  assert.match(saver, /menu item "Save Live Set"/u);
  assert.match(saver, /saved\.mtimeMs > before\.mtimeMs/u);
  assert.doesNotMatch(saver, /tell application "Live"|quit saving|kill -9|pkill|SIGKILL/u);
  assert.match(maxQuitter, /Live must be stopped before quitting its Max helper/u);
  assert.match(maxQuitter, /menu item "Quit Max"/u);
  assert.match(maxQuitter, /parentPid === 1 && command === expectedCommand/u);
  assert.match(maxQuitter, /process\.kill\(pid, 'SIGTERM'\)/u);
  assert.match(maxQuitter, /detached Max broker ignored SIGTERM; no force termination attempted/u);
  assert.match(maxQuitter, /graceful Max quit timed out; no force-quit attempted/u);
  assert.doesNotMatch(maxQuitter, /tell application .* to quit/u);
  assert.doesNotMatch(maxQuitter, /kill -9|pkill|SIGKILL/u);
});

test('release:refresh leaves no running Live, so verify:release can follow it', () => {
  // V0. On 2026-09-04 the refresh finished all 8/8 steps green and the very
  // next command in the documented release sequence died with "BLOCKED:
  // test:live requires stopped Live" — after spending lint and the whole unit
  // suite. The ten-song gate leaves Live up, so the refresh must put the
  // machine back the way it found it, through the guarded path only.
  const gateCall = releaseRefresh.indexOf('await runReleaseLiveGate()');
  assert.ok(gateCall > 0, 'release:refresh must run the ten-song gate');
  const cleanup = releaseRefresh.slice(gateCall);
  assert.match(cleanup, /liveIsRunning\(\)/u);
  assert.match(cleanup, /shutdownShellRuntime\(\)/u);
  // H3, 2026-09-08: this used to require the literal TEST_SET, and that was the
  // bug. The ten-song gate ends on the persistence copy - it saves a scratch Set
  // and reopens it - so the cleanup asked Live to quit a Set it was not holding,
  // failed with "open Set path does not match", and left Live running. V0's own
  // symptom, reintroduced by V0's own assertion. What the cleanup must do is
  // quit the Set the run actually left open, still refusing anything that is not
  // an approved harness fixture.
  assert.match(cleanup, /resetHarnessSet\(openSetPath\)/u);
  assert.match(cleanup, /assertAllowedTestSet\(await observedSetPath\(\)/u);
  assert.match(cleanup, /quitVerifiedLive\(\{[^}]*expectedLoadedBuild: OBSERVER_BUILD/u);
  assert.doesNotMatch(cleanup, /kill|force-quit/iu);
});

test('release:refresh quits Live even when a gate fails', () => {
  // V1b. V0 put the guarded quit on the success path only, so when the
  // ten-song gate threw on 2026-09-06 the cleanup was skipped and Live was left
  // running - the exact problem V0 fixed, failing at the moment it matters
  // most, because a failed gate is precisely when someone wants to rerun.
  const gateCall = releaseRefresh.indexOf('await runReleaseLiveGate()');
  const cleanup = releaseRefresh.slice(gateCall);
  const quit = cleanup.indexOf('quitVerifiedLive');
  const finallyBlock = cleanup.lastIndexOf('} finally {', quit);
  assert.ok(
    finallyBlock !== -1 && finallyBlock < quit,
    'the guarded quit runs from a finally, not only on the success path',
  );
});

test('a missing runtime handoff cannot skip the guarded quit', () => {
  // V1b, found by PR attempt 3: the finally fired, but its first step
  // shutdownShellRuntime() threw ENOENT because the ten-song gate leaves no
  // runtime handoff behind. The outer catch swallowed it, the quit never ran,
  // and Live was left up - the whole point of the cleanup, defeated by its own
  // first line.
  const gateCall = releaseRefresh.indexOf('await runReleaseLiveGate()');
  const cleanup = releaseRefresh.slice(gateCall);
  const shutdown = cleanup.indexOf('shutdownShellRuntime()');
  const quit = cleanup.indexOf('quitVerifiedLive');
  assert.ok(shutdown > 0 && quit > shutdown, 'the cleanup shuts down then quits');
  const between = cleanup.slice(shutdown, quit);
  assert.match(
    between,
    /catch/u,
    'the runtime shutdown is caught on its own so it cannot skip the quit',
  );
});

// H3, second half (2026-09-08). The milestone's title is that the GATE quits
// Live, and for a while only release:refresh did - so `npm run test:live` on its
// own still finished with Live up and the next command died on "requires
// stopped Live". Same rule as the refresh: quit the Set Live is holding, and
// refuse anything that is not an approved harness fixture rather than quit it.
//
// Pinned here rather than proved by a run: exercising it costs a ten-song gate,
// and it is proved at VR.
test('the ten-song gate quits the Live it leaves open, in a finally', () => {
  assert.match(hardeningGate, /assertAllowedTestSet\(await observedSetPath\(\)/u);
  assert.match(hardeningGate, /expectedSetPath: openSetPath/u);
  assert.match(hardeningGate, /quitVerifiedLive\(/u);
  const runSuite = hardeningGate.indexOf("exitCode = await whileGateInFlight('test:live', runSuite)");
  const finallyBlock = hardeningGate.indexOf('} finally {', runSuite);
  const quitCall = hardeningGate.indexOf('await quitGateLive()', finallyBlock);
  assert.ok(runSuite > 0 && finallyBlock > runSuite, 'the suite must run inside a try');
  assert.ok(quitCall > finallyBlock, 'the quit must be in the finally, not the success path');
  assert.doesNotMatch(hardeningGate, /kill|force-quit/iu);
});

// H5 (2026-09-08): every live gate says so while it runs, and doctor reads it.
test('every live gate marks itself in flight, and doctor reports it instead of a PROBLEM', async () => {
  for (const [name, gate] of [
    ['harness/live/semantics-gate.mjs', 'test:live:semantics'],
    ['harness/live/acceptance-gate.mjs', 'test:live:acceptance'],
    ['harness/live/hardening-gate.mjs', 'test:live'],
  ]) {
    const source = await readFile(name, 'utf8');
    assert.match(source, new RegExp(`whileGateInFlight\\('${gate.replace(/:/gu, ':')}'`, 'u'), name);
  }
  const doctor = await readFile('harness/live/doctor.mjs', 'utf8');
  assert.match(doctor, /GATE IN PROGRESS/u);
  assert.match(doctor, /DOCTOR_INDETERMINATE_EXIT_CODE = 3/u);
  // The in-flight branch returns before any PROBLEM line can be written.
  const inFlight = doctor.indexOf('if (report.gateInFlight) {');
  const problem = doctor.indexOf("lines.push(`PROBLEM:");
  assert.ok(inFlight > 0 && problem > inFlight, 'in-flight must be decided before PROBLEM');
});
