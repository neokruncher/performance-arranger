import { createHash } from 'node:crypto';
import {
  copyFile,
  lstat,
  readFile,
  rename,
  rm,
} from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { REPO_ROOT, TEST_SET } from './config.mjs';
import { getLivePreflight } from './preflight.mjs';
import { arrangerStagingPaths, resolveUserLibrary } from './user-library.mjs';

export const STAGING_MODES = Object.freeze({
  DEVELOPMENT_TEST: 'development-test',
  DEVELOPMENT_PRODUCTION: 'development-production',
  RELEASE: 'release',
});
export const UNFROZEN_DEVELOPMENT_LOADER = Object.freeze({
  status: 'unsupported',
  supported: false,
  reason: 'max-search-path-did-not-resolve-stable-relative-dependencies',
  // live-version-pin: the unsupported-loader finding was recorded on this exact Live/Max pair
  liveVersion: '12.4.5',
  maxVersion: '9.1.5',
});

const MODE_VALUES = new Set(Object.values(STAGING_MODES));
const STAGED_KEYS = Object.freeze(['device', 'runtime', 'bridge']);

async function assertRegularFile(file, label) {
  const metadata = await lstat(file);
  if (!metadata.isFile() || metadata.isSymbolicLink()) {
    throw new Error(`BLOCKED: ${label} is not a regular file: ${file}`);
  }
}

async function sha256(file) {
  return createHash('sha256').update(await readFile(file)).digest('hex');
}

function sourcePaths(repoRoot, mode) {
  const production = {
    device: path.join(repoRoot, 'device', 'Arranger.amxd'),
    runtime: path.join(repoRoot, 'device', 'build', 'arranger.bundle.mjs'),
    bridge: path.join(repoRoot, 'device', 'src', 'lom-bridge', 'spike-v8.js'),
  };
  if (mode !== STAGING_MODES.DEVELOPMENT_TEST) {
    return { production, selected: production };
  }

  const selected = {
    device: path.join(repoRoot, 'device', 'build', 'Arranger-test.amxd'),
    runtime: path.join(repoRoot, 'device', 'build', 'arranger.test.bundle.mjs'),
    bridge: production.bridge,
  };
  return { production, selected };
}

async function assertSameBytes(installed, source, label) {
  if (await sha256(installed) !== await sha256(source)) {
    throw new Error(`BLOCKED: ${label} staging bytes do not match production`);
  }
}

/**
 * Name the dangerous case instead of letting it read like ordinary drift.
 *
 * DEVELOPMENT_TEST staging swaps the TEST device into the User Library and
 * restores production in a `finally`. When a run dies before that restore, the
 * rig is left playing the harness build — and the only symptom was the generic
 * "device staging bytes do not match production", which is also what a normal
 * source change looks like. On 2026-09-02 a test AMXD sat installed in the maintainer's
 * real library undetected. If the installed device IS the test build, say so.
 */
async function assertNoOrphanedTestDevice(installedDevice, repoRoot) {
  const testDevice = sourcePaths(repoRoot, STAGING_MODES.DEVELOPMENT_TEST).selected.device;
  let testHash;
  try {
    testHash = await sha256(testDevice);
  } catch (error) {
    if (error?.code === 'ENOENT') return;
    throw error;
  }
  if (await sha256(installedDevice) !== testHash) return;
  throw new Error(
    'BLOCKED: the installed Arranger is the TEST device, not production. A '
    + 'DEVELOPMENT_TEST staging did not restore — the rig is loading the harness '
    + `build. Restore production over ${installedDevice} before doing anything else.`,
  );
}

async function atomicCopy(source, target) {
  await assertRegularFile(source, 'staging source');
  await assertRegularFile(target, 'staging target');
  const temporary = `${target}.arranger-${process.pid}.tmp`;
  try {
    await copyFile(source, temporary);
    await rename(temporary, target);
  } finally {
    await rm(temporary, { force: true });
  }
}

