import assert from 'node:assert/strict';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { collectReport } from '../harness/live/doctor.mjs';

async function seedRepo(root, { bridge = 'fixed', device = 'prod', test: testDevice = 'testbuild' } = {}) {
  await mkdir(path.join(root, 'device', 'build'), { recursive: true });
  await mkdir(path.join(root, 'device', 'src', 'lom-bridge'), { recursive: true });
  await writeFile(path.join(root, 'device', 'Arranger.amxd'), device);
  await writeFile(path.join(root, 'device', 'build', 'Arranger-test.amxd'), testDevice);
  await writeFile(path.join(root, 'device', 'build', 'arranger.bundle.mjs'), 'runtime');
  await writeFile(path.join(root, 'device', 'src', 'lom-bridge', 'spike-v8.js'), bridge);
}

async function seedLibrary(home, where, { bridge, device }) {
  const library = path.join(home, ...where);
  const arranger = path.join(library, 'Max for Live Devices', 'Arranger');
  await mkdir(path.join(arranger, 'src', 'lom-bridge'), { recursive: true });
  await writeFile(path.join(arranger, 'Arranger.amxd'), device);
  await writeFile(path.join(arranger, 'src', 'server-runtime.mjs'), 'runtime');
  await writeFile(path.join(arranger, 'src', 'lom-bridge', 'spike-v8.js'), bridge);
  return library;
}

test('doctor reports a matching install as clean', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'arranger-doctor-ok-'));
  const home = path.join(root, 'home');
  await seedRepo(path.join(root, 'repo'));
  await seedLibrary(home, ['Documents', 'Ableton User Library', 'User Library'], {
    bridge: 'fixed',
    device: 'prod',
  });
  const report = await collectReport({ home, repoRoot: path.join(root, 'repo') });
  assert.equal(report.libraries.length, 1);
  assert.equal(report.libraries[0].agrees, true);
  assert.equal(report.libraries[0].isTestDevice, false);
});

// The exact 2026-09-02 shape: two libraries, the one Live reads holding a stale
// bridge, so gates staged into the other were green over a rig running old code.
test('doctor names a stale rival library', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'arranger-doctor-stale-'));
  const home = path.join(root, 'home');
  await seedRepo(path.join(root, 'repo'));
  await seedLibrary(home, ['Documents', 'Ableton User Library', 'User Library'], {
    bridge: 'stale',
    device: 'prod',
  });
  await seedLibrary(home, ['Music', 'Ableton', 'User Library'], {
    bridge: 'fixed',
    device: 'prod',
  });
  const report = await collectReport({ home, repoRoot: path.join(root, 'repo') });
  assert.equal(report.libraries.length, 2);
  const documents = report.libraries.find(({ library }) => library.includes('Documents'));
  assert.equal(documents.agrees, false);
  assert.equal(documents.hashes.bridge === report.repoHashes.bridge, false);
});

// An orphaned TEST device reports the same build id as production, so only the
// hash tells them apart. The doctor must say so explicitly.
test('doctor identifies an installed TEST device', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'arranger-doctor-test-'));
  const home = path.join(root, 'home');
  await seedRepo(path.join(root, 'repo'));
  await seedLibrary(home, ['Documents', 'Ableton User Library', 'User Library'], {
    bridge: 'fixed',
    device: 'testbuild',
  });
  const report = await collectReport({ home, repoRoot: path.join(root, 'repo') });
  assert.equal(report.libraries[0].isTestDevice, true);
  assert.equal(report.libraries[0].agrees, false);
});
