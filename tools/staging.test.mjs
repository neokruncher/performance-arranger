import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  refreshAuthorizedLooseStaging,
  stageAuthorized,
  STAGING_MODES,
  withAuthorizedStaging,
} from '../harness/live/staging.mjs';

async function fixture() {
  const repoRoot = await mkdtemp(path.join(tmpdir(), 'arranger-staging-repo-'));
  const userLibrary = path.join(repoRoot, 'library');
  const staging = path.join(userLibrary, 'Max for Live Devices', 'Arranger');
  const files = {
    productionDevice: path.join(repoRoot, 'device', 'Arranger.amxd'),
    testDevice: path.join(repoRoot, 'device', 'build', 'Arranger-test.amxd'),
    productionRuntime: path.join(repoRoot, 'device', 'build', 'arranger.bundle.mjs'),
    testRuntime: path.join(repoRoot, 'device', 'build', 'arranger.test.bundle.mjs'),
    previousRuntime: path.join(repoRoot, 'previous-runtime.mjs'),
    previousBridge: path.join(repoRoot, 'previous-bridge.js'),
    bridge: path.join(repoRoot, 'device', 'src', 'lom-bridge', 'spike-v8.js'),
    stagedDevice: path.join(staging, 'Arranger.amxd'),
    stagedRuntime: path.join(staging, 'src', 'server-runtime.mjs'),
    stagedBridge: path.join(staging, 'src', 'lom-bridge', 'spike-v8.js'),
  };
  await Promise.all([
    mkdir(path.dirname(files.productionDevice), { recursive: true }),
    mkdir(path.dirname(files.productionRuntime), { recursive: true }),
    mkdir(path.dirname(files.bridge), { recursive: true }),
    mkdir(path.dirname(files.stagedRuntime), { recursive: true }),
    mkdir(path.dirname(files.stagedBridge), { recursive: true }),
  ]);
  const contents = {
    productionDevice: 'production device\nprevious production runtime\nprevious production bridge',
    testDevice: 'frozen test device',
    productionRuntime: 'production runtime',
    testRuntime: 'test runtime with /cmd',
    bridge: 'production bridge',
    previousRuntime: 'previous production runtime',
    previousBridge: 'previous production bridge',
  };
  await Promise.all(Object.entries(contents).map(([key, value]) => writeFile(files[key], value)));
  await Promise.all([
    writeFile(files.stagedDevice, contents.productionDevice),
    writeFile(files.stagedRuntime, contents.productionRuntime),
    writeFile(files.stagedBridge, contents.bridge),
  ]);
  return { repoRoot, userLibrary, files, contents };
}

const authorized = async (expectedSetPath) => ({
  authorized: expectedSetPath === '/allowed/test.als',
  reasons: ['wrong Set'],
});

test('explicit development modes select version-matched frozen fallback artifacts', async () => {
  const setup = await fixture();
  for (const [mode, expectedDevice, expectedRuntime] of [
    [
      STAGING_MODES.DEVELOPMENT_TEST,
      setup.contents.testDevice,
      setup.contents.testRuntime,
    ],
    [
      STAGING_MODES.DEVELOPMENT_PRODUCTION,
      setup.contents.productionDevice,
      setup.contents.productionRuntime,
    ],
  ]) {
    const transaction = await stageAuthorized({
      mode,
      expectedSetPath: '/allowed/test.als',
      repoRoot: setup.repoRoot,
      userLibrary: setup.userLibrary,
      preflight: authorized,
    });
    assert.equal(await readFile(setup.files.stagedDevice, 'utf8'), expectedDevice);
    assert.equal(await readFile(setup.files.stagedRuntime, 'utf8'), expectedRuntime);
    assert.equal(await readFile(setup.files.stagedBridge, 'utf8'), setup.contents.bridge);
    assert.equal(await transaction.restoreProduction(), true);
    assert.equal(await readFile(setup.files.stagedDevice, 'utf8'), setup.contents.productionDevice);
    assert.equal(await readFile(setup.files.stagedRuntime, 'utf8'), setup.contents.productionRuntime);
  }
});

test('release mode stages and restores byte-identical production artifacts', async () => {
  const setup = await fixture();
  const transaction = await stageAuthorized({
    mode: STAGING_MODES.RELEASE,
    expectedSetPath: '/allowed/test.als',
    repoRoot: setup.repoRoot,
    userLibrary: setup.userLibrary,
    preflight: authorized,
  });
  assert.equal(await readFile(setup.files.stagedDevice, 'utf8'), setup.contents.productionDevice);
  assert.equal(await transaction.restoreProduction(), true);
});

