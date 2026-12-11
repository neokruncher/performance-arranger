import assert from 'node:assert/strict';
import {
  mkdir,
  readFile,
  writeFile,
} from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { compileSong } from '../../core/compile/compile.js';
import { planRigFromProfile } from '../../core/model/migrate.js';
import { normalizePlan } from '../../core/model/normalize.js';
import { provisionRig } from '../../core/setup/provision.js';
import { STANDARD_RIG_PROFILE } from '../../core/setup/rig-profile.js';
import { BRIDGE_BUILD, SERVER_BUILD } from '../../device/src/builds.js';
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
const OUT = path.join(REPO_ROOT, 'harness', 'out');
const FILES = Object.freeze({
  intro: path.join(OUT, 'u4-drums-intro.wav'),
  main: path.join(OUT, 'u4-drums-main.wav'),
  replacement: path.join(OUT, 'u4-drums-main-replacement.wav'),
  pad: path.join(OUT, 'u4-pad.wav'),
});
const TRACKS = Object.freeze({
  drums: 'ARR-A1',
  pad: 'ARR-A2',
});

function delay(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

function asset(alias, laneId, slot, label, fileIdentity) {
  return {
    alias,
    kind: 'clip',
    quantization: 'bar',
    preparedId: `${laneId}:${slot}`,
    laneId,
    slot,
    label,
    fileIdentity,
  };
}

function showPlan() {
  const rig = planRigFromProfile(STANDARD_RIG_PROFILE);
  delete rig.showPrint;
  // PFR housekeeping (2026-09-09): since S5H a Source without a capture input
  // route preflights as needs_input; the representative fixture carries the
  // same defaults (core/fixtures/representative-12-bars.js).
  rig.sourceBank = rig.sourceBank.map((entry) => ({
    ...entry,
    captureInputRouting: entry.type === 'audio' ? 'Ext. In' : 'All Ins',
  }));
  const intro = asset('Drums Intro', 'asset-audio-1', 0, 'Drums Intro', FILES.intro);
  const main = asset('Drums Main', 'asset-audio-1', 1, 'Drums Main', FILES.main);
  const pad = asset('Pad', 'asset-audio-2', 0, 'Pad', FILES.pad);
  return normalizePlan({
    schemaVersion: 2,
    name: 'U4 prerecorded Clip proof',
    warningBars: 0,
    rig,
    songs: [
      {
        id: 'asset-song-1',
        name: 'Asset Song 1',
        bpm: 300,
        timeSig: { num: 4, den: 4 },
        captureMetronome: 'off',
        sources: [],
        assets: [intro, main, pad],
        parts: [{
          id: 'sequence',
          name: 'Sequence',
          bars: 4,
          actions: [
            { id: 'intro', type: 'launchClip', bar: 1, durationBars: 1, asset: 'Drums Intro' },
            { id: 'main', type: 'launchClip', bar: 2, durationBars: 2, asset: 'Drums Main' },
            { id: 'pad', type: 'launchClip', bar: 1, durationBars: 3, asset: 'Pad' },
          ],
        }],
        arrangement: [{ partId: 'sequence', repeats: 1 }],
        transition: { mode: 'auto' },
      },
      {
        id: 'asset-song-2',
        name: 'Asset Song 2',
        bpm: 300,
        timeSig: { num: 4, den: 4 },
        captureMetronome: 'off',
        sources: [],
        assets: [main],
        parts: [{
          id: 'reuse',
          name: 'Reuse',
          bars: 2,
          actions: [{
            id: 'reuse-main', type: 'launchClip', bar: 1, durationBars: 1, asset: 'Drums Main',
          }],
        }],
        arrangement: [{ partId: 'reuse', repeats: 1 }],
        transition: { mode: 'auto' },
      },
    ],
  });
}

async function refresh(record) {
  const response = await requestRuntime(record, {
    method: 'POST', route: '/editor/assets/refresh', timeoutMs: 30_000,
  });
  assert.equal(response.status, 200, JSON.stringify(response.body));
  return response.body.inventory;
}

async function preflight(record, expectedStatus = 200) {
  const response = await requestRuntime(record, {
    method: 'POST', route: '/preflight', timeoutMs: 120_000,
  });
  assert.equal(response.status, expectedStatus, JSON.stringify(response.body));
  return response;
}

async function waitForRuntime(record, predicate, label, timeoutMs = 45_000) {
  const deadline = Date.now() + timeoutMs;
  let state;
  while (Date.now() < deadline) {
    const response = await requestRuntime(record, { route: '/state' });
    state = response.body.state;
    if (await predicate(state)) return state;
    await delay(30);
  }
  throw new Error(`runtime did not reach ${label}: ${JSON.stringify(state?.performance)}`);
}

async function cleanup(adapter, baselineTrackCount) {
  if (adapter) {
    for (const [track, slot] of [
      [TRACKS.drums, 0], [TRACKS.drums, 1], [TRACKS.drums, 2], [TRACKS.pad, 0],
    ]) await adapter.deleteClip(track, slot).catch(() => {});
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

test('U4 binds, stops, locks, remaps, transitions, and resets prerecorded Clips', {
  timeout: 240_000,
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
    assert.equal(runtime.serverBuild, SERVER_BUILD);
    adapter = new RealLiveAdapter(record);
    await adapter.stop();
    await adapter.setSongTime(0);

    await mkdir(OUT, { recursive: true });
    await Promise.all([
      writeFile(FILES.intro, waveFile({ frequency: 180, seconds: 2 }), 'binary'),
      writeFile(FILES.main, waveFile({ frequency: 240, seconds: 2 }), 'binary'),
      writeFile(FILES.replacement, waveFile({ frequency: 300, seconds: 2 }), 'binary'),
      writeFile(FILES.pad, waveFile({ frequency: 360, seconds: 2 }), 'binary'),
    ]);
    const show = showPlan();
    const compiled = show.songs.map((song) => compileSong(song, {
      schemaVersion: 2,
      rig: show.rig,
    }));
    assert.equal(compiled.every(({ errors }) => errors.length === 0), true);
    const routes = Object.fromEntries(show.rig.sourceBank
      .filter(({ type }) => type === 'midi')
      .map(({ id }) => [id, { outputRouting: '' }]));
    const setup = await provisionRig(adapter, show.rig, compiled, {
      mode: 'Idle',
      printEnabled: false,
      routes,
    });
    for (const source of setup.plan.tracks.filter(({ role, type }) => (
      role === 'Source' && type === 'midi'
    ))) await adapter.ensureStockDevice(source.expectedName, 'Operator');

    for (const [track, slot, filePath, name] of [
      [TRACKS.drums, 0, FILES.intro, 'Drums Intro'],
      [TRACKS.drums, 1, FILES.main, 'Drums Main'],
      [TRACKS.pad, 0, FILES.pad, 'Pad'],
    ]) {
      const created = await adapter.createAudioClip(track, slot, {
        filePath, name, looping: true,
      });
      assert.equal(created.filePath, filePath);
    }

    const accepted = await requestRuntime(record, {
      method: 'PUT', route: '/plan', body: show, timeoutMs: 30_000,
    });
    assert.equal(accepted.status, 200, JSON.stringify(accepted.body));
    let observed = await refresh(record);
    assert.equal(observed.catalogue.entries.length, 3);
    assert.deepEqual(observed.issues, []);
    const generationBeforePreflight = observed.generation;
    await preflight(record);
    const preparedState = await requestRuntime(record, { route: '/state' });
    assert.ok(preparedState.body.state.assets.generation > generationBeforePreflight);
    assert.equal(preparedState.body.state.preflight.status, 'passed');

    const beforeReset = await Promise.all([
      adapter.getSlot(TRACKS.drums, 0),
      adapter.getSlot(TRACKS.drums, 1),
      adapter.getSlot(TRACKS.pad, 0),
    ]);
    const reset = await requestRuntime(record, {
      method: 'POST', route: '/reset-song', body: { songId: 'asset-song-1' }, timeoutMs: 120_000,
    });
    assert.equal(reset.status, 200, JSON.stringify(reset.body));
    assert.deepEqual(reset.body.result.deleted, []);
    const afterReset = await Promise.all([
      adapter.getSlot(TRACKS.drums, 0),
      adapter.getSlot(TRACKS.drums, 1),
      adapter.getSlot(TRACKS.pad, 0),
    ]);
    assert.deepEqual(
      afterReset.map(({ name, filePath, hasClip }) => ({ name, filePath, hasClip })),
      beforeReset.map(({ name, filePath, hasClip }) => ({ name, filePath, hasClip })),
    );
    await preflight(record);

    await adapter.setClipName(TRACKS.drums, 0, 'Drums Intro Renamed');
    observed = await refresh(record);
    assert.deepEqual(observed.issues, []);
    assert.equal(
      observed.references['asset-song-1']['Drums Intro'].resolvedLabel,
      'Drums Intro Renamed',
    );
    assert.equal((await requestRuntime(record, { route: '/state' })).body.state.preflight.status, 'passed');

    await adapter.deleteClip(TRACKS.drums, 0);
    await adapter.createAudioClip(TRACKS.drums, 2, {
      filePath: FILES.intro,
      name: 'Drums Intro Moved',
      looping: true,
    });
    observed = await refresh(record);
    assert.equal(observed.issues.some(({ code }) => code === 'asset.missing'), true);
    await preflight(record, 422);
    const moved = await requestRuntime(record, {
      method: 'POST',
      route: '/editor/command',
      body: { command: {
        type: 'setAssetAssignment',
        songId: 'asset-song-1',
        asset: 'Drums Intro',
        laneId: 'asset-audio-1',
        slot: 2,
        preparedId: 'asset-audio-1:2',
        label: 'Drums Intro Moved',
        fileIdentity: FILES.intro,
      } },
    });
    assert.equal(moved.status, 200, JSON.stringify(moved.body));
    await preflight(record);

    await adapter.deleteClip(TRACKS.drums, 1);
    await adapter.createAudioClip(TRACKS.drums, 1, {
      filePath: FILES.replacement,
      name: 'Drums Main Replacement',
      looping: true,
    });
    observed = await refresh(record);
    assert.equal(observed.issues.some(({ code }) => code === 'asset.changed'), true);
    await preflight(record, 422);
    for (const songId of ['asset-song-1', 'asset-song-2']) {
      const remapped = await requestRuntime(record, {
        method: 'POST',
        route: '/editor/command',
        body: { command: {
          type: 'setAssetAssignment',
          songId,
          asset: 'Drums Main',
          laneId: 'asset-audio-1',
          slot: 1,
          preparedId: 'asset-audio-1:1',
          label: 'Drums Main Replacement',
          fileIdentity: FILES.replacement,
        } },
      });
      assert.equal(remapped.status, 200, JSON.stringify(remapped.body));
    }
    await preflight(record);
    await adapter.setSongTime(0);
    const started = await requestRuntime(record, {
      method: 'POST', route: '/performance', timeoutMs: 120_000,
    });
    assert.equal(started.status, 202, JSON.stringify(started.body));

    await adapter.waitForSlot(TRACKS.drums, 2, (slot) => slot.isPlaying, { timeoutMs: 15_000 });
    assert.equal((await adapter.getSlot(TRACKS.pad, 0)).isPlaying, true);
    await adapter.waitForSlot(TRACKS.drums, 1, (slot) => slot.isPlaying, { timeoutMs: 15_000 });
    assert.equal((await adapter.getSlot(TRACKS.drums, 2)).isPlaying, false);
    await waitForRuntime(record, async (state) => (
      state.performance.songId === 'asset-song-2'
      && (await adapter.getSlot(TRACKS.drums, 1)).isPlaying
    ), 'second-song prerecorded Clip reuse');
    const completed = await waitForRuntime(
      record,
      (state) => state.performance.state === 'Complete',
      'show completion',
    );
    assert.equal(completed.performance.songId, 'asset-song-2');
    assert.equal((await adapter.getSlot(TRACKS.drums, 1)).isPlaying, false);
    assert.equal((await adapter.getSlot(TRACKS.pad, 0)).isPlaying, false);
    assert.equal((await adapter.getSlot(TRACKS.drums, 8)).hasClip, false);
    assert.equal((await adapter.getSlot(TRACKS.pad, 8)).hasClip, false);
    context.diagnostic(JSON.stringify({
      bridgeBuild: BRIDGE_BUILD,
      serverBuild: SERVER_BUILD,
      liveVersion: gate.liveVersion,
      maxVersion: gate.maxVersion,
      finalGeneration: completed.assets.generation,
      preparedEntries: completed.assets.catalogue.entries.length,
      resetDeleted: reset.body.result.deleted.length,
      transitionReuse: true,
    }));
  } finally {
    try {
      await cleanup(adapter, baselineTrackCount);
    } finally {
      await staging?.restoreProduction();
    }
  }
});
