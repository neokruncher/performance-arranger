import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile, realpath } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import {
  REPO_ROOT,
  TEST_SET,
  TEST_SET_SHA256,
} from './config.mjs';
import { liveIsRunning, maxIsRunning } from './process.mjs';
import { arrangerStagingPaths, resolveUserLibrary } from './user-library.mjs';
import {
  BRIDGE_BUILD,
  SERVER_BUILD,
  SHELL_BUILD,
} from './shell-runtime.mjs';

const execFileAsync = promisify(execFile);
// live-version-pin: historical artifact filename from the M0A proof
const PROOF_FILE = path.join(REPO_ROOT, 'harness', 'fixtures', 'm0a-live12.4.3-proof.json');
const PLATFORM_FILE = path.join(
  REPO_ROOT,
  'harness',
  'fixtures',
  // live-version-pin: historical artifact filename from the M0A probe
  'platform-probe-live12.4.3.json',
);
const CAPABILITIES_FILE = path.join(REPO_ROOT, 'docs', 'platform-capabilities.md');
// PFR housekeeping (2026-09-09): the staging paths come from the resolved
// User Library, never a hard-coded one - the Music path this file named was
// retired on 2026-09-02 and the sweep found the suite looking in an empty room.
async function stagingPaths() {
  return arrangerStagingPaths(await resolveUserLibrary());
}
// The M0A platform proof was recorded against the fixture as it then was.
const M0A_PROOF_FIXTURE_SHA256 = '29d88d4595ef34302be19b3475f6d962b4bb38d29c0962de95bdf83e477d2e6b';

async function sha256(file) {
  return createHash('sha256').update(await readFile(file)).digest('hex');
}

async function readJson(file) {
  return JSON.parse(await readFile(file, 'utf8'));
}

async function assertCanonicalFixture() {
  assert.equal(await sha256(TEST_SET), TEST_SET_SHA256, 'canonical fixture hash changed');
}

async function installAndVerifyStaging() {
  if (await liveIsRunning()) throw new Error('BLOCKED: Live must be stopped before staging refresh');
  if (await maxIsRunning()) throw new Error('BLOCKED: Max must be stopped before staging refresh');
  await execFileAsync('sh', [path.join(REPO_ROOT, 'tools', 'install-device.sh')]);
  await execFileAsync('sh', [path.join(REPO_ROOT, 'tools', 'install-observer.sh')]);
  const staging = await stagingPaths();
  assert.equal(
    await realpath(staging.observer),
    path.join(REPO_ROOT, 'harness', 'observer', 'ArrangerObserver'),
  );
  assert.equal(await sha256(staging.device), await sha256(path.join(REPO_ROOT, 'device', 'Arranger.amxd')));
  // PFR housekeeping (2026-09-09): install-device.sh stages the current
  // bundle, not the M0A artifact this once compared against.
  assert.equal(
    await sha256(staging.runtime),
    await sha256(path.join(REPO_ROOT, 'device', 'build', 'arranger.bundle.mjs')),
  );
  assert.equal(
    await sha256(staging.bridge),
    await sha256(path.join(REPO_ROOT, 'device', 'src', 'lom-bridge', 'spike-v8.js')),
  );
}

function assertPlatformProof(platform) {
  assert.equal(platform.observerBuild, 'm0a-observer-15');
  // live-version-pin: the M0A platform probe file was recorded on Live 12.4.3
  assert.equal(platform.liveVersion, '12.4.3');
  assert.equal(platform.recording.concurrentArm, true);
  assert.deepEqual(
    platform.recording.meters.map((meter) => [
      meter.numerator,
      meter.denominator,
      meter.requestedBeats,
      meter.observedBeats,
    ]),
    [
      [7, 8, 3.5, [3.5, 3.5]],
      [5, 4, 5, [5, 5]],
      [4, 4, 4, [4, 4]],
    ],
  );
  assert.equal(platform.immediateStop.selectedOperation, 'Track.stop_all_clips(False)');
  assert.equal(platform.topology.selected, 'flat-named');
  assert.equal(platform.cleanup.fixtureSha256, M0A_PROOF_FIXTURE_SHA256);
}

