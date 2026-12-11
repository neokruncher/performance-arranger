import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { loadHudAssets } from '../../hud/assets.mjs';
import { sha256 } from '../../tools/device-binding.mjs';
import { verifyProductionDevice } from '../../tools/production-device.mjs';
import { withCaffeinate } from './caffeinate-guard.mjs';
import { REPO_ROOT, TEST_SET, TEST_SET_SHA256 } from './config.mjs';
import { installedHashes, prepareInstalledStaging, withSourceGate } from './device-source-staging.mjs';
import { ensureLiveReady, loadArranger, releaseArrangerAndReset, sendCommand, waitReady } from './live.mjs';
import { getLivePreflight, waitForSettledHeartbeat } from './preflight.mjs';
import { liveIsRunning, maxIsRunning } from './process.mjs';
import { quitLiveForTesting, quitVerifiedLive } from './quit-live.mjs';
import { requestRuntime, waitForHealthyRuntime, waitForRuntimeHandoff } from './shell-runtime.mjs';
import { STAGING_MODES, withAuthorizedStaging } from './staging.mjs';
import { arrangerStagingPaths, resolveUserLibrary } from './user-library.mjs';

const exec = promisify(execFile);
const hashFile = async (file) => sha256(await readFile(file));
const settled = () => waitForSettledHeartbeat({ preflight: () => getLivePreflight(TEST_SET) });

async function readProductionBuild() {
  const device = path.join(REPO_ROOT, 'device');
  const [bytes, document, runtime, bridge] = await Promise.all([
    readFile(path.join(device, 'Arranger.amxd')), readFile(path.join(device, 'Arranger.maxpat'), 'utf8'),
    readFile(path.join(device, 'build/arranger.bundle.mjs')), readFile(path.join(device, 'src/lom-bridge/spike-v8.js')),
  ]);
  const source = JSON.parse(document);
  return { bytes, source, binding: verifyProductionDevice(bytes, { source, runtime, bridge }) };
}

async function stopCanonicalSession() {
  if (await liveIsRunning()) {
    const ready = await waitReady(TEST_SET);
    await releaseArrangerAndReset(TEST_SET);
    await quitVerifiedLive({ expectedSetPath: TEST_SET, expectedLoadedBuild: ready.heartbeatBuild });
  }
  assert.ok(!(await liveIsRunning()) && !(await maxIsRunning()), 'Live or Max is still running');
}

async function verifyHudAssets(record) {
  const assets = await loadHudAssets();
  for (const [route, { body }] of assets) {
    const response = await fetch(new URL(route, record.origin), {
      headers: { authorization: `Bearer ${record.token}`, origin: record.origin },
      signal: AbortSignal.timeout(10_000),
    });
    assert.equal(response.status, 200, route);
    assert.ok(Buffer.from(await response.arrayBuffer()).equals(body), `served HUD asset differs from source: ${route}`);
  }
  return assets.size;
}

