import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { gunzipSync } from 'node:zlib';
import { templateStarterShow } from '../../core/fixtures/starter-template.js';
import { serializePlan } from '../../core/model/normalize.js';
import { migratePlan, resolveActiveSet } from '../../core/model/sets.js';
import { decodePlanBlob } from '../../device/src/plan-blob.mjs';
import { readDeviceBinding } from '../../tools/device-binding.mjs';
import { buildTestCandidate, digest, inspectSourceCandidate, readTestSource } from '../../tools/device-source-candidate.mjs';
import { withCaffeinate } from './caffeinate-guard.mjs';
import { LIVE_APP, MAX_APP, PERSISTENCE_TEST_SET, REPO_ROOT, TEST_SET, TEST_SET_SHA256 } from './config.mjs';
import { addSourceWitness, newChallenge, writeNativeSource } from './device-source-proof.mjs';
import { installedHashes, prepareInstalledStaging, withSourceGate } from './device-source-staging.mjs';
import { launchTestSet } from './launch-test-set.mjs';
import { createFreshPersistenceCopy, loadArranger, releaseArrangerAndReset, sendCommand, waitReady } from './live.mjs';
import { getLivePreflight, waitForSettledHeartbeat } from './preflight.mjs';
import { assertScreenUnlocked, liveIsRunning, maxIsRunning } from './process.mjs';
import { quitLiveForTesting, quitVerifiedLive } from './quit-live.mjs';
import { RealLiveAdapter } from './real-live-adapter.mjs';
import { requestRuntime, shutdownShellRuntime, waitForHealthyRuntime, waitForRuntimeHandoff } from './shell-runtime.mjs';
import { savePersistenceScratchSet } from './save-scratch-set.mjs';
import { extractPlanBlobBytes } from './template-lib.mjs';
import { STAGING_MODES, withAuthorizedStaging } from './staging.mjs';

const execute = promisify(execFile);
const note = (message) => console.error(`[${new Date().toISOString()}] ${message}`);
async function checkLoadedSource({ expectedSetPath, notBeforeUnixMs, candidate, witness, changed }) {
  note('Waiting for a fresh Arranger runtime and bridge');
  const record = await waitForRuntimeHandoff({ notBeforeUnixMs, timeoutMs: 120_000 });
  const state = await waitForHealthyRuntime(record);
  assert.equal(state.harnessCommands, true);
  const provenance = await requestRuntime(record, { route: '/provenance' });
  assert.equal(provenance.status, 200);
  assert.equal(provenance.body.sha256, candidate.runtime.sha256, 'Live ran a different Node bundle');
  const modulePath = provenance.body.module;
  assert.ok(path.isAbsolute(modulePath) && modulePath.split(path.sep).includes('mxt'), 'runtime is outside Max’s extraction directory');
  assert.equal(path.basename(modulePath), candidate.runtime.name);
  note('Comparing bridge transport and the device parameter with the independent observer');
  const adapter = new RealLiveAdapter(record);
  const transport = await adapter.getTransport();
  let parameter;
  const deadline = Date.now() + 5_000;
  do {
    const dump = await sendCommand('dump', {}, expectedSetPath);
    assert.equal(dump.setPath, expectedSetPath);
    assert.equal(dump.song.tempo, transport.tempo, 'bridge and observer disagree on actual tempo');
    const track = dump.song.tracks.find(({ name }) => name === 'ARR-Control');
    const device = track?.devices.find(({ name }) => name === 'Arranger');
    assert.ok(device, 'observer did not see the loaded Arranger');
    parameter = device.parameters.find(({ name }) => name === witness.name);
    if (!changed || parameter?.value === witness.value) break;
    await delay(100);
  } while (Date.now() < deadline);
  if (changed) assert.equal(parameter?.value, witness.value, 'the selected patch and both embedded scripts must drive the parameter');
  else if (witness.structural) assert.equal(parameter, undefined, 'native challenge parameter already present on control');
  else assert.equal(parameter?.value, 0, 'Monitor must start at Off on the control');
  return {
    record,
    evidence: {
      deviceSha256: candidate.sha256, runtimeSha256: provenance.body.sha256,
      modulePath, bridgeSha256InDevice: candidate.bridge.sha256, tempo: transport.tempo,
      parameter: parameter ? { name: parameter.name, value: parameter.value } : null,
    },
  };
}

