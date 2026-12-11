import assert from 'node:assert/strict';
import {
  mkdir,
  readFile,
  writeFile,
} from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { readPreparedAssetStopRows } from '../../core/assets/inventory.js';
import { compileSong } from '../../core/compile/compile.js';
import { representativeFixedPoolShow } from '../../core/fixtures/representative-12-bars.js';
import { provisionRig } from '../../core/setup/provision.js';
import { BRIDGE_BUILD } from '../../device/src/builds.js';
import { REPO_ROOT, TEST_SET } from './config.mjs';
import { loadArranger, releaseArrangerAndReset, sendCommand } from './live.mjs';
import { getLivePreflight } from './preflight.mjs';
import { RealLiveAdapter } from './real-live-adapter.mjs';
import {
  requestRuntime,
  waitForHealthyRuntime,
  waitForRuntimeHandoff,
} from './shell-runtime.mjs';
import { STAGING_MODES, stageAuthorized } from './staging.mjs';
import { waveFile } from './wave-file.mjs';

const TEST_DEVICE = path.join(REPO_ROOT, 'device', 'build', 'Arranger-test.amxd');
const TEST_BUNDLE = path.join(REPO_ROOT, 'device', 'build', 'arranger.test.bundle.mjs');
const FIRST_AUDIO = path.join(REPO_ROOT, 'harness', 'out', 'u3-asset-first.wav');
const REPLACEMENT_AUDIO = path.join(REPO_ROOT, 'harness', 'out', 'u3-asset-replacement.wav');
const ASSET_TRACK = 'ARR-A1';
const ASSET_SLOT = 0;
const SCAN_BUDGET_MS = 1_000;

function descriptor(inventory) {
  return inventory.find(({ track, slot }) => track === ASSET_TRACK && slot === ASSET_SLOT);
}

async function refreshInventory(record) {
  const response = await requestRuntime(record, {
    method: 'POST',
    route: '/editor/assets/refresh',
    timeoutMs: 30_000,
  });
  assert.equal(response.status, 200);
  return response.body.inventory;
}

async function cleanup(adapter, baselineTrackCount) {
  if (adapter) {
    await adapter.stopAssetInventoryObservation().catch(() => {});
    await adapter.deleteClip(ASSET_TRACK, ASSET_SLOT).catch(() => {});
    await adapter.stop().catch(() => {});
    for (const track of await adapter.findTracks().catch(() => [])) {
      // The device's own track goes in the observer reset, after shutdown.
      if (!track.name.startsWith('ARR-') || track.name === 'ARR-Control') continue;
      await adapter.arm(track.name, false).catch(() => {});
      await adapter.stopTrackNow(track.name).catch(() => {});
      await adapter.deleteTrackByName(track.name).catch(() => {});
    }
  }
  await releaseArrangerAndReset(TEST_SET);
  const dump = await sendCommand('dump');
  assert.equal(dump.song.tracks.length, baselineTrackCount);
  assert.deepEqual(dump.song.tracks.filter(({ name }) => name.startsWith('ARR-')), []);
  assert.equal(dump.song.isPlaying, false);
}