test('the production cold-load selects the audited file and restores the old installation after a failure', async () => {
  const setup = await fixture();
  const file = path.join(setup.repoRoot, 'candidate.amxd');
  const candidate = await readFile(new URL('../device/Arranger.amxd', import.meta.url));
  await writeFile(file, candidate);
  const options = {
    mode: STAGING_MODES.DEVELOPMENT_PRODUCTION, expectedSetPath: '/allowed/test.als',
    repoRoot: setup.repoRoot, userLibrary: setup.userLibrary, preflight: authorized,
    productionCandidate: { file, sha256: createHash('sha256').update(candidate).digest('hex') },
  };
  await assert.rejects(withAuthorizedStaging(options, async ({ staging }) => {
    assert.ok(candidate.equals(await readFile(staging.device)));
    assert.equal(await readFile(staging.runtime, 'utf8'), setup.contents.productionRuntime);
    assert.equal(await readFile(staging.bridge, 'utf8'), setup.contents.bridge);
    throw new Error('cold-load failed');
  }), /cold-load failed/u);
  await writeFile(file, 'changed after audit');
  await assert.rejects(stageAuthorized(options), /production cold-load/u);
  assert.equal(await readFile(setup.files.stagedDevice, 'utf8'), setup.contents.productionDevice);
});

test('authorized loose refresh accepts only bytes embedded in frozen production', async () => {
  const setup = await fixture();
  await writeFile(setup.files.stagedRuntime, setup.contents.previousRuntime);
  await writeFile(setup.files.stagedBridge, setup.contents.previousBridge);
  const result = await refreshAuthorizedLooseStaging({
    expectedSetPath: '/allowed/test.als',
    repoRoot: setup.repoRoot,
    userLibrary: setup.userLibrary,
    preflight: authorized,
  });
  assert.deepEqual(result.changed, ['runtime', 'bridge']);
  assert.equal(await readFile(setup.files.stagedRuntime, 'utf8'), setup.contents.productionRuntime);
  assert.equal(await readFile(setup.files.stagedBridge, 'utf8'), setup.contents.bridge);

  const dirty = await fixture();
  await writeFile(dirty.files.stagedBridge, 'unexpected bridge bytes');
  await assert.rejects(refreshAuthorizedLooseStaging({
    expectedSetPath: '/allowed/test.als',
    repoRoot: dirty.repoRoot,
    userLibrary: dirty.userLibrary,
    preflight: authorized,
  }), /match neither current source nor frozen production/u);
});

test('explicit recovery trusts current loose bytes only when the matching production device embeds them', async () => {
  const setup = await fixture();
  const currentFrozen = [
    'production device',
    setup.contents.productionRuntime,
    setup.contents.bridge,
  ].join('\n');
  await Promise.all([
    writeFile(setup.files.productionDevice, currentFrozen),
    writeFile(setup.files.stagedDevice, currentFrozen),
    writeFile(setup.files.stagedRuntime, 'unrecognized stale runtime'),
  ]);

  await assert.rejects(refreshAuthorizedLooseStaging({
    expectedSetPath: '/allowed/test.als',
    repoRoot: setup.repoRoot,
    userLibrary: setup.userLibrary,
    preflight: authorized,
  }), /match neither current source nor frozen production/u);

  const recovered = await refreshAuthorizedLooseStaging({
    expectedSetPath: '/allowed/test.als',
    repoRoot: setup.repoRoot,
    userLibrary: setup.userLibrary,
    preflight: authorized,
    recoverLooseFromEmbeddedProduction: true,
  });
  assert.deepEqual(recovered.changed, ['runtime']);
  assert.deepEqual(recovered.recovered, ['runtime']);
  assert.equal(await readFile(setup.files.stagedRuntime, 'utf8'), setup.contents.productionRuntime);

  const notEmbedded = await fixture();
  await Promise.all([
    writeFile(notEmbedded.files.productionDevice, 'legacy frozen device\nlegacy payload'),
    writeFile(notEmbedded.files.stagedDevice, 'legacy frozen device\nlegacy payload'),
    writeFile(notEmbedded.files.stagedRuntime, 'unrecognized stale runtime'),
  ]);
  await assert.rejects(refreshAuthorizedLooseStaging({
    expectedSetPath: '/allowed/test.als',
    repoRoot: notEmbedded.repoRoot,
    userLibrary: notEmbedded.userLibrary,
    preflight: authorized,
    recoverLooseFromEmbeddedProduction: true,
  }), /match neither current source nor frozen production/u);
});