async function launchScratch() {
  const ready = await launchTestSet(PERSISTENCE_TEST_SET);
  await waitForSettledHeartbeat({ preflight: () => getLivePreflight(PERSISTENCE_TEST_SET) });
  note(`Live ${ready.liveVersion} authorized the persistence scratch Set`);
  return ready;
}

async function quitScratch(build, verifiedSetHash) {
  if (!(await liveIsRunning())) return;
  await releaseArrangerAndReset(PERSISTENCE_TEST_SET);
  await quitVerifiedLive({
    expectedLoadedBuild: build, expectedSetPath: PERSISTENCE_TEST_SET,
    discardVerifiedScratchSha256: verifiedSetHash,
  });
  assert.equal(await liveIsRunning(), false);
  assert.equal(await maxIsRunning(), false);
}

async function verifyPlan(record, plan) {
  const expected = serializePlan(plan);
  const deadline = Date.now() + 15_000;
  do {
    const response = await requestRuntime(record, { route: '/plan' });
    assert.equal(response.status, 200);
    if (response.body.plan && serializePlan(response.body.plan) === expected) return;
    await delay(150);
  } while (Date.now() < deadline);
  assert.fail('runtime did not report the exact saved show');
}

async function runRevision({ bytes, stage, witness, changed, ready, session, afterControl }) {
  const setPath = PERSISTENCE_TEST_SET;
  const label = changed ? 'B' : 'A';
  await writeFile(stage.selected, bytes);
  const candidate = readDeviceBinding(bytes);
  return withAuthorizedStaging({
    mode: STAGING_MODES.DEVELOPMENT_TEST, expectedSetPath: setPath, repoRoot: stage.root, preflight: waitReady,
  }, async (transaction) => {
    assert.equal(transaction.hashes.device, candidate.sha256);
    const started = Date.now();
    let primary;
    try {
      note(`Loading revision ${label} through Live’s browser`);
      await loadArranger(setPath);
      const check = { expectedSetPath: setPath, candidate, witness, changed };
      const { record, evidence } = await checkLoadedSource({ ...check, notBeforeUnixMs: started });
      evidence.loadAndReadbackMs = Date.now() - started;
      note(`Revision ${label} read back ${witness.name}: ${evidence.parameter?.value ?? 'absent'}`);
      if (!changed) {
        if (afterControl) await afterControl(evidence);
        return evidence;
      }

      const plan = templateStarterShow();
      plan.name = `Source proof ${witness.nonce}`;
      const written = await requestRuntime(record, { method: 'PUT', route: '/plan', body: plan, timeoutMs: 30_000 });
      assert.equal(written.status, 200, 'scratch runtime refused the source proof show');
      await verifyPlan(record, plan);
      note('Saving the disposable Live Project using the native File menu');
      await savePersistenceScratchSet({ expectedLoadedBuild: ready.heartbeatBuild, expectedSetPath: setPath });
      const bytesOnDisk = await readFile(setPath);
      session.diskHash = digest(bytesOnDisk);
      const blob = extractPlanBlobBytes(gunzipSync(bytesOnDisk).toString('utf8'));
      assert.ok(blob, 'no Arranger show blob in the saved Set');
      const decoded = migratePlan(decodePlanBlob(blob));
      assert.ok(decoded.ok);
      assert.equal(serializePlan(resolveActiveSet(decoded.plan)), serializePlan(plan), 'saved Set blob differs');
      evidence.savedSetSha256 = session.diskHash;
      evidence.planSha256 = digest(serializePlan(plan));
      note('Cold restarting Live with the saved Set and staged revision B');
      await quitScratch(ready.heartbeatBuild, session.diskHash);
      const reopenedAt = Date.now();
      const reopened = await launchScratch();
      assert.equal(reopened.heartbeatBuild, ready.heartbeatBuild);
      const cold = await checkLoadedSource({ ...check, notBeforeUnixMs: reopenedAt });
      await verifyPlan(cold.record, plan);
      evidence.cold = cold.evidence;
      return evidence;
    } catch (error) {
      primary = error;
      note(`Revision ${label}: ${error.message}`);
      throw error;
    } finally {
      try {
        if (changed) await quitScratch(ready.heartbeatBuild, session.diskHash);
        else await releaseArrangerAndReset(setPath);
      } catch (cleanup) {
        if (primary) throw new AggregateError([primary, cleanup], `${primary.message}; cleanup: ${cleanup.message}`);
        throw cleanup;
      }
    }
  });
}

