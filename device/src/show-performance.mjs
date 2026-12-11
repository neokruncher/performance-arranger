import { AdapterError } from '../../core/adapter/adapter.js';
import { compileSong } from '../../core/compile/compile.js';
import { migratePlanV1 } from '../../core/model/migrate.js';
import { HudEventLog } from '../../core/sched/events.js';
import {
  createPreflightReadCache,
  preflightRig,
  preflightSong,
} from '../../core/setup/preflight.js';
import { provisionRig } from '../../core/setup/provision.js';
import { ShowEngine } from '../../core/show/show.js';
import { savedVariationsFor } from './saved-variations-read.mjs';

function requireFixedShow(show) {
  const migration = migratePlanV1(show);
  if (!migration.ok) {
    throw new AdapterError('migration.failed', 'Show cannot be assigned to the fixed Rig Profile', {
      issues: migration.issues,
    });
  }
  return migration.plan;
}

function requirePreflight(result, code, message, details = {}) {
  if (result.ok) return result;
  throw new AdapterError(code, message, { ...details, issues: result.issues });
}

function duration(startedAt) {
  return performance.now() - startedAt;
}

function attachSetupMetrics(error, setupMetrics) {
  const details = error?.details && typeof error.details === 'object'
    ? error.details
    : {};
  error.details = { ...details, setupMetrics: structuredClone(setupMetrics) };
}

export function provisioningRoutes(fixedShow, compiledSongs, printEnabled) {
  const activeSourceBankIds = new Set(compiledSongs.flatMap(({ song }) => (
    song.sources.map(({ sourceBankId }) => sourceBankId)
  )));
  const routes = Object.fromEntries((fixedShow.rig.sourceBank ?? [])
    .filter(({ id, type }) => type === 'midi' && !activeSourceBankIds.has(id))
    .map(({ id }) => [id, { outputRouting: '' }]));
  if (printEnabled && fixedShow.rig.showPrint) {
    routes[fixedShow.rig.showPrint.id] = { inputRouting: 'Resampling' };
  }
  return routes;
}

