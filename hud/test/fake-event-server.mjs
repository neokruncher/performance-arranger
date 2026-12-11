import { readFile } from 'node:fs/promises';
import { PlanHistory } from '../../core/model/commands.js';
import { migratePlan } from '../../core/model/sets.js';
import { normalizePlan } from '../../core/model/normalize.js';
import { createStarterShow } from '../../core/model/starter.js';
import { STANDARD_RIG_PROFILE } from '../../core/setup/rig-profile.js';
import { startLoopbackServer } from '../../device/src/server.mjs';
import { isHudEvent } from '../event-contract.js';

// The editor performanceStatus values a playing Show reports.
const SHOW_PLAYING = ['active', 'paused'];

const timelineUrl = new URL('northern-lights.timeline.json', import.meta.url);
const planUrl = new URL('../../core/fixtures/northern-lights.json', import.meta.url);

export async function loadNorthernLightsTimeline() {
  return JSON.parse(await readFile(timelineUrl, 'utf8'));
}

export async function startFakeEventServer({
  plan,
  // Part A: a Source's readiness as the runtime would report it, by bank id,
  // overriding what this fixture derives from the saved capture route. The
  // lane badge reads these, and only `needs_instrument` cannot be produced by
  // routing alone.
  sourceStatuses = {},
  port = 0,
  predecessorToken = null,
  bankRefreshDelayMs = 0,
  performanceDelayMs = 0,
  performanceResetDelayMs = 0,
  // H9: /control races a second tap. A slow control is how a performer taps
  // Continue twice before the first has answered.
  controlDelayMs = 0,
  // V1a: /state races the event stream. A slow snapshot is how the real
  // runtime produces a cue fetched before an event and applied after it.
  stateDelayMs = 0,
  // V1a: /editor/state races user operations the same way /state races events.
  editorStateDelayMs = 0,
  preflightDelayMs = 0,
  performanceFailure = null,
  preflightFailure = null,
  // P8: per-Source-Bank-id overrides for the readings the runtime observes in
  // Live (status, deviceCount). The fixture cannot know what is loaded on a
  // track, and the source-type mismatch warning is a claim about exactly that.
  sourceReadings = {},
  // S3b: a saved plan the runtime refused on load, as runtime-main publishes it.
  planLoadError = null,
  // S3d walk: discover the plan's own Assets (the Demo's Groove) instead of
  // the Northern Lights catalogue every spec is written against.
  catalogueFromPlan = false,
  // AB: a catalogue of the spec's own making (the browser's tabs and search
  // want more lanes and more look-alike names than the three above).
  assetEntries: assetEntriesOverride = null,
  // S3e: what Live read for each automation row's track after a prepare. The
  // default reads every Source Bank track with the Set's two returns (Reverb,
  // Delay) and a MIDI Rack's two macros; null is a Set not prepared yet.
  automationTargets,
  // CY2: the runtime defers a `timer` bank refresh while the transport moves;
  // this fixture defers every one, as if the Set were Running.
  deferTimerRefreshes = false,
} = {}) {
  const timeline = await loadNorthernLightsTimeline();
  const input = plan === null
    ? null
    : normalizePlan(plan ?? JSON.parse(await readFile(planUrl, 'utf8')));
  if (input) {
    for (const action of input.songs[0].parts.flatMap(({ actions }) => actions)) {
      if (input.schemaVersion === 1 && action.type === 'recordLoop' && action.durationBars > 4) {
        action.durationBars = 4;
      }
    }
  }
  const migrated = input && migratePlan(input);
  if (migrated && !migrated.ok) throw new Error(JSON.stringify(migrated.issues));
  const history = new PlanHistory(migrated?.plan ?? null);
  let preflight = { status: 'not_run', errors: [] };
  // S2e: the rail's Sources — the plan's Source Bank, or the standard profile
  // for a schema-1 fixture — with the runtime-shaped selection projected on.
  const monitorState = ({ midi = null, audio = [] } = {}) => ({
    midi,
    audio: [...audio],
    // T1: the fixture's Rig is bound; a spec that needs it unbound says so.
    bound: true,
    sources: (history.state(preflight).plan?.rig?.sourceBank ?? STANDARD_RIG_PROFILE.sourceBank)
      .map((entry) => ({
        id: entry.id, track: entry.trackAlias, type: entry.type, sound: null,
        open: midi === entry.id || audio.includes(entry.id),
        // S2f: the fixture plans nothing mid-show; a spec that needs a
        // planned-open Source publishes its own frame.
        planned: false,
      })),
  });
  let state = { ...structuredClone(timeline.frames[0].state), monitor: monitorState() };
  let performanceStatus = 'idle';
  // Rig bug 2026-09-22 (review): a refused prepare writes `error` over a Show
  // that plays on (runtime-main preparePerformance's finally), and the Show's
  // next HUD event recomputes the status from its state. This is the status
  // the Show really has while `error` stands, or null.
  let erroredOver = null;
  const showPlaying = () => SHOW_PLAYING.includes(performanceStatus) || erroredOver !== null;
  let performanceSongIndex = 0;
  const controls = [];
  // PF4/S2e: the body each control arrived with (monitor carries the selection).
  const controlBodies = [];
  let onStateRequest = null;
  let onEditorStateRequest = null;
  const performanceActions = [];
  const logs = [];
  const resets = [];
  let preflightRuns = 0;
  // Maintainer, 2026-09-21: Perform clears the takes in its way and checks again, so
  // the fake has to model a Song that STOPS holding takes once it is cleared —
  // a failure that never lifts would make any recipe look broken.
  let pendingPreflightFailure = preflightFailure;
  // P7: null means the fixture says nothing about the far hop, which is how
  // every pre-existing spec runs. A spec opts in with publishBridge().
  let bridgeStatus = null;
  let assetRefreshes = 0;
  // CY2: the `reason` each bank refresh arrived with, in order.
  const bankRefreshReasons = [];
  let assetGeneration = 1;
  let followedAssets = [];
  const planCatalogue = () => {
    const plan = history.state(preflight).plan;
    const lanes = new Map((plan?.rig?.assetLanes ?? []).map((lane) => [lane.id, lane]));
    const seen = new Map();
    for (const asset of (plan?.songs ?? []).flatMap(({ assets }) => assets)) {
      if (!asset.preparedId || seen.has(asset.preparedId)) continue;
      seen.set(asset.preparedId, {
        id: asset.preparedId, laneId: asset.laneId, track: lanes.get(asset.laneId)?.trackAlias,
        slot: asset.slot, label: asset.label ?? asset.alias,
        fileIdentitySupported: Boolean(asset.fileIdentity), fileIdentity: asset.fileIdentity ?? null,
      });
    }
    return [...seen.values()];
  };
  const assetEntries = assetEntriesOverride ?? (catalogueFromPlan ? planCatalogue() : [
    {
      id: 'asset-audio-1:0', laneId: 'asset-audio-1', track: 'ARR-A1',
      slot: 0, label: 'Drums Intro', fileIdentitySupported: true,
      fileIdentity: 'fixture:drums-intro',
    },
    {
      id: 'asset-audio-1:1', laneId: 'asset-audio-1', track: 'ARR-A1',
      slot: 1, label: 'Drums Main', fileIdentitySupported: true,
      fileIdentity: 'fixture:drums-main',
    },
    {
      id: 'asset-audio-2:0', laneId: 'asset-audio-2', track: 'ARR-A2',
      slot: 0, label: 'Crash One Shot', fileIdentitySupported: false, fileIdentity: null,
    },
  ]);
  const readTargets = () => {
    if (automationTargets !== undefined) return automationTargets;
    const sourceBank = history.state(preflight).plan?.rig?.sourceBank ?? [];
    const read = (track, type) => ({
      track,
      volume: { target: `${track}/volume`, value: 0.85 },
      pan: { target: `${track}/pan`, value: 0 },
      sends: ['Reverb', 'Delay'].map((name) => ({ name, target: `${track}/send/${name}`, value: 0 })),
      macros: (type === 'midi' ? ['Cutoff', 'Drive'] : [])
        .map((name) => ({ name, target: `${track}/macro/${name}`, value: 0 })),
    });
    return {
      Main: { track: 'Main', volume: { target: 'Main/volume', value: 0.85 } },
      ...Object.fromEntries(sourceBank.map((entry) => [entry.id, read(entry.trackAlias, entry.type)])),
    };
  };
  const editorState = () => {
    const base = history.state(preflight);
    const references = Object.fromEntries((base.plan?.songs ?? []).map((song) => {
      return [song.id, Object.fromEntries(song.assets.map((asset) => {
        const { preparedId, slot } = asset;
        const discovered = assetEntries.find(({ id }) => id === preparedId);
        return [asset.alias, {
          preparedId, laneId: asset.laneId, slot,
          status: discovered ? 'ready' : 'missing',
          ...(discovered ? { resolvedLabel: discovered.label } : {}),
        }];
      }))];
    }));
    return {
      ...base,
      planLoadError,
      ...(bridgeStatus ? { bridge: { status: bridgeStatus } } : {}),
      performanceStatus,
      // The runtime's editorState: a Show in progress, from the Show itself,
      // true under a refused prepare's `error` as well.
      showInProgress: showPlaying(),
      performanceSongId: base.plan?.songs?.[performanceSongIndex]?.id ?? null,
      automationTargets: readTargets(),
      sources: {
        status: 'ready', generation: assetGeneration,
        entries: (base.plan?.rig?.sourceBank ?? []).map((entry) => ({
          id: entry.id, trackAlias: entry.trackAlias, type: entry.type,
          status: sourceStatuses[entry.id] ?? (entry.captureInputRouting ? 'ready' : 'needs_input'),
          captureInputRouting: entry.captureInputRouting,
          captureInputSubRouting: entry.captureInputSubRouting,
          availableInputRoutings: entry.type === 'midi'
            ? ['No Input', 'All Ins', 'FromPush', 'Push2 Input']
            : ['No Input', 'Ext. In'],
          availableInputSubRoutings: entry.type === 'midi'
            ? ['All Channels']
            : ['1', '2'],
          ...(sourceReadings[entry.id] ?? {}),
        })),
        issues: [],
      },
      assets: {
        status: 'ready', generation: assetGeneration,
        catalogue: { generation: assetGeneration, rigId: base.plan?.rig?.id, entries: assetEntries },
        references, issues: [], followed: followedAssets,
      },
    };
  };
  const server = await startLoopbackServer({
    port,
    predecessorToken,
    logger: (message) => logs.push(message),
    getState: async () => {
      // V1a: the race is "snapshot asked for, event arrives, snapshot answers".
      // Firing the hook here makes that interleaving exact instead of a timing
      // coin flip that reproduces on some machines and not others.
      onStateRequest?.();
      if (stateDelayMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, stateDelayMs));
      }
      return state;
    },
    getPlan: () => history.snapshot(),
    onPlanSet: async (plan) => {
      const migration = migratePlan(plan);
      const candidate = migration.ok ? new PlanHistory(migration.plan).state() : null;
      if (!migration.ok || candidate.analysis.issues.length) {
        const error = new Error('invalid_plan');
        error.code = 'invalid_plan';
        error.details = migration.ok ? candidate.analysis.issues : migration.issues;
        throw error;
      }
      preflight = { status: 'not_run', errors: [] };
      performanceStatus = 'idle';
      performanceSongIndex = 0;
      return history.replace(migration.plan);
    },
    getEditorState: async () => {
      onEditorStateRequest?.();
      // Snapshot BEFORE the wait. A response computed after its own delay can
      // never be stale, so a fixture that does that quietly proves nothing —
      // the runtime builds its snapshot and then the response is in flight.
      const snapshot = editorState();
      if (editorStateDelayMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, editorStateDelayMs));
      }
      return snapshot;
    },
    onPlanNew: async () => {
      preflight = { status: 'not_run', errors: [] };
      performanceStatus = 'idle';
      performanceSongIndex = 0;
      history.replace(createStarterShow());
      return editorState();
    },
    onEditorCommand: async (command) => {
      history.execute(command, { automationTargets: readTargets() });
      preflight = { status: 'not_run', errors: [] };
      performanceStatus = 'idle';
      return editorState();
    },
    onEditorUndo: async () => {
      history.undo();
      preflight = { status: 'not_run', errors: [] };
      performanceStatus = 'idle';
      return editorState();
    },
    onEditorRedo: async () => {
      history.redo();
      preflight = { status: 'not_run', errors: [] };
      performanceStatus = 'idle';
      return editorState();
    },
    onPlanExport: () => history.state().serialized,
    onBankRefresh: async ({ reason } = {}) => {
      bankRefreshReasons.push(reason);
      if (deferTimerRefreshes && reason === 'timer') {
        return { deferred: true, sources: editorState().sources, assets: null, issues: [] };
      }
      assetRefreshes += 1;
      if (bankRefreshDelayMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, bankRefreshDelayMs));
      }
      assetGeneration += 1;
      const assets = {
        generation: assetGeneration,
        catalogue: {
          generation: assetGeneration,
          rigId: history.snapshot()?.rig?.id,
          entries: assetEntries,
        },
        descriptors: [], references: editorState().assets.references, issues: [],
      };
      return { sources: editorState().sources, assets, issues: [] };
    },
    onPreflight: async () => {
      preflightRuns += 1;
      // Rig bug 2026-09-22: a Show that is playing refuses a prepare, and the
      // runtime records the refusal as the failed preflight (runtime-main
      // preparePerformanceWork, then preparePerformance's finally).
      if (showPlaying()) {
        const playing = erroredOver ?? performanceStatus;
        const refusal = {
          code: 'preflight.performance_active',
          message: 'Set is active — Stop or Reset first',
          details: { state: playing === 'paused' ? 'Paused' : 'Running' },
        };
        preflight = { status: 'failed', errors: [refusal] };
        // The runtime's transient: `error` until the Show's next event. It
        // publishes no event of its own here; the editor reloads its state
        // after any refused operation and reads it then.
        erroredOver = playing;
        performanceStatus = 'error';
        const error = new Error(refusal.message);
        error.code = refusal.code;
        error.details = refusal.details;
        throw error;
      }
      if (preflightDelayMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, preflightDelayMs));
      }
      if (pendingPreflightFailure) {
        preflight = { status: 'failed', errors: [pendingPreflightFailure] };
        const error = new Error(pendingPreflightFailure.message);
        error.code = pendingPreflightFailure.code;
        error.details = pendingPreflightFailure.details ?? {};
        throw error;
      }
      preflight = { status: 'passed', errors: [] };
      return {
        status: 'passed',
        mutableSlots: history.state(preflight).analysis.mutableSlots,
        metrics: {
          activationMs: preflightDelayMs,
          phases: { sourceRefresh: 40, assetRefresh: 60, provision: 100 },
        },
      };
    },
    onRigClear: async () => {
      resets.push({ songId: '*rig*' });
      return {
        lanes: ['ARR-L1-Audio', 'ARR-L1-MIDI'],
        printTracks: ['ARR-Print'],
        scanSlots: 32,
        deleted: [
          { track: 'ARR-L1-Audio', slot: 0, name: 'Lead A · take 1' },
          { track: 'ARR-Print', slot: 0, name: 'Song take 1' },
        ],
        stopButtonsRestored: [],
      };
    },
    onResetSong: async (songId) => {
      // The runtime's resetSelectedSong refuses while a Show plays (reset.mode).
      if (showPlaying()) {
        const error = new Error('Reset Song is allowed only while Idle');
        error.code = 'reset.mode';
        error.details = { mode: 'Running' };
        throw error;
      }
      const mutableSlots = history.state(preflight).analysis.mutableSlots
        .filter((slot) => slot.songId === songId);
      resets.push({ songId, mutableSlots });
      // A cleared Song no longer holds the takes a capture-occupied refusal
      // named; when none are left the refusal lifts, as the runtime's does.
      const occupied = pendingPreflightFailure?.code === 'slot.capture_occupied'
        ? (pendingPreflightFailure.details?.occupiedCaptures ?? []).filter((take) => take.songId !== songId)
        : null;
      if (occupied) {
        pendingPreflightFailure = occupied.length
          ? {
            ...pendingPreflightFailure,
            details: { ...pendingPreflightFailure.details, occupiedCaptures: occupied },
          }
          : null;
      }
      // KR walk: a cleared Song answers with the takes it deleted, the way the
      // runtime does — the editor counts them in what it says afterwards.
      return {
        songId,
        deleted: mutableSlots.map(({ trackAlias, slot, loop }) => ({
          track: trackAlias, slot, name: loop ?? 'take',
        })),
        mutableSlots,
      };
    },
    onPerformanceStart: async () => {
      performanceActions.push('start');
      performanceStatus = 'preflight';
      if (preflight.status !== 'passed') {
        preflightRuns += 1;
        if (performanceDelayMs > 0) {
          await new Promise((resolve) => setTimeout(resolve, performanceDelayMs));
        }
        preflight = { status: 'passed', errors: [] };
      }
      if (performanceFailure) {
        performanceStatus = 'error';
        state = {
          ...state,
          performanceState: 'Idle',
          // The runtime attaches `reset` to any failed Start but lets a
          // failure name its own recovery (runtime-main 1916); the fake has
          // to do the same or a refusal that needs Restart Set cannot say so.
          recoveryAction: performanceFailure.details?.recoveryAction ?? 'reset',
          cue: { kicker: 'Error', text: performanceFailure.message, tone: 'error' },
        };
        const error = new Error(performanceFailure.message);
        error.code = performanceFailure.code;
        error.details = performanceFailure.details ?? {};
        throw error;
      }
      performanceStatus = 'active';
      const song = history.snapshot()?.songs?.[performanceSongIndex];
      state = {
        ...state,
        performanceState: 'Running',
        recoveryAction: null,
        show: {
          ...state.show,
          index: performanceSongIndex + 1,
          total: history.snapshot()?.songs?.length,
          song: song?.name,
          bpm: song?.bpm,
        },
      };
      return { started: true, state: 'Running', songId: song?.id };
    },
    onPerformanceToggle: async () => {
      const resuming = performanceStatus === 'paused';
      performanceActions.push(resuming ? 'resume' : 'pause');
      performanceStatus = resuming ? 'active' : 'paused';
      state = { ...state, performanceState: resuming ? 'Running' : 'Paused' };
      return resuming ? { resumed: true, state: 'Running' } : { paused: true, state: 'Paused' };
    },
    onPerformanceReset: async () => {
      performanceActions.push('reset');
      if (performanceResetDelayMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, performanceResetDelayMs));
      }
      performanceSongIndex = 0;
      performanceStatus = 'prepared';
      const song = history.snapshot()?.songs?.[0];
      state = {
        ...state,
        performanceState: 'Ready',
        recoveryAction: null,
        show: { ...state.show, index: 1, song: song?.name, bpm: song?.bpm },
        cue: { kicker: 'Ready', text: `Press Start for ${song?.name}`, tone: 'queued' },
      };
      return { reset: true, ready: true, songId: song?.id };
    },
    // V2: Restart Song clears only the current Song and waits at its bar 1. It
    // must never behave like Reset, which returns to the top of the Setlist —
    // performanceActions is what proves the HUD reached the right route.
    onPerformanceRestartSong: async () => {
      performanceActions.push('restart-song');
      performanceStatus = 'prepared';
      const song = history.snapshot().songs[performanceSongIndex];
      state = {
        ...state,
        performanceState: 'Ready',
        recoveryAction: null,
        cue: { kicker: 'Ready', text: `Press Start for ${song?.name}`, tone: 'queued' },
      };
      return {
        restartedSong: true, songId: song?.id, songName: song?.name, waitingForStart: true,
      };
    },
    // E4: the listen toggle at Complete. The runtime answers by flipping
    // `take.listening`; the fake does the same so the HUD's word can be judged.
    onPerformanceListen: async () => {
      performanceActions.push('listen');
      const take = state.take ?? { name: 'Northern Lights take 1', listening: false };
      // Only reachable at Complete, and the state the HUD re-reads after the
      // press must still say so or the control hides itself mid-toggle.
      state = {
        ...state,
        performanceState: 'Complete',
        take: { ...take, listening: !take.listening },
      };
      return { listening: state.take.listening, name: state.take.name };
    },
    onPerformanceNextSong: async () => {
      if (performanceSongIndex >= history.snapshot().songs.length - 1) {
        const error = new Error('Already at the last Song; press Start or choose Previous Song');
        error.code = 'song_navigation.last';
        throw error;
      }
      performanceActions.push('next-song');
      performanceSongIndex += 1;
      performanceStatus = 'prepared';
      const song = history.snapshot().songs[performanceSongIndex];
      state = {
        ...state,
        performanceState: 'Ready',
        show: { ...state.show, index: performanceSongIndex + 1, song: song.name, bpm: song.bpm },
        cue: { kicker: 'Ready', text: `Press Start for ${song.name}`, tone: 'queued' },
      };
      return { songId: song.id, songName: song.name, waitingForStart: true };
    },
    onPerformancePreviousSong: async () => {
      if (performanceSongIndex <= 0) {
        const error = new Error('Already at the first Song; press Start or choose Next Song');
        error.code = 'song_navigation.first';
        throw error;
      }
      performanceActions.push('previous-song');
      performanceSongIndex -= 1;
      performanceStatus = 'prepared';
      const song = history.snapshot().songs[performanceSongIndex];
      state = {
        ...state,
        performanceState: 'Ready',
        show: { ...state.show, index: performanceSongIndex + 1, song: song.name, bpm: song.bpm },
        cue: { kicker: 'Ready', text: `Press Start for ${song.name}`, tone: 'queued' },
      };
      return { songId: song.id, songName: song.name, waitingForStart: true };
    },
    onPerformanceSelectSong: async (index) => {
      const songs = history.snapshot()?.songs ?? [];
      if (index >= songs.length) {
        const error = new Error(`Song ${index + 1} is not in the Set`);
        error.code = 'song_selection.range';
        throw error;
      }
      performanceActions.push(`select-song:${index}`);
      performanceSongIndex = index;
      performanceStatus = 'prepared';
      const song = songs[index];
      state = {
        ...state,
        performanceState: 'Ready',
        show: { ...state.show, index: index + 1, song: song.name, songId: song.id, bpm: song.bpm },
        cue: { kicker: 'Ready', text: `Press Start for ${song.name}`, tone: 'queued' },
      };
      return { selected: true, direction: 'select', songId: song.id, songName: song.name, songIndex: index, waitingForStart: true };
    },
    onPerformanceStop: async () => {
      performanceActions.push('stop');
      const alreadyStopped = performanceStatus === 'stopped';
      performanceStatus = 'stopped';
      state = { ...state, performanceState: 'Complete' };
      return { stopped: true, alreadyStopped };
    },
    onPerformanceRestart: async () => {
      performanceActions.push('restart');
      performanceStatus = 'active';
      state = { ...state, performanceState: 'Running' };
      return { restarted: true, transportBeat: 0 };
    },
    onControl: async (control, body) => {
      controls.push(control);
      controlBodies.push(body);
      if (controlDelayMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, controlDelayMs));
      }
      // Panic lands the Show Complete before /control answers (Show.panic),
      // and the runtime records that on the editor's performanceStatus.
      // A Stop after the Show ended is refused (runtime-main activeControl).
      // Only an ENDED Show here: HUD specs press Stop over the fake's idle.
      if (control === 'panic' && ['complete', 'stopped'].includes(performanceStatus)) {
        const error = new Error('Stop is available only while a Song is running');
        error.code = 'control.not_running';
        error.details = { state: 'Complete' };
        throw error;
      }
      if (control === 'panic' && showPlaying()) {
        performanceStatus = 'complete';
        erroredOver = null;
      }
      // S2e: the runtime reports the monitor selection; the HUD shows it.
      if (control === 'monitor') {
        state = { ...state, monitor: monitorState({ midi: body?.midi ?? null, audio: body?.audio ?? [] }) };
      }
      // Maintainer, 2026-09-25/30: the runtime reports the lane mutes; the HUD shows them.
      if (control === 'laneMute') {
        const mutes = new Set(state.laneMutes ?? []);
        if (body?.muted === true) mutes.add(body.source);
        else mutes.delete(body?.source);
        state = { ...state, laneMutes: [...mutes] };
      }
      return { dispatched: control };
    },
  });

  const publishTransportClock = ({
    beat,
    observedAtUnixMs = Date.now(),
    receivedAtUnixMs = Date.now(),
    discontinuity,
  }) => server.publish({
    type: 'transportClock',
    beat,
    observedAtUnixMs,
    receivedAtUnixMs,
    ...(discontinuity ? { discontinuity } : {}),
  });

  const publishSemanticHud = (event) => {
    if (!isHudEvent(event)) {
      throw new Error(`test attempted non-production HUD event: ${event?.type}`);
    }
    // The runtime's onHudEvent recomputes the status from the Show's state
    // before the event goes out, which ends a refused prepare's `error`.
    if (erroredOver !== null) {
      performanceStatus = event.type === 'showState' && event.state === 'Complete'
        ? 'complete'
        : erroredOver;
      erroredOver = null;
    }
    server.publish(event);
  };

  const publishHud = (event) => {
    publishSemanticHud(event);
    if (Number.isFinite(event?.beat)) publishTransportClock({ beat: event.beat });
  };

  // P7: the Live bridge is the second hop behind every editor action. Moving
  // runtimeState.bridge and the published frame together mirrors runtime-main,
  // so a reload sees the same status the socket already reported.
  const publishBridge = (status) => {
    bridgeStatus = status;
    server.publish({ type: 'bridge', status });
  };

  return {
    ...server,
    // KR walk: a spec that needs the editor to believe the Set is running.
    // `over`: the status the Show really has under an `error` (a refused
    // prepare while it plays), as the runtime leaves it until its next event.
    setPerformanceStatus(status, { over = null } = {}) {
      performanceStatus = status;
      erroredOver = status === 'error' ? over : null;
    },
    get performanceStatus() { return performanceStatus; },
    // A2: a clip in a prepared slot replaced in Live, as the next scan sees it.
    // A4: what the last scan followed into the plan.
    setFollowedAssets(followed) {
      followedAssets = followed;
      assetGeneration += 1;
    },
    replaceAssetEntry(id, patch) {
      const entry = assetEntries.find((candidate) => candidate.id === id);
      if (!entry) throw new Error(`no Asset entry ${id}`);
      Object.assign(entry, patch);
      assetGeneration += 1;
    },
    publishBridge,
    publishHud,
    publishSemanticHud,
    publishTransportClock,
    controls,
    controlBodies,
    performanceActions,
    set onStateRequest(hook) { onStateRequest = hook; },
    set onEditorStateRequest(hook) { onEditorStateRequest = hook; },
    logs,
    resets,
    get preflightRuns() { return preflightRuns; },
    get assetRefreshes() { return assetRefreshes; },
    bankRefreshReasons,
    history,
    timeline,
    sendFrame(index) {
      state = {
        ...state,
        ...structuredClone(timeline.frames[index].state),
        show: { ...state.show, ...timeline.frames[index].state.show },
        part: { ...state.part, ...timeline.frames[index].state.part },
      };
      publishHud({ type: 'hudState', state });
      return state;
    },
    async replay({ speed = 1 } = {}) {
      for (let index = 0; index < timeline.frames.length; index += 1) {
        const frame = timeline.frames[index];
        if (frame.afterMs > 0) {
          await new Promise((resolve) => setTimeout(resolve, frame.afterMs / speed));
        }
        this.sendFrame(index);
      }
    },
  };
}