async function run() {
  const [mode, challengeFile, captureFile, ...extra] = process.argv.slice(2);
  if (mode === '--editor-preflight' && process.argv.length === 3) {
    await assertScreenUnlocked('the native Max editor');
    const status = await getLivePreflight(PERSISTENCE_TEST_SET);
    assert.ok(status.authorized, status.reasons.join(', '));
    return { authorized: true };
  }
  const nativeCapture = mode === '--audit-native' || mode === '--prove-native';
  const freezeCurrent = mode === '--freeze-current';
  const attemptNative = mode === '--try-native' || freezeCurrent;
  assert.ok(extra.length === 0 && (nativeCapture ? challengeFile && captureFile
    : [undefined, '--build-only', '--prepare-native', '--try-native', '--freeze-current'].includes(mode) && !challengeFile && !captureFile),
  'usage: device-source.mjs [--build-only | --prepare-native | --try-native | --freeze-current | --audit-native CHALLENGE AMXD | --prove-native CHALLENGE AMXD]');
  if (!['--build-only', '--prepare-native', '--audit-native'].includes(mode)) {
    await assertScreenUnlocked('the Arranger source test in Live');
  }
  const out = path.join(REPO_ROOT, 'harness/out');
  await mkdir(out, { recursive: true });
  const dir = await mkdtemp(path.join(out, 'device-source-'));
  const started = Date.now();
  const source = await readTestSource(path.join(dir, 'build'));
  const challenge = nativeCapture ? JSON.parse(await readFile(challengeFile, 'utf8')) : newChallenge();
  if (mode === '--prepare-native') return writeNativeSource(path.join(dir, 'native'), source, challenge);
  const modified = freezeCurrent ? source : addSourceWitness(source, challenge, { structural: nativeCapture || attemptNative });
  let changed;
  if (nativeCapture) {
    const audit = inspectSourceCandidate(await readFile(captureFile), modified);
    assert.ok(!audit.issues.length, `native capture rejected: ${audit.issues.join('; ')}`);
    changed = audit.normalized;
    if (mode === '--audit-native') return { ok: true, captureFile, normalizedSha256: digest(changed) };
  }
  // A native trial can change features outside the repacker's remit. Its A
  // is the tracked pre-edit test freeze. Ordinary development builds A fresh.
  const control = (nativeCapture || attemptNative) ? await readFile(path.join(REPO_ROOT, 'device/build/Arranger-test.amxd'))
    : await buildTestCandidate(source);
  const controlFile = path.join(dir, 'Arranger-test.amxd');
  await writeFile(controlFile, control);
  const report = { controlFile, buildMs: Date.now() - started, controlSha256: digest(control) };
  if (mode === '--build-only') return report;
  let nativeInputs;
  if (attemptNative) {
    nativeInputs = await writeNativeSource(path.join(dir, 'native'), source, freezeCurrent ? undefined : challenge);
    await execute('swiftc', [path.join(REPO_ROOT, 'harness/live/native-source-freeze.swift'), '-o', path.join(dir, 'native-freeze')]);
  } else changed ??= await buildTestCandidate(modified);
  const expected = freezeCurrent ? { name: 'Monitor', value: 0, nonce: challenge.nonce, structural: false } : modified.witness;
  const stage = await prepareInstalledStaging(dir, source.runtime);
  assert.equal(digest(await readFile(TEST_SET)), TEST_SET_SHA256);
  return withSourceGate(out, async () => {
    if (await liveIsRunning()) await quitLiveForTesting({ reason: 'starting the source build proof' });
    assert.equal(await maxIsRunning(), false, 'a previous Max editor is open');
    const project = path.dirname(PERSISTENCE_TEST_SET);
    const previous = path.join(dir, 'previous-scratch');
    let held = false;
    let ready;
    let scratchOwned = false;
    const session = { diskHash: TEST_SET_SHA256 };
    try {
      try {
        await rename(project, previous);
        held = true;
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
      scratchOwned = true;
      await createFreshPersistenceCopy();
      report.fixtureSha256 = digest(await readFile(PERSISTENCE_TEST_SET));
      assert.equal(report.fixtureSha256, TEST_SET_SHA256);
      note(`Booting a byte-identical copy of the real harness Set; evidence in ${dir}`);
      ready = await launchScratch();
      report.liveVersion = ready.liveVersion;
      report.observerBuild = ready.heartbeatBuild;
      report.bundledMax = (await execute('/usr/libexec/PlistBuddy', ['-c', 'Print :CFBundleShortVersionString',
        path.join(MAX_APP, 'Contents/Info.plist')])).stdout.trim();
      report.witness = expected;
      async function captureFromMax(controlEvidence) {
        report.control = controlEvidence;
        assert.match(report.bundledMax, /^9\.1\.5(?: |$)/u, 'native toolbar calibration is for Max 9.1.5');
        await shutdownShellRuntime();
        const dump = await sendCommand('dump', {}, PERSISTENCE_TEST_SET);
        assert.equal(dump.song.isPlaying, false);
        note('Opening the Live-owned Max editor for the native freeze');
        let editorError;
        try {
          await execute(path.join(dir, 'native-freeze'), [LIVE_APP, MAX_APP, nativeInputs.sourceFile, stage.paths.device, process.execPath, process.argv[1]],
            { timeout: 150_000 });
        } catch (error) { editorError = error.stderr?.trim() || error.message; }
        const bytes = await readFile(stage.paths.device);
        await writeFile(path.join(dir, 'native-capture.amxd'), bytes);
        const audit = inspectSourceCandidate(bytes, modified);
        const fileSha256 = digest(bytes);
        report.native = { ...nativeInputs, editorError, fileSha256, changedFromControl: fileSha256 !== report.controlSha256, issues: audit.issues };
        assert.ok(!editorError && !audit.issues.length,
          [editorError, ...audit.issues].filter(Boolean).join('; '));
        changed = audit.normalized;
        if (freezeCurrent) {
          report.builtFile = path.join(dir, 'Arranger-current-test.amxd');
          await writeFile(report.builtFile, changed);
        }
      }
      report.control = await runRevision({
        bytes: control, stage, witness: expected, changed: false, ready, session,
        afterControl: attemptNative ? captureFromMax : undefined,
      });
      const heldSources = [];
      try {
        // Max just opened these files in the editor. Take both names out of
        // reach until the saved Set and its device have survived a cold launch.
        if (attemptNative) {
          const binding = readDeviceBinding(changed);
          for (const { name } of [binding.runtime, binding.bridge]) {
            const file = path.join(path.dirname(nativeInputs.sourceFile), name);
            await rename(file, file + '.held');
            heldSources.push(file);
          }
          report.heldNativeDependencies = heldSources.map((file) => path.basename(file));
        }
        report.changed = await runRevision({ bytes: changed, stage, witness: expected, changed: true, ready, session });
      } finally {
        for (const file of heldSources) await rename(file + '.held', file);
      }
    } catch (error) {
      report.failure = error.message;
      note(error.message);
      throw error;
    } finally {
      let cleanupError;
      try {
        if (scratchOwned && await liveIsRunning()) {
          const preflight = await waitReady(PERSISTENCE_TEST_SET);
          await quitScratch(preflight.heartbeatBuild, session.diskHash);
        }
      } catch (error) { cleanupError = error; }
      try {
        report.liveStopped = !(await liveIsRunning());
        report.maxStopped = !(await maxIsRunning());
        if (scratchOwned && report.liveStopped && report.maxStopped) {
          try { await rename(project, path.join(dir, path.basename(project))); }
          catch (error) { if (error.code !== 'ENOENT') throw error; }
          if (held) await rename(previous, project);
        }
        report.original = stage.before;
        report.restored = await installedHashes(stage.paths);
        assert.deepEqual(report.restored, stage.before);
        assert.equal(digest(await readFile(TEST_SET)), TEST_SET_SHA256);
        assert.ok(report.liveStopped && report.maxStopped, 'Live or Max is still running');
      } catch (error) {
        cleanupError = cleanupError ? new AggregateError([cleanupError, error], [cleanupError.message, error.message].join('; ')) : error;
      }
      if (cleanupError) report.cleanupFailure = cleanupError.message;
      report.ok = !report.failure && !cleanupError;
      report.elapsedMs = Date.now() - started;
      await writeFile(path.join(dir, 'result.json'), JSON.stringify(report, null, 2) + '\n');
      if (cleanupError) throw cleanupError;
    }
    return report;
  });
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try {
    const result = process.argv[2] === '--editor-preflight' ? await run() : await withCaffeinate('device-source', run);
    console.log(JSON.stringify(result, null, 2));
  } catch (error) {
    console.error(error.stack);
    process.exitCode = 1;
  }
}
