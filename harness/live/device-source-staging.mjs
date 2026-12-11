import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { lstat, mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { parseContainer, entryBytes } from '../../tools/amxd-container.mjs';
import { findCommittedDevice, readDeviceBinding, sha256 } from '../../tools/device-binding.mjs';
import { hasProductionScriptNames } from '../../tools/production-device.mjs';
import { REPO_ROOT } from './config.mjs';
import { gateInFlight, whileGateInFlight } from './gate-in-flight.mjs';
import { arrangerStagingPaths, resolveUserLibrary } from './user-library.mjs';

const execute = promisify(execFile);
const installedKeys = ['device', 'runtime', 'bridge'];

export async function withSourceGate(out, operation, gate = 'device-source') {
  // This workflow temporarily moves the shared scratch Project. shlock takes
  // the lock atomically and recognizes an owner that has exited.
  const file = path.join(out, 'device-source.lock');
  try { await execute('/usr/bin/shlock', ['-p', String(process.pid), '-f', file]); }
  catch (cause) { throw new Error('another source run owns the scratch Project, or its lock could not be acquired', { cause }); }
  try {
    assert.ok(!(await gateInFlight()), 'another Live gate is active');
    return await whileGateInFlight(gate, operation);
  } finally {
    await rm(file, { force: true });
  }
}

export async function installedHashes(paths) {
  const hashes = {};
  for (const key of installedKeys) {
    assert.ok((await lstat(paths[key])).isFile(), `invalid installed ${key} file`);
    hashes[key] = sha256(await readFile(paths[key]));
  }
  return hashes;
}

export async function prepareInstalledStaging(runDirectory, looseTestRuntime) {
  const paths = arrangerStagingPaths(await resolveUserLibrary());
  assert.equal(await realpath(paths.observer), await realpath(path.join(REPO_ROOT, 'harness/observer/ArrangerObserver')));
  const before = await installedHashes(paths);
  // This machine may be deployed at an earlier release. Supply the staging
  // transaction with that exact, independently authenticated restore source.
  const production = await readFile(paths.device);
  const binding = readDeviceBinding(production);
  assert.equal(binding.sha256, before.device, 'installed device changed while preparing staging');
  // A local source build may precede its first commit. Its names bind both
  // embedded scripts by content. Native releases use the committed byte record.
  if (!hasProductionScriptNames(binding)) {
    assert.ok(await findCommittedDevice(before.device, { file: 'device/Arranger.amxd' }),
      'installed device is neither a source-built Arranger nor a committed release');
  }
  assert.ok(!production.includes('/cmd'), 'installed baseline contains the test command route');
  assert.equal(before.runtime, binding.runtime.sha256, 'installed loose runtime differs from its production freeze');
  assert.equal(before.bridge, binding.bridge.sha256, 'installed loose bridge differs from its production freeze');
  const parsed = parseContainer(production);
  const payload = ({ name }) => entryBytes(production, parsed, parsed.entries.find((entry) => entry.name === name));
  const root = path.join(runDirectory, 'staging');
  const build = path.join(root, 'device/build');
  const bridgeDir = path.join(root, 'device/src/lom-bridge');
  await mkdir(build, { recursive: true });
  await mkdir(bridgeDir, { recursive: true });
  await writeFile(path.join(root, 'device/Arranger.amxd'), production);
  await writeFile(path.join(build, 'arranger.bundle.mjs'), payload(binding.runtime));
  await writeFile(path.join(bridgeDir, 'spike-v8.js'), payload(binding.bridge));
  // Deliberately leave the loose test runtime at control A during B. The B
  // scripts only exist together inside the candidate the observer loads.
  if (looseTestRuntime) await writeFile(path.join(build, 'arranger.test.bundle.mjs'), looseTestRuntime);
  return { root, paths, before, selected: path.join(build, 'Arranger-test.amxd') };
}