test('U3 discovers prerecorded Clips through bounded idle refresh', {
  timeout: 180_000,
}, async (context) => {
  const gate = await getLivePreflight(TEST_SET);
  assert.deepEqual(gate.reasons, []);
  assert.equal(gate.authorized, true);
  const baseline = await sendCommand('dump');
  assert.deepEqual(baseline.song.tracks.filter(({ name }) => name.startsWith('ARR-')), []);
  const baselineTrackCount = baseline.song.tracks.length;

  let adapter;
  let staging;
  try {
    staging = await stageAuthorized({
      mode: STAGING_MODES.DEVELOPMENT_TEST,
      expectedSetPath: TEST_SET,
    });
    const loadedAt = Date.now();
    await loadArranger(TEST_SET);
    const record = await waitForRuntimeHandoff({ notBeforeUnixMs: loadedAt });
    const runtime = await waitForHealthyRuntime(record, 30_000);
    assert.equal(runtime.bridge.values[0], BRIDGE_BUILD);
    adapter = new RealLiveAdapter(record);

    const show = representativeFixedPoolShow();
    const accepted = await requestRuntime(record, {
      method: 'PUT',
      route: '/plan',
      body: show,
    });
    assert.equal(accepted.status, 200);
    const compiled = show.songs.map((song) => compileSong(song, {
      schemaVersion: show.schemaVersion,
      rig: show.rig,
    }));
    const routes = Object.fromEntries(show.rig.sourceBank
      .filter(({ type }) => type === 'midi')
      .map(({ id }) => [id, { outputRouting: '' }]));
    // The canonical Set may delete only ARR-* tracks during cleanup. ARR-Print
    // is optional and intentionally omitted from this Asset capability proof.
    // Its blank MIDI Source tracks also have no instrument yet, so Live exposes
    // MIDI destinations rather than the audio Song Bus used by prepared Sources.
    const setup = await provisionRig(adapter, show.rig, compiled, {
      mode: 'Idle',
      printEnabled: false,
      routes,
    });
    assert.equal(setup.plan.requiredScenes >= 9, true);
    const stopRows = await readPreparedAssetStopRows(adapter, {
      rig: show.rig,
      bindingTable: setup.bindingTable,
    });
    assert.equal(stopRows.length, 8);

    await mkdir(path.dirname(FIRST_AUDIO), { recursive: true });
    await Promise.all([
      writeFile(FIRST_AUDIO, waveFile({ frequency: 220, seconds: 0.25 }), 'binary'),
      writeFile(REPLACEMENT_AUDIO, waveFile({ frequency: 330, seconds: 0.25 }), 'binary'),
    ]);
    const initial = await refreshInventory(record);
    assert.equal(initial.descriptors.length, 64);
    assert.equal(initial.stopRows.length, 8);
    assert.ok(initial.durationMs <= SCAN_BUDGET_MS, (
      `64-slot Asset scan took ${initial.durationMs} ms`
    ));
    assert.equal(initial.observation, 'manual-idle-refresh');
    assert.deepEqual(descriptor(initial.descriptors), {
      laneId: 'asset-audio-1',
      track: ASSET_TRACK,
      slot: ASSET_SLOT,
      managed: true,
      hasClip: false,
      hasStopButton: true,
      name: '',
      fileIdentitySupported: true,
      fileIdentity: '',
    });

    let refreshGeneration = initial.changeCount;
    await adapter.createAudioClip(ASSET_TRACK, ASSET_SLOT, {
      filePath: FIRST_AUDIO,
      name: 'U3 Asset Added',
      looping: true,
    });
    let observed = await refreshInventory(record);
    assert.deepEqual(descriptor(observed.descriptors), {
      laneId: 'asset-audio-1',
      track: ASSET_TRACK,
      slot: ASSET_SLOT,
      managed: true,
      hasClip: true,
      hasStopButton: true,
      name: 'U3 Asset Added',
      fileIdentitySupported: true,
      fileIdentity: FIRST_AUDIO,
    });
    assert.ok(observed.changeCount > refreshGeneration);

    refreshGeneration = observed.changeCount;
    await adapter.setClipName(ASSET_TRACK, ASSET_SLOT, 'U3 Asset Renamed');
    observed = await refreshInventory(record);
    assert.equal(descriptor(observed.descriptors)?.name, 'U3 Asset Renamed');
    assert.ok(observed.changeCount > refreshGeneration);

    refreshGeneration = observed.changeCount;
    await adapter.deleteClip(ASSET_TRACK, ASSET_SLOT);
    observed = await refreshInventory(record);
    assert.equal(descriptor(observed.descriptors)?.hasClip, false);
    assert.ok(observed.changeCount > refreshGeneration);

    refreshGeneration = observed.changeCount;
    await adapter.createAudioClip(ASSET_TRACK, ASSET_SLOT, {
      filePath: REPLACEMENT_AUDIO,
      name: 'U3 Asset Replacement',
      looping: false,
    });
    observed = await refreshInventory(record);
    assert.equal(descriptor(observed.descriptors)?.name, 'U3 Asset Replacement');
    assert.equal(descriptor(observed.descriptors)?.fileIdentity, REPLACEMENT_AUDIO);
    assert.ok(observed.changeCount > refreshGeneration);

    refreshGeneration = observed.changeCount;
    await adapter.deleteClip(ASSET_TRACK, ASSET_SLOT);
    observed = await refreshInventory(record);
    assert.equal(descriptor(observed.descriptors)?.hasClip, false);
    assert.ok(observed.changeCount > refreshGeneration);
    context.diagnostic(JSON.stringify({
      bridgeBuild: BRIDGE_BUILD,
      liveVersion: gate.liveVersion,
      maxVersion: gate.maxVersion,
      descriptors: initial.descriptors.length,
      scanDurationMs: initial.durationMs,
      observation: initial.observation,
      refreshGeneration: observed.changeCount,
      fileIdentity: 'file_path',
      automaticAudioClipCreation: 'supported',
    }));
  } finally {
    try {
      await cleanup(adapter, baselineTrackCount);
    } finally {
      await staging?.restoreProduction();
    }
  }
});