// Shared by the standalone test and release:refresh. Both enter with the
// exact production file staged and Live stopped. The CLI owns its restore.
export async function proveStagedProduction(build) {
  const { binding, source } = build ?? await readProductionBuild();
  const staging = arrangerStagingPaths(await resolveUserLibrary());
  assert.equal(await liveIsRunning(), false, 'the production proof requires a cold Live launch');
  assert.equal(await maxIsRunning(), false, 'close Max before the production cold-load');
  assert.equal(await hashFile(TEST_SET), TEST_SET_SHA256);
  assert.equal(await hashFile(staging.device), binding.sha256, 'staged file differs from the built device');
  try {
    const ready = await ensureLiveReady(TEST_SET);
    await settled();
    const started = Date.now();
    const loaded = await loadArranger(TEST_SET);
    assert.equal(loaded.devicePath, staging.device);
    assert.ok(loaded.devices.some(({ name, className }) => name === 'Arranger' && className === 'MxDeviceAudioEffect'));
    const record = await waitForRuntimeHandoff({ notBeforeUnixMs: started, timeoutMs: 120_000 });
    const state = await waitForHealthyRuntime(record);
    assert.equal(state.harnessCommands, false, 'production runtime exposes harness commands');
    const { status, body } = await requestRuntime(record, { route: '/provenance' });
    assert.equal(status, 200);
    assert.equal(body.sha256, binding.runtime.sha256, 'Live executed a different Node bundle');
    assert.ok(path.isAbsolute(body.module) && body.module.split(path.sep).includes('mxt'));
    assert.equal(path.basename(body.module), binding.runtime.name, 'Live resolved a different script name');
    assert.equal(await hashFile(body.module), binding.runtime.sha256);
    const { stdout: pids } = await exec('lsof', ['-nP', `-iTCP:${record.port}`, '-sTCP:LISTEN', '-t']);
    const { stdout: cwd } = await exec('lsof', ['-a', '-p', pids.trim().split('\n')[0], '-d', 'cwd', '-Fn']);
    const n4mCwd = cwd.split('\n').find((line) => line.startsWith('n'))?.slice(1);
    assert.equal(await realpath(n4mCwd), await realpath(path.dirname(body.module)));

    const dump = await sendCommand('dump', {}, TEST_SET);
    assert.equal(dump.setPath, TEST_SET);
    const device = dump.song.tracks.find(({ name }) => name === 'ARR-Control')?.devices.find(({ name }) => name === 'Arranger');
    assert.ok(device, 'observer could not find the loaded device');
    const parameters = device.parameters.map(({ name }) => name);
    for (const { box } of source.patcher.boxes.filter(({ box }) => box.parameter_enable === 1)) {
      const name = box.saved_attribute_attributes.valueof.parameter_longname;
      assert.ok(parameters.includes(name), `Live did not expose ${name}`);
    }
    const tempoIndex = state.bridge.values.indexOf('tempo');
    assert.ok(tempoIndex >= 0);
    assert.equal(Number(state.bridge.values[tempoIndex + 1]), dump.song.tempo, 'bridge and observer disagree on tempo');
    assert.equal((await requestRuntime(record, { method: 'POST', route: '/cmd', body: {} })).status, 404);
    const hudRoutes = await verifyHudAssets(record);
    assert.equal(await hashFile(staging.device), binding.sha256);
    return {
      liveVersion: ready.liveVersion, observerBuild: ready.heartbeatBuild, deviceSha256: binding.sha256,
      executedRuntime: { module: body.module, sha256: body.sha256, n4mCwd },
      bridge: { embeddedSha256: binding.bridge.sha256, reportedBuild: state.bridge.values[0], tempo: dump.song.tempo },
      parameters, hudRoutes, harnessCommands: state.harnessCommands,
    };
  } finally {
    await stopCanonicalSession();
    assert.equal(await hashFile(TEST_SET), TEST_SET_SHA256);
  }
}

async function runColdTest() {
  const build = await readProductionBuild().catch((cause) => {
    throw new Error(`Run npm run build:device first. ${cause.message}`, { cause });
  });
  const out = path.join(REPO_ROOT, 'harness/out');
  await mkdir(out, { recursive: true });
  return withSourceGate(out, async () => {
    const dir = await mkdtemp(path.join(out, 'production-cold-'));
    const stage = await prepareInstalledStaging(dir);
    const report = { directory: dir, installedBefore: stage.before };
    console.error(`Production cold-load evidence: ${dir}`);
    if (await liveIsRunning()) await quitLiveForTesting({ reason: 'starting the production device cold-load' });
    assert.equal(await maxIsRunning(), false, 'close Max before the cold-load');
    assert.equal(await hashFile(TEST_SET), TEST_SET_SHA256);
    try {
      if (stage.before.device === build.binding.sha256) {
        report.proof = await proveStagedProduction(build);
      } else {
        // Freeze the bytes to be tested even if a developer runs another build.
        const candidate = path.join(dir, 'Arranger.amxd');
        await writeFile(candidate, build.bytes);
        await ensureLiveReady(TEST_SET);
        await settled();
        report.proof = await withAuthorizedStaging({
          mode: STAGING_MODES.DEVELOPMENT_PRODUCTION, expectedSetPath: TEST_SET,
          repoRoot: stage.root, productionCandidate: { file: candidate, sha256: build.binding.sha256 },
        }, async () => {
          await stopCanonicalSession();
          return proveStagedProduction(build);
        });
      }
    } catch (error) {
      report.failure = error.message;
      throw error;
    } finally {
      try {
        await stopCanonicalSession();
        report.installedAfter = await installedHashes(stage.paths);
        assert.deepEqual(report.installedAfter, stage.before, 'original installed files were not restored');
        assert.equal(await hashFile(TEST_SET), TEST_SET_SHA256);
        report.restored = true;
        await rm(stage.root, { recursive: true });
      } catch (error) {
        report.cleanupFailure = error.message;
        throw error;
      } finally {
        await writeFile(path.join(dir, 'result.json'), JSON.stringify(report, null, 2) + '\n');
      }
    }
    return report;
  }, 'production-cold-load');
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try { console.log(JSON.stringify(await withCaffeinate('production cold-load', runColdTest), null, 2)); }
  catch (error) { console.error(error.stack); process.exitCode = 1; }
}
