import assert from 'node:assert/strict';
import { access } from 'node:fs/promises';
import test from 'node:test';
import { TEST_SET } from './config.mjs';
import {
  ensureLiveReady,
  loadArranger,
  resetHarnessSet,
} from './live.mjs';
import { liveIsRunning, maxIsRunning } from './process.mjs';
import { quitVerifiedLive } from './quit-live.mjs';
import { RealLiveAdapter } from './real-live-adapter.mjs';
import {
  RUNTIME_HANDOFF,
  removeStaleRuntimeHandoff,
  requestRuntime,
  shutdownShellRuntime,
  waitForHealthyRuntime,
  waitForRuntimeHandoff,
} from './shell-runtime.mjs';
import { stageAuthorized, STAGING_MODES } from './staging.mjs';

const SETTER_BEAT = 10.25;
const SIGNATURE = Object.freeze({ num: 7, den: 8 });
const BAR_BEATS = SIGNATURE.num * 4 / SIGNATURE.den;
const BOUNDARY_TOLERANCE_BEATS = 0.2;

function delay(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

function near(actual, expected, tolerance = BOUNDARY_TOLERANCE_BEATS) {
  return Math.abs(actual - expected) <= tolerance;
}

function coherentGrid(grid) {
  if (!(
    Number.isFinite(grid?.bar)
    && Number.isFinite(grid?.beat)
    && Number.isFinite(grid?.beatFraction)
    && Number.isFinite(grid?.totalPpq)
    && grid.signature?.den > 0
  )) return false;
  const denominatorBeatPpq = 4 / grid.signature.den;
  const reconstructed = (
    (grid.bar - 1) * BAR_BEATS
    + (grid.beat - 1) * denominatorBeatPpq
    + grid.beatFraction
  );
  return near(reconstructed, grid.totalPpq, 0.05);
}

async function plugsyncState(record) {
  const response = await requestRuntime(record, { route: '/state' });
  assert.equal(response.status, 200);
  return response.body.state.plugsync;
}

async function waitForGrid(record, predicate, timeoutMs = 8_000) {
  const deadline = Date.now() + timeoutMs;
  let observed;
  while (Date.now() < deadline) {
    observed = await plugsyncState(record);
    if (predicate(observed)) return observed;
    await delay(20);
  }
  assert.ok(predicate(observed), `plugsync grid did not settle: ${JSON.stringify(observed)}`);
  return observed;
}

async function removeRuntimeHandoff() {
  try {
    await access(RUNTIME_HANDOFF);
    try {
      await shutdownShellRuntime();
    } catch (error) {
      if (error?.code !== 'ECONNREFUSED') throw error;
      await removeStaleRuntimeHandoff();
    }
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
  }
}

test('Live exposes the post-signature plugsync bar boundary at a nonaligned beat', {
  timeout: 180_000,
}, async (context) => {
  let adapter;
  let observerBuild;
  let primaryError;
  let record;
  let staging;
  try {
    assert.equal(await liveIsRunning(), false, 'meter-grid proof requires stopped Live');
    assert.equal(await maxIsRunning(), false, 'meter-grid proof requires stopped bundled Max');
    const ready = await ensureLiveReady(TEST_SET);
    observerBuild = ready.heartbeatBuild;
    staging = await stageAuthorized({
      mode: STAGING_MODES.DEVELOPMENT_TEST,
      expectedSetPath: TEST_SET,
    });
    const loadedAt = Date.now();
    await loadArranger(TEST_SET);
    record = await waitForRuntimeHandoff({ notBeforeUnixMs: loadedAt });
    const runtime = await waitForHealthyRuntime(record, 60_000);
    assert.equal(runtime.harnessCommands, true);
    adapter = new RealLiveAdapter(record);
    await adapter.stop();
    await adapter.setTempo(60);
    await adapter.setSongTime(SETTER_BEAT);
    assert.deepEqual(
      await adapter.setTimeSignature(SIGNATURE.num, SIGNATURE.den),
      { sigNum: SIGNATURE.num, sigDen: SIGNATURE.den },
    );
    const initial = await waitForGrid(record, (grid) => (
      grid?.status === 'ready'
      && (grid.validityFlags & 22) === 22
      && grid.signature?.num === SIGNATURE.num
      && grid.signature?.den === SIGNATURE.den
      && coherentGrid(grid)
    ));
    const postSetter = await adapter.getTransport();
    assert.equal(postSetter.isPlaying, false);
    assert.ok(near(postSetter.beats, initial.totalPpq, 0.05));
    const absoluteNextBar = (
      Math.floor((initial.totalPpq + 1e-9) / BAR_BEATS) + 1
    ) * BAR_BEATS;
    const setterRelativeNextBar = initial.totalPpq + BAR_BEATS;
    assert.ok(initial.bar >= 1);
    assert.ok(initial.beat >= 1);
    assert.ok(initial.beatFraction >= 0 && initial.beatFraction < 1);

    const denominatorBeatPpq = 4 / SIGNATURE.den;
    const reportedBarStart = (
      initial.totalPpq
      - (initial.beat - 1) * denominatorBeatPpq
      - initial.beatFraction
    );
    const reportedNextBar = reportedBarStart + BAR_BEATS;
    const probeBeat = reportedNextBar + 0.05;
    assert.ok(near(await adapter.setSongTime(probeBeat), probeBeat, 0.01));
    const boundary = await waitForGrid(record, (grid) => (
      grid?.bar > initial.bar && coherentGrid(grid)
    ));
    const observedBoundaryStart = (
      boundary.totalPpq
      - (boundary.beat - 1) * denominatorBeatPpq
      - boundary.beatFraction
    );

    const classification = near(observedBoundaryStart, absoluteNextBar)
      ? 'absolute-song-grid'
      : near(observedBoundaryStart, setterRelativeNextBar)
        ? 'signature-setter-relative-grid'
        : 'unclassified';
    assert.notEqual(classification, 'unclassified', JSON.stringify({ initial, boundary }));
    context.diagnostic(JSON.stringify({
      setterBeat: SETTER_BEAT,
      postSetter,
      signature: SIGNATURE,
      barBeats: BAR_BEATS,
      initial,
      boundary,
      observedBoundaryStart,
      classification,
      candidates: {
        absoluteSongGrid: absoluteNextBar,
        signatureSetterRelativeGrid: setterRelativeNextBar,
      },
    }));
  } catch (error) {
    primaryError = error;
    throw error;
  } finally {
    try {
      await adapter?.stop().catch(() => {});
      await removeRuntimeHandoff();
      if (await liveIsRunning()) await resetHarnessSet(TEST_SET);
      await staging?.restoreProduction();
      if (await liveIsRunning() && observerBuild) {
        await quitVerifiedLive({
          expectedLoadedBuild: observerBuild,
          expectedSetPath: TEST_SET,
        });
      }
    } catch (cleanupError) {
      if (!primaryError) throw cleanupError;
      context.diagnostic(`cleanup after primary failure: ${cleanupError.message}`);
    }
  }
});