test('staging fails closed on authorization, dirty production bytes, and symlinks', async () => {
  const denied = await fixture();
  await assert.rejects(stageAuthorized({
    mode: STAGING_MODES.DEVELOPMENT_TEST,
    expectedSetPath: '/wrong.als',
    repoRoot: denied.repoRoot,
    userLibrary: denied.userLibrary,
    preflight: authorized,
  }), /BLOCKED: wrong Set/u);

  const dirty = await fixture();
  await writeFile(dirty.files.stagedRuntime, 'unexpected bytes');
  await assert.rejects(stageAuthorized({
    mode: STAGING_MODES.DEVELOPMENT_TEST,
    expectedSetPath: '/allowed/test.als',
    repoRoot: dirty.repoRoot,
    userLibrary: dirty.userLibrary,
    preflight: authorized,
  }), /runtime staging bytes do not match production/u);

  const linked = await fixture();
  const target = path.join(linked.repoRoot, 'linked-runtime');
  await writeFile(target, linked.contents.productionRuntime);
  await writeFile(linked.files.stagedRuntime, 'remove-before-link');
  const { unlink } = await import('node:fs/promises');
  await unlink(linked.files.stagedRuntime);
  await symlink(target, linked.files.stagedRuntime);
  await assert.rejects(stageAuthorized({
    mode: STAGING_MODES.DEVELOPMENT_TEST,
    expectedSetPath: '/allowed/test.als',
    repoRoot: linked.repoRoot,
    userLibrary: linked.userLibrary,
    preflight: authorized,
  }), /runtime staging target is not a regular file/u);
});

test('unsupported unfrozen marker staging fails closed without changing production', async () => {
  const setup = await fixture();
  const candidateDirectory = path.join(setup.repoRoot, 'harness', 'out', 'markers');
  await mkdir(candidateDirectory, { recursive: true });
  await writeFile(path.join(candidateDirectory, 'server-runtime.mjs'), 'runtime marker c0a');
  await writeFile(path.join(candidateDirectory, 'spike-v8.js'), 'bridge marker c0a');
  await assert.rejects(stageAuthorized({
    mode: STAGING_MODES.DEVELOPMENT_TEST,
    expectedSetPath: '/allowed/test.als',
    repoRoot: setup.repoRoot,
    userLibrary: setup.userLibrary,
    candidateDirectory,
    preflight: authorized,
  }), /unfrozen development loader is unsupported/u);
  assert.equal(await readFile(setup.files.stagedDevice, 'utf8'), setup.contents.productionDevice);
  assert.equal(await readFile(setup.files.stagedRuntime, 'utf8'), setup.contents.productionRuntime);
  assert.equal(await readFile(setup.files.stagedBridge, 'utf8'), setup.contents.bridge);
});

// Regression: a DEVELOPMENT_TEST staging that dies before its restore leaves the
// TEST device installed and the rig playing the harness build. That used to
// surface only as the generic "staging bytes do not match production", which is
// indistinguishable from an ordinary source change — so one sat unnoticed in
// The maintainer's real User Library on 2026-09-02. Name it.
test('an orphaned TEST device is reported as itself, not as generic drift', async () => {
  const orphaned = await fixture();
  await writeFile(orphaned.files.stagedDevice, 'frozen test device');
  await assert.rejects(stageAuthorized({
    mode: STAGING_MODES.DEVELOPMENT_TEST,
    expectedSetPath: '/allowed/test.als',
    repoRoot: orphaned.repoRoot,
    userLibrary: orphaned.userLibrary,
    preflight: authorized,
  }), /installed Arranger is the TEST device/u);

  const viaRefresh = await fixture();
  await writeFile(viaRefresh.files.stagedDevice, 'frozen test device');
  await assert.rejects(refreshAuthorizedLooseStaging({
    expectedSetPath: '/allowed/test.als',
    repoRoot: viaRefresh.repoRoot,
    userLibrary: viaRefresh.userLibrary,
    preflight: authorized,
  }), /installed Arranger is the TEST device/u);
});
