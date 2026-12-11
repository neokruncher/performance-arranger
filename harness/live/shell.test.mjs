import assert from 'node:assert/strict';
import { access, readFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { REPO_ROOT, TEST_SET } from './config.mjs';
import { cleanupLoadedArranger, loadArranger, sendCommand } from './live.mjs';
import { getLivePreflight, getM7Preflight } from './preflight.mjs';
import { RUNTIME_HANDOFF, runShellRuntimeProbe, waitForRuntimeHandoff } from './shell-runtime.mjs';
import { STAGING_MODES, stageAuthorized } from './staging.mjs';

test('M7 production shell is authenticated, exact-Set scoped, and cleanly stopped', async () => {
  // PFR housekeeping (2026-09-09): this suite once assumed the device was
  // already loaded by hand; in the sweep's shared Live session it stages and
  // loads like every other running-Live suite, and restores production after.
  // Production staging: M7's preflight compares the library with the
  // production build, and the probe asserts the production command is absent.
  const staging = await stageAuthorized({
    mode: STAGING_MODES.DEVELOPMENT_PRODUCTION,
    expectedSetPath: TEST_SET,
  });
  try {
    const loadedAt = Date.now();
    await loadArranger(TEST_SET);
    await waitForRuntimeHandoff({ notBeforeUnixMs: loadedAt });
    await proveShell();
  } finally {
    await staging.restoreProduction();
  }
});

async function proveShell() {
  const preflight = await getM7Preflight(TEST_SET);
  assert.deepEqual(preflight.reasons, []);
  assert.equal(preflight.authorized, true);

  const dump = await sendCommand('dump');
  const controlTrack = dump.song.tracks.find(({ name }) => name === 'ARR-Control');
  assert.ok(controlTrack);
  assert.ok(controlTrack.devices.some(({ name }) => name === 'Arranger'));

  const productionBundle = await readFile(
    path.join(REPO_ROOT, 'device', 'build', 'arranger.bundle.mjs'),
    'utf8',
  );
  const harnessBundle = await readFile(
    path.join(REPO_ROOT, 'device', 'build', 'arranger.test.bundle.mjs'),
    'utf8',
  );
  assert.doesNotMatch(productionBundle, /['"]\/cmd['"]/u);
  assert.match(harnessBundle, /\/cmd/u);

  let cleanup;
  try {
    const probe = await runShellRuntimeProbe();
    assert.equal(probe.ok, true);
    assert.equal(probe.productionCommandAbsent, true);
  } finally {
    cleanup = await cleanupLoadedArranger(TEST_SET);
  }
  assert.equal(cleanup.runtime.stopped, true);
  assert.ok(cleanup.reset.deletedTracks.includes('ARR-Control'));
  assert.equal(cleanup.liveLeftOpen, true);
  await assert.rejects(access(RUNTIME_HANDOFF), { code: 'ENOENT' });
  assert.equal((await getLivePreflight(TEST_SET)).authorized, true);
}