export async function stageAuthorized({
  mode,
  expectedSetPath = TEST_SET,
  repoRoot = REPO_ROOT,
  userLibrary,
  candidateDirectory,
  productionCandidate,
  preflight = getLivePreflight,
} = {}) {
  if (!MODE_VALUES.has(mode)) throw new Error(`BLOCKED: unknown staging mode: ${mode}`);
  if (candidateDirectory) {
    throw new Error(
      'BLOCKED: unfrozen development loader is unsupported; marker staging is disabled',
    );
  }
  const observer = await preflight(expectedSetPath);
  if (!observer.authorized) {
    throw new Error(`BLOCKED: ${(observer.reasons ?? ['observer authorization failed']).join('; ')}`);
  }

  const library = userLibrary ?? await resolveUserLibrary();
  const staging = arrangerStagingPaths(library);
  const sources = sourcePaths(path.resolve(repoRoot), mode);
  if (productionCandidate) {
    const { file, sha256: verifiedHash } = productionCandidate;
    await assertRegularFile(file, 'verified production cold-load candidate');
    const bytes = await readFile(file);
    if (mode !== STAGING_MODES.DEVELOPMENT_PRODUCTION || bytes.includes('/cmd')
        || createHash('sha256').update(bytes).digest('hex') !== verifiedHash) {
      throw new Error('BLOCKED: only a production device may be staged for a production cold-load');
    }
    // The old production files remain the restore sources. Keeping its loose
    // scripts in place also makes any fallback visible to the provenance check.
    sources.selected = { ...sources.production, device: file };
  }
  await Promise.all(STAGED_KEYS.flatMap((key) => [
    assertRegularFile(staging[key], `${key} staging target`),
    assertRegularFile(sources.production[key], `${key} production source`),
    assertRegularFile(sources.selected[key], `${key} selected source`),
  ]));

  await assertNoOrphanedTestDevice(staging.device, path.resolve(repoRoot));
  for (const key of STAGED_KEYS) {
    await assertSameBytes(staging[key], sources.production[key], key);
  }
  try {
    for (const key of STAGED_KEYS) await atomicCopy(sources.selected[key], staging[key]);
  } catch (error) {
    for (const key of STAGED_KEYS) await atomicCopy(sources.production[key], staging[key]);
    throw error;
  }

  let restored = false;
  return {
    mode,
    staging,
    hashes: Object.fromEntries(await Promise.all(STAGED_KEYS.map(async (key) => [
      key,
      await sha256(staging[key]),
    ]))),
    async restoreProduction() {
      if (!restored) {
        for (const key of STAGED_KEYS) await atomicCopy(sources.production[key], staging[key]);
        restored = true;
      }
      for (const key of STAGED_KEYS) {
        await assertSameBytes(staging[key], sources.production[key], key);
      }
      return true;
    },
  };
}

export async function refreshAuthorizedLooseStaging({
  expectedSetPath = TEST_SET,
  repoRoot = REPO_ROOT,
  userLibrary,
  preflight = getLivePreflight,
  recoverLooseFromEmbeddedProduction = false,
} = {}) {
  const observer = await preflight(expectedSetPath);
  if (!observer.authorized) {
    throw new Error(`BLOCKED: ${(observer.reasons ?? ['observer authorization failed']).join('; ')}`);
  }

  const resolvedRepoRoot = path.resolve(repoRoot);
  const library = userLibrary ?? await resolveUserLibrary();
  const staging = arrangerStagingPaths(library);
  const { production } = sourcePaths(resolvedRepoRoot, STAGING_MODES.RELEASE);
  await Promise.all(STAGED_KEYS.flatMap((key) => [
    assertRegularFile(staging[key], `${key} staging target`),
    assertRegularFile(production[key], `${key} production source`),
  ]));
  await assertNoOrphanedTestDevice(staging.device, resolvedRepoRoot);
  await assertSameBytes(staging.device, production.device, 'device');
  const productionDevice = await readFile(production.device);
  const changed = [];
  const recovered = [];
  for (const key of ['runtime', 'bridge']) {
    const [stagedBytes, productionBytes, stagedHash, productionHash] = await Promise.all([
      readFile(staging[key]),
      readFile(production[key]),
      sha256(staging[key]),
      sha256(production[key]),
    ]);
    if (stagedHash === productionHash) continue;
    const priorBytesAreFrozen = productionDevice.indexOf(stagedBytes) !== -1;
    const currentBytesAreFrozen = productionDevice.indexOf(productionBytes) !== -1;
    if (
      !priorBytesAreFrozen
      && !(recoverLooseFromEmbeddedProduction && currentBytesAreFrozen)
    ) {
      throw new Error(`BLOCKED: ${key} staging bytes match neither current source nor frozen production`);
    }
    if (!priorBytesAreFrozen) recovered.push(key);
    await atomicCopy(production[key], staging[key]);
    changed.push(key);
  }
  for (const key of STAGED_KEYS) await assertSameBytes(staging[key], production[key], key);

  return {
    changed,
    recovered,
    staging,
    hashes: Object.fromEntries(await Promise.all(STAGED_KEYS.map(async (key) => [
      key,
      await sha256(staging[key]),
    ]))),
  };
}

export async function withAuthorizedStaging(options, operation) {
  const transaction = await stageAuthorized(options);
  try {
    return await operation(transaction);
  } finally {
    await transaction.restoreProduction();
  }
}
