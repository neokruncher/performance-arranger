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

const TARGETS = Object.freeze({
  production: path.join(REPO_ROOT, 'device', 'Arranger.amxd'),
  test: path.join(REPO_ROOT, 'device', 'build', 'Arranger-test.amxd'),
});

async function assertRegularFile(file, label) {
  const metadata = await lstat(file);
  if (!metadata.isFile() || metadata.isSymbolicLink()) {
    throw new Error(`BLOCKED: ${label} is not a regular file: ${file}`);
  }
}

async function sha256(file) {
  return createHash('sha256').update(await readFile(file)).digest('hex');
}

export async function captureAuthorizedRefreeze({
  kind,
  expectedSetPath = TEST_SET,
  preflight = getLivePreflight,
  userLibrary,
} = {}) {
  const target = TARGETS[kind];
  if (!target) throw new Error(`BLOCKED: unknown refreeze artifact kind: ${kind}`);
  const observer = await preflight(expectedSetPath);
  if (!observer.authorized) {
    throw new Error(`BLOCKED: ${(observer.reasons ?? ['observer authorization failed']).join('; ')}`);
  }
  const staging = arrangerStagingPaths(userLibrary ?? await resolveUserLibrary());
  await Promise.all([
    assertRegularFile(staging.device, 'refrozen staging device'),
    assertRegularFile(target, `${kind} repository device target`),
  ]);
  const temporary = `${target}.arranger-refreeze-${process.pid}.tmp`;
  try {
    await copyFile(staging.device, temporary);
    await rename(temporary, target);
  } finally {
    await rm(temporary, { force: true });
  }
  const [sourceHash, targetHash] = await Promise.all([
    sha256(staging.device),
    sha256(target),
  ]);
  if (sourceHash !== targetHash) throw new Error('BLOCKED: captured refreeze bytes differ');
  return {
    kind,
    target,
    sha256: targetHash,
    observerBuild: observer.heartbeatBuild,
  };
}

if (process.argv[1] === new URL(import.meta.url).pathname) {
  try {
    const result = await captureAuthorizedRefreeze({ kind: process.argv[2] });
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 2;
  }
}