async function assertVersionedProof(proof) {
  assert.equal(proof.schemaVersion, 1);
  // live-version-pin: the M0A proof file was recorded on Live 12.4.3
  assert.equal(proof.liveVersion, '12.4.3');
  assert.equal(proof.maxVersion, '9.1.4');
  assert.equal(proof.observerBuild, 'm0a-observer-15');
  // PFR housekeeping (2026-09-09): the proof is a record of the M0A builds it
  // was made with, not a pin on today's; the current builds are proved by the
  // cold-load and the semantics gate.
  assert.equal(proof.shell.shellBuild, 'm0a-shell-8');
  assert.equal(proof.shell.serverBuild, 'm0a-server-2');
  assert.equal(proof.shell.bridgeBuild, 'm0a-v8-bridge-4');
  assert.equal(proof.shell.coldLoads.length, 2);
  assert.equal(proof.shell.coldLoads.every((load) => load.runtimeProbePassed), true);
  assert.equal(proof.shell.coldLoads.every((load) => load.explicitShutdownPassed), true);
  assert.equal(proof.shell.coldLoads.some((load) => load.liveAndMaxInitiallyStopped), true);
  assert.equal(proof.shell.embeddedDependencyProof.looseRuntimeFilesRemoved, true);
  assert.equal(proof.shell.embeddedDependencyProof.runtimeProbePassed, true);

  // The proof records the M0A container's size and hash; today's container is
  // a different build and is hash-bound by the gates instead. What still has
  // to hold on the current frozen device is that it names the current builds
  // and keeps the shutdown wiring the M0A proof established.
  assert.match(proof.shell.sha256, /^[0-9a-f]{64}$/u);
  assert.ok(proof.shell.sizeBytes > 0);
  const devicePath = path.join(REPO_ROOT, 'device', 'Arranger.amxd');
  const device = await readFile(devicePath);
  for (const marker of [
    SHELL_BUILD,
    SERVER_BUILD,
    BRIDGE_BUILD,
    'shutdown_bridge',
    'stop_node_script',
    'script stop',
  ]) {
    assert.equal(device.includes(Buffer.from(marker)), true, `frozen AMXD is missing ${marker}`);
  }

  // The proof's plan bytes are what M0A round-tripped, not today's probe plan.
  assert.ok(proof.persistence.planBytes.length > 0);
  assert.equal(Buffer.from(proof.persistence.planBytes).toString('utf8'), proof.persistence.planUtf8);
  assert.equal(proof.persistence.savedBlobReadbackExact, true);
  assert.equal(proof.persistence.reopenReadbackExact, true);
  assert.equal(proof.quitSave.status, 'human-gated');
  assert.equal(proof.quitSave.explicitRuntimeShutdown, 'supported');
  assert.equal(proof.quitSave.automatedLiveQuitAfterArrangerLoad, 'unsupported');

  const capabilities = await readFile(CAPABILITIES_FILE, 'utf8');
  assert.match(capabilities, /\| Guarded native-menu quit after Arranger load \| supported \|/u);
}

async function main() {
  await assertCanonicalFixture();
  if (await liveIsRunning()) throw new Error('BLOCKED: Live must be stopped before the M0A gate');
  if (await maxIsRunning()) {
    throw new Error('BLOCKED: stale Live 12 Max helper is running; stop it before the M0A gate');
  }
  await installAndVerifyStaging();
  const [platform, proof] = await Promise.all([readJson(PLATFORM_FILE), readJson(PROOF_FILE)]);
  assertPlatformProof(platform);
  await assertVersionedProof(proof);
  process.stdout.write(`${JSON.stringify({
    ok: true,
    mode: 'versioned-live-evidence',
    liveVersion: proof.liveVersion,
    maxVersion: proof.maxVersion,
    observerBuild: proof.observerBuild,
    shellBuild: proof.shell.shellBuild,
    serverBuild: proof.shell.serverBuild,
    bridgeBuild: proof.shell.bridgeBuild,
    coldLoads: proof.shell.coldLoads.length,
    persistenceBytes: proof.persistence.planBytes.length,
    quitSave: proof.quitSave.status,
    fixtureSha256: TEST_SET_SHA256,
  }, null, 2)}\n`);
}

try {
  await main();
} catch (error) {
  process.stderr.write(`${error.stack ?? error.message}\n`);
  process.exitCode = 2;
}