export async function provisionShowPerformance({
  adapter,
  show,
  countInBars = 1,
  printEnabled = true,
  clock,
  onHudEvent,
  onSetupMetric,
  allowOccupiedCaptureSlots = false,
  startSongIndex = 0,
  onBridgeFailure,
  monotonicNow,
  preparedShow,
  compiledSongs: suppliedCompiledSongs,
  provisioningPlan,
  preflightSlotReadbacks = [],
  // PF3: cached provisioning output from the Set's one full build. With it,
  // provision and bind are skipped and only the song preflight runs; the
  // engine binds to the same Rig it was bound to before.
  reuseSetup,
} = {}) {
  const activationStartedAt = performance.now();
  const setupMetrics = { phases: {}, transitionPreparationMs: [], transitionPhases: [] };
  onSetupMetric?.({ phase: 'total', status: 'started' });
  const measure = async (name, operation, detail = () => ({})) => {
    const startedAt = performance.now();
    let failure;
    let result;
    onSetupMetric?.({ phase: name, status: 'started' });
    try {
      result = await operation();
      return result;
    } catch (error) {
      failure = error;
      throw error;
    } finally {
      setupMetrics.phases[name] = duration(startedAt);
      if (failure) attachSetupMetrics(failure, setupMetrics);
      onSetupMetric?.({
        phase: name,
        status: failure ? 'failed' : 'completed',
        durationMs: setupMetrics.phases[name],
        ...(failure ? {} : detail(result)),
      });
    }
  };
  let engine;
  let failure;
  try {
    const fixedShow = await measure('migration', async () => preparedShow ?? requireFixedShow(show));
    const compiledSongs = await measure('compile', async () => suppliedCompiledSongs
      ?? fixedShow.songs.map((song) => (
        compileSong(song, { schemaVersion: 2, rig: fixedShow.rig })
      )));
    if (reuseSetup && reuseSetup.plan?.kind !== 'fixed-rig') {
      throw new AdapterError('show.reuse_setup', 'reuseSetup must be fixed-Rig provisioning output');
    }
    // PF5: Live refuses to select a track inside a folded group, and Push
    // follows the selection; every prepare unfolds every group, on the full
    // build and on reuse alike, because a fold can change by hand between
    // runs. One read per track.
    const unfoldedGroups = await measure('unfoldGroups', async () => (
      typeof adapter.unfoldGroupTracks === 'function'
        ? (await adapter.unfoldGroupTracks())?.unfolded ?? []
        : []
    ), (unfolded) => ({ unfolded }));
    setupMetrics.unfoldedGroups = unfoldedGroups;
    const setup = reuseSetup ?? await measure('provision', () => provisionRig(
      adapter,
      fixedShow.rig,
      compiledSongs,
      {
        mode: 'Idle',
        printEnabled,
        routes: provisioningRoutes(fixedShow, compiledSongs, printEnabled),
        provisioningPlan,
      },
    ));
    const completedCapturesBySong = {};
    const occupiedCaptureSlotsBySong = {};
    const readCache = createPreflightReadCache(adapter, {
      tracks: setup.tracks,
      slotReadbacks: preflightSlotReadbacks,
    });
    if (!reuseSetup) {
      await measure('bind', async () => requirePreflight(
        await preflightRig(adapter, setup, { readCache }),
        'preflight.rig',
        'prepared fixed Rig failed preflight',
      ));
    }
    await measure('songPreflight', async () => {
      const results = await Promise.all(compiledSongs.map((compiled, index) => preflightSong(
        adapter,
        compiled,
        setup,
        {
          requireNextSong: index < compiledSongs.length - 1,
          nextSongId: compiledSongs[index + 1]?.song.id,
          allowOccupiedCaptureSlots,
          readCache,
        },
      )));
      results.forEach((candidate, index) => {
        const compiled = compiledSongs[index];
        const result = requirePreflight(
          candidate,
          'preflight.song',
          'prepared song bank failed preflight',
          { songId: compiled.song.id },
        );
        if (allowOccupiedCaptureSlots) {
          occupiedCaptureSlotsBySong[compiled.song.id] = (result.occupiedCaptures ?? [])
            .map(({ laneId, slot }) => `${laneId}:${slot}`);
          const occupied = new Set((result.occupiedCaptures ?? []).filter(({ loop }) => loop)
            .map(({ source, loop }) => `${source}\u0000${loop}`));
          completedCapturesBySong[compiled.song.id] = (compiled.recordingReservations ?? [])
            .filter(({ source, loop }) => occupied.has(`${source}\u0000${loop}`))
            .map(({ actionId }) => actionId);
        }
      });
    });

    const hud = new HudEventLog();
    if (onHudEvent) hud.subscribe(onHudEvent);
    engine = new ShowEngine({
      adapter,
      show: fixedShow,
      hud,
      countInBars,
      printEnabled,
      fixedSetup: setup,
      setupMetrics,
      completedCapturesBySong,
      occupiedCaptureSlotsBySong,
      startSongIndex,
      clock,
      // K4: a recalled variation is compared with the saved Set's values.
      savedVariations: savedVariationsFor(adapter),
      ...(monotonicNow ? { monotonicNow } : {}),
      ...(onBridgeFailure ? { onBridgeFailure } : {}),
    });
  } catch (error) {
    failure = error;
    throw error;
  } finally {
    setupMetrics.activationMs = duration(activationStartedAt);
    setupMetrics.phases.total = setupMetrics.activationMs;
    if (failure) attachSetupMetrics(failure, setupMetrics);
    onSetupMetric?.({
      phase: 'total',
      status: failure ? 'failed' : 'completed',
      durationMs: setupMetrics.activationMs,
    });
  }
  return engine;
}
