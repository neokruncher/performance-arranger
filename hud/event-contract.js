import { clickWindows } from '../core/model/click-windows.js';

export const PERFORMANCE_STATES = Object.freeze([
  'Idle',
  'Preflight',
  'Ready',
  'CountIn',
  'Running',
  'Paused',
  'Holding',
  'Transitioning',
  'Complete',
  'Panic',
]);

export const HUD_EVENT_TYPES = Object.freeze([
  'actionQueued',
  'assetInventoryChanged',
  'assetQueued',
  'assetStopQueued',
  'captureComplete',
  'captureMetronomeOff',
  'captureMetronomeOn',
  'captureMonitorOpen',
  'captureMonitorRestore',
  'cue',
  'error',
  'hudState',
  'manualAsset',
  'focusFailed',
  'manualAssetStop',
  'manualOverride',
  'missingLoop',
  // S2f: the performer's monitor selection, journaled with the HUD frames.
  'monitor.performer',
  // Series OD: the session-record switch landing, and an OVERDUB window's end.
  'overdubSwitch',
  // 2026-10-01 night: Live held the switch's off to the bar line.
  'overdubOffHeld',
  'overdubComplete',
  'panic',
  'position',
  'preflight',
  'recordingCancelled',
  'recordingLaneArm',
  'rerecordFailed',
  'rerecordQueued',
  'rerecordSwapped',
  'showState',
  'songMap',
  'songReset',
  'songTransition',
  'setupMetric',
  'state',
  'takesCleared',
  'transitionPrepared',
  'transitionTempo',
  // Series TV: the variants built after a take, and a transposed PLAY held
  // for one, rejoining at the next cycle or missed.
  'variantsBuilt',
  'variantsFailed',
  'variantLate',
  'variantRejoined',
  'variantMissed',
  'warning',
]);

const HUD_EVENT_TYPE_SET = new Set(HUD_EVENT_TYPES);
const PERFORMANCE_STATE_SET = new Set(PERFORMANCE_STATES);
const EPSILON_BEATS = 1e-7;

const SETUP_PHASE_LABELS = Object.freeze({
  sourceRefresh: 'Scanning prepared Sources',
  assetRefresh: 'Refreshing prerecorded Clips',
  migration: 'Validating Set',
  compile: 'Compiling Songs',
  provision: 'Provisioning fixed Rig',
  bind: 'Verifying fixed Rig',
  songPreflight: 'Checking every Song',
  showProvision: 'Preparing performance engine',
  sourceRefreshAfterProvision: 'Rechecking prepared Sources',
  assetRefreshAfterProvision: 'Refreshing prerecorded Clips',
  clearRig: 'Clearing recorded takes',
  // PF3 / PF5 phases; labelled here in PF6, the HUD milestone.
  clearTakes: 'Clearing recorded takes',
  restoreVolume: 'Restoring Song Volume',
  reuse: 'Reusing the bound Rig',
  unfoldGroups: 'Unfolding group tracks',
  total: 'Finishing setup',
});

const EMPTY_VIEW = Object.freeze({
  performanceState: 'Idle',
  show: { index: null, total: null, song: 'Arranger', bpm: null },
  part: { name: 'Waiting for show', bar: null, bars: null, nextName: null, nextBars: null },
  cue: { kicker: 'Standby', text: 'Waiting for performance', tone: 'stopped' },
  now: [],
  next: [],
  metronome: { enabled: false, passage: null },
  assignment: null,
  transition: { status: 'Idle', songId: null },
  songMap: null,
  // F12a: takes kept by a lenient preparation, reported for the editor; the
  // HUD's Ready tap is always Start.
  takesPresent: false,
  // E4: the whole-song print of the run that just ended — `{ name, listening }`
  // — or null. The HUD offers one control at Complete that plays it back
  // rather than the RESTART SONG that deletes it.
  take: null,
  recoveryAction: null,
  message: null,
  // S2e: the runtime's monitor selection — the HUD's rail shows it and never
  // decides it. `midi` is one Source id or null (a radio), `audio` any Source
  // ids (toggles). `sources` is the plan's Source Bank in Source order:
  // `{ id, track, type, sound, open }` — `track` is the name Live shows,
  // `sound` the current Song's Rack chain for a MIDI Source (S2c) or null,
  // `open` whether the selection holds that Source. T1: `bound` is whether
  // the Rig is bound; the rail greys itself until it is.
  monitor: { midi: null, audio: [], bound: false, sources: [] },
  // Maintainer, 2026-09-25/30: the Song Source aliases whose lanes the performer
  // muted. The runtime decides and reads back; the HUD only shows it.
  laneMutes: [],
});

// F8a: kinds worth a mark on the performer song strip — capture dots,
// loop playback spans, and asset diamonds. Automation stays invisible.
const SONG_MAP_MARKER_KINDS = new Set([
  'recordLoop',
  'playLoop',
  'overdubLoop',
  'stopLoop',
  'launchClip',
  'stopAsset',
  'triggerOneShot',
  'monitorOn',
  'monitorOff',
]);

// Live-smoke Finding A: a record with onFinish 'play' keeps its loop
// audibly playing after the capture window with NO further scheduled event.
// The lane must still show that playback, so the map synthesizes a play
// span from the capture end to the loop's next silencer — an explicit stop,
// a play hand-off (which draws its own span), a monophonic re-capture on
// the source (fixed-pool only) — or the end of the song, across parts.
function synthesizeSustainedPlaySpans(compiled) {
  const totalBars = compiled.song.totalBars;
  const events = compiled.parts.flatMap((part) => part.events ?? []);
  const monophonic = Boolean(compiled.laneMap);
  const spans = [];
  for (const event of events) {
    if (event.kind !== 'recordLoop' || event.onFinish !== 'play') continue;
    if (!Number.isInteger(event.durationBars)) continue;
    const startBar = event.songBar + event.durationBars;
    if (startBar > totalBars) continue;
    const endBar = events.reduce((earliest, candidate) => {
      if (candidate === event) return earliest;
      if (!(candidate.songBar >= startBar && candidate.songBar < earliest)) return earliest;
      const sameLoop = candidate.source === event.source && candidate.loop === event.loop;
      // Maintainer, 2026-10-01: a DUB joined to its REC drew as this dim span —
      // the OVERDUB marker draws its own (hatched) block, so it ends the
      // synthesized one exactly as a PLAY hand-off does.
      const silences = (candidate.kind === 'stopLoop' && sameLoop)
        || (candidate.kind === 'stopSourceLoops' && candidate.source === event.source)
        || (candidate.kind === 'playLoop' && sameLoop)
        || (candidate.kind === 'overdubLoop' && sameLoop)
        || (candidate.kind === 'recordLoop' && monophonic && candidate.source === event.source);
      return silences ? candidate.songBar : earliest;
    }, totalBars + 1);
    if (endBar <= startBar) continue;
    const partIndex = compiled.parts.findIndex((part) => (
      startBar >= part.startBar && startBar < part.startBar + part.bars
    ));
    if (partIndex < 0) continue;
    const part = compiled.parts[partIndex];
    spans.push({
      partIndex,
      partId: part.id,
      kind: 'playLoop',
      bar: startBar - part.startBar + 1,
      songBar: startBar,
      source: event.source,
      loop: event.loop,
      durationBars: endBar - startBar,
      synthetic: true,
    });
  }
  return spans;
}

/**
 * HP4 (proved 2026-09-17, `device/src/hud-state.test.js`): a marker's `source`
 * is the action's alias — the model's identity — and the lane used to be
 * labelled with it directly. Renaming the Bank card changes what the editor
 * shows (`songSourceName`, T6) and not the alias, so the editor said `Guitar`
 * while the lane still said `Loop 1`, with nothing to reconcile them.
 *
 * `sourceNames` is the answer, resolved once by `shownSourceNames` in
 * `core/model/source-name.js` and passed in by the runtime, which is the only
 * place the Song and the Rig's Source Bank are both in hand. This file keeps
 * no imports of its own on purpose — it is served to the browser and bundled
 * into the runtime — so it takes the resolved names rather than resolving
 * them. A marker only carries `sourceName` when it differs from the alias;
 * the HUD falls back to `source`.
 */
export function deriveSongMap(compiled, planSong = null, sourceNames = null, sourceTracks = null) {
  const song = compiled?.song;
  if (!song || !Array.isArray(compiled.parts)) return null;
  const partNames = new Map((planSong?.parts ?? []).map((part) => [part.id, part.name]));
  const { num, den } = song.timeSig ?? {};
  const barBeats = num > 0 && den > 0 ? (num * 4) / den : 4;
  const parts = compiled.parts.map((part) => ({
    id: part.id,
    name: partNames.get(part.id) ?? part.id,
    occurrence: part.occurrence,
    bars: part.bars,
    startBar: part.startBar,
  }));
  const markers = compiled.parts.flatMap((part, partIndex) => (part.events ?? [])
    .filter(({ kind }) => SONG_MAP_MARKER_KINDS.has(kind))
    .map((event) => ({
      partIndex,
      partId: part.id,
      kind: event.kind,
      bar: event.bar,
      songBar: event.songBar,
      ...(event.source !== undefined ? { source: event.source } : {}),
      ...(event.loop !== undefined ? { loop: event.loop } : {}),
      ...(event.asset !== undefined ? { asset: event.asset } : {}),
      ...(event.label !== undefined ? { label: event.label } : {}),
      ...(Number.isInteger(event.durationBars) ? { durationBars: event.durationBars } : {}),
      ...(event.synthetic ? { synthetic: true } : {}),
    })));
  markers.push(...synthesizeSustainedPlaySpans(compiled));
  markers.sort((left, right) => left.songBar - right.songBar);
  // Maintainer, 2026-09-18: the Click row draws the windows the runtime will
  // actually open — the Song's capture-click mode plus its CLICK blocks —
  // from the one function the engine uses (core/model/click-windows.js), in
  // Song bars, clipped to the Song (the count-in bar is bar 0).
  const events = compiled.parts.flatMap((part) => part.events ?? []);
  const span = (event) => ({ start: event.songBar, end: event.songBar + (event.durationBars ?? 1) });
  const clickWindowBars = clickWindows({
    mode: song.captureMetronome,
    // Series OD: an OVERDUB window is a capture passage for the click.
    records: events.filter(({ kind }) => kind === 'recordLoop' || kind === 'overdubLoop').map(span),
    forced: events.filter(({ kind }) => kind === 'metronome').map(span),
    song: { start: 1, end: (song.totalBars ?? 0) + 1 },
  }).map(({ start, end }) => ({ startBar: Math.max(1, start), endBar: Math.min(end, (song.totalBars ?? 0) + 1) }))
    .filter(({ startBar, endBar }) => endBar > startBar)
    .map(({ startBar, endBar }) => ({ startBar, bars: endBar - startBar }));
  // HP4: the label a lane reads, where it is not already the alias. Applied
  // after the synthesized play spans are pushed, so those carry it too.
  const shown = sourceNames instanceof Map
    ? sourceNames
    : new Map(Object.entries(sourceNames ?? {}));
  for (const marker of markers) {
    const name = shown.get(marker.source);
    if (typeof name === 'string' && name && name !== marker.source) marker.sourceName = name;
  }
  // Maintainer, 2026-09-25: the Live track each Source lane plays on, by alias, so
  // the lane can say `M5` (`core/model/source-name.js` shownSourceTracks).
  const tracks = Object.fromEntries([...(sourceTracks instanceof Map
    ? sourceTracks
    : new Map(Object.entries(sourceTracks ?? {})))]
    .filter(([, track]) => typeof track === 'string' && track));
  return {
    songId: song.id,
    songName: song.name,
    bpm: song.bpm,
    timeSig: { num, den },
    barBeats,
    totalBars: song.totalBars,
    parts,
    markers,
    clickWindows: clickWindowBars,
    ...(Object.keys(tracks).length ? { sourceTracks: tracks } : {}),
    // F12d: the song's follow action at its end, read by the status line.
    follow: planSong?.transition?.mode ?? null,
  };
}

export function createHudView() {
  return structuredClone(EMPTY_VIEW);
}

export function isHudEvent(event) {
  return Boolean(event && typeof event === 'object' && HUD_EVENT_TYPE_SET.has(event.type));
}

export function mergeHudView(view, candidate) {
  if (!candidate || typeof candidate !== 'object') return view;
  return {
    ...view,
    ...candidate,
    show: { ...view.show, ...candidate.show },
    part: { ...view.part, ...candidate.part },
    cue: candidate.cue === null ? null : { ...view.cue, ...candidate.cue },
    now: Array.isArray(candidate.now) ? candidate.now.map((row) => ({ ...row })) : view.now,
    next: Array.isArray(candidate.next) ? candidate.next.map((row) => ({ ...row })) : view.next,
    metronome: { ...view.metronome, ...candidate.metronome },
    assignment: candidate.assignment === undefined ? view.assignment : candidate.assignment,
    transition: { ...view.transition, ...candidate.transition },
    songMap: candidate.songMap === undefined ? view.songMap ?? null : candidate.songMap,
    laneMutes: Array.isArray(candidate.laneMutes) ? [...candidate.laneMutes] : view.laneMutes ?? [],
    monitor: candidate.monitor === undefined || candidate.monitor === null
      ? view.monitor
      : {
        midi: candidate.monitor.midi ?? null,
        audio: Array.isArray(candidate.monitor.audio) ? [...candidate.monitor.audio] : [],
        bound: candidate.monitor.bound === true,
        sources: Array.isArray(candidate.monitor.sources)
          ? candidate.monitor.sources.map((source) => ({ ...source }))
          : [],
      },
  };
}

function actionLabel(event) {
  return event.assetLabel
    ?? event.loop
    ?? event.asset
    ?? event.source
    ?? event.actionId
    ?? 'Action';
}

function actionKey(event) {
  return [
    event.laneLabel ?? event.source ?? event.asset ?? '',
    event.loop ?? event.asset ?? event.actionId ?? '',
  ].join('\u0000');
}

function queuedStatus(event) {
  const finiteBars = Number.isInteger(event.durationBars)
    ? `${event.durationBars} bar${event.durationBars === 1 ? '' : 's'}`
    : null;
  return ({
    recordLoop: `Record ${finiteBars ?? '1 bar'} · 1 capture cycle`,
    playLoop: finiteBars ? `Play ${finiteBars}` : 'Play until Stop',
    overdubLoop: `Overdub ${finiteBars ?? '1 bar'}`,
    stopLoop: 'Stop',
    stopSourceLoops: 'Stop source',
    monitorOn: 'Monitor on',
    monitorOff: 'Monitor off',
    launchClip: finiteBars ? `Play asset ${finiteBars}` : 'Play asset until Stop',
    stopAsset: 'Stop asset',
    triggerOneShot: 'Trigger asset once',
  })[event.kind] ?? event.kind;
}

function actionTone(kind, active) {
  if (active) {
    return ({
      recordLoop: 'recording',
      overdubLoop: 'recording',
      playLoop: 'playing',
      launchClip: 'playing',
      triggerOneShot: 'playing',
      monitorOn: 'monitoring',
      monitorOff: 'stopped',
      stopLoop: 'stopped',
      stopSourceLoops: 'stopped',
      stopAsset: 'stopped',
    })[kind] ?? 'playing';
  }
  return ({
    recordLoop: 'imminent',
    overdubLoop: 'imminent',
    monitorOn: 'monitoring',
    monitorOff: 'stopped',
  })[kind] ?? 'queued';
}

function activeStatus(kind) {
  return ({
    recordLoop: 'Recording',
    overdubLoop: 'Overdubbing',
    playLoop: 'Playing',
    launchClip: 'Playing',
    triggerOneShot: 'Triggered',
    monitorOn: 'Monitoring',
    monitorOff: 'Stopped',
    stopLoop: 'Stopped',
    stopSourceLoops: 'Stopped',
    stopAsset: 'Stopped',
  })[kind] ?? 'Active';
}

function actionRow(event, active = false) {
  return {
    label: actionLabel(event),
    // F12d: the status line names the lane (source) and the loop, never an id.
    source: event.source ?? null,
    laneLabel: event.laneLabel ?? null,
    status: active ? activeStatus(event.kind) : queuedStatus(event),
    tone: actionTone(event.kind, active),
    actionKey: actionKey(event),
    actionId: event.actionId ?? null,
    kind: event.kind,
    targetBeat: event.targetBeat,
    durationBars: Number.isInteger(event.durationBars) ? event.durationBars : null,
  };
}

function advanceActions(view, beat) {
  if (!Number.isFinite(beat)) return view;
  const due = view.next.filter(({ targetBeat }) => (
    Number.isFinite(targetBeat) && targetBeat <= beat + EPSILON_BEATS
  ));
  if (!due.length) return view;
  const now = [...view.now];
  for (const row of due) {
    const index = now.findIndex(({ actionKey: key }) => key === row.actionKey);
    const active = { ...row, status: activeStatus(row.kind), tone: actionTone(row.kind, true) };
    if (index >= 0) now[index] = active;
    else now.push(active);
  }
  // C11 F7R (live-found): an 'Up next' warning cue must not outlive its
  // action — when THE WARNED action goes active, the cue follows it. An
  // unrelated action activating first leaves the cue standing.
  const cueActionId = view.cue?.kicker === 'Up next' ? view.cue.actionId ?? null : null;
  const activated = view.cue?.kicker === 'Up next'
    ? (cueActionId ? due.find((row) => row.actionId === cueActionId) : due[0])
    : undefined;
  const cue = activated
    ? {
      kicker: 'Now',
      text: `${activeStatus(activated.kind)} · ${activated.label}`,
      tone: actionTone(activated.kind, true),
      barsUntil: 0,
    }
    : view.cue;
  return {
    ...view,
    now,
    next: view.next.filter((row) => !due.includes(row)),
    cue,
  };
}

function partNameFor(view, partId) {
  if (partId == null) return null;
  return (view.songMap?.parts ?? []).find(({ id }) => id === partId)?.name ?? partId;
}

function withError(view, text, recoveryAction) {
  const message = String(text ?? 'Performance resource unavailable');
  return mergeHudView(view, {
    cue: { kicker: 'Error', text: message, tone: 'error' },
    message: { text: message, tone: 'error' },
    ...(recoveryAction === undefined ? {} : { recoveryAction }),
  });
}

export function reduceHudEvent(current, event) {
  let view = current ?? createHudView();
  if (!isHudEvent(event)) return view;
  if (event.type === 'hudState') {
    // PFR (2026-09-08): the runtime's snapshot never carries a toast (its
    // message is null); a snapshot must not cut short the toast the event
    // itself raised a moment ago. The toast timer owns its own clearing.
    const candidate = event.state?.message === null
      ? (({ message, ...rest }) => rest)(event.state)
      : event.state;
    const candidateState = candidate?.performanceState;
    return mergeHudView(view, (
      view.performanceState === 'Panic'
      && candidateState !== undefined
      && !['Panic', 'Complete'].includes(candidateState)
    ) ? { ...candidate, performanceState: 'Panic' } : candidate);
  }
  if (event.type === 'songMap') return mergeHudView(view, { songMap: event.songMap ?? null });
  if (event.type === 'state' && PERFORMANCE_STATE_SET.has(event.state)) {
    const state = view.performanceState === 'Panic'
      && !['Panic', 'Complete'].includes(event.state)
      ? 'Panic'
      : event.state;
    return mergeHudView(view, {
      performanceState: state,
      ...(event.recoveryAction === undefined ? {} : { recoveryAction: event.recoveryAction }),
      ...(event.state === 'CountIn' ? {
        part: { name: partNameFor(view, event.partId) ?? view.part?.name },
        cue: {
          kicker: 'Count in',
          text: event.partId ? `Prepare ${partNameFor(view, event.partId)}` : 'Prepare first capture',
          tone: 'imminent',
          barsUntil: event.countInBars ?? 1,
        },
      } : {}),
      ...(event.state === 'Running' && view.cue?.kicker === 'Count in'
        ? { cue: null }
        : {}),
    });
  }
  if (event.type === 'showState' && PERFORMANCE_STATE_SET.has(event.state)) {
    const state = view.performanceState === 'Panic'
      && !['Panic', 'Complete'].includes(event.state)
      ? 'Panic'
      : event.state;
    return mergeHudView(view, {
      performanceState: state,
      ...(event.recoveryAction === undefined ? {} : { recoveryAction: event.recoveryAction }),
    });
  }
  if (event.type === 'position') {
    view = mergeHudView(view, {
      part: {
        name: event.partName ?? view.part?.name ?? event.partId,
        bar: event.partBar,
        bars: event.partBars,
        nextName: event.nextPartName ?? view.part?.nextName ?? event.nextPartId ?? null,
        nextBars: event.nextPartBars ?? null,
      },
    });
    return advanceActions(view, event.beat);
  }
  if (event.type === 'preflight') {
    if (event.status === 'failed') {
      return withError(view, event.message ?? 'Preflight failed', event.recoveryAction);
    }
    // T1: the prepare on Set open ends in one of these. `prepared` is Ready
    // without a checked preflight (Start runs the song check); `not_run` is a
    // quiet failure back to Idle — the editor says why, the HUD never toasts.
    if (event.status === 'prepared') {
      return mergeHudView(view, {
        performanceState: 'Ready',
        recoveryAction: null,
        message: null,
        cue: {
          kicker: 'Ready',
          text: `Press Start for ${view.show?.song ?? 'the selected Song'}`,
          tone: 'queued',
        },
      });
    }
    if (event.status === 'not_run') {
      return mergeHudView(view, {
        performanceState: 'Idle',
        cue: { kicker: 'Standby', text: 'Press Start to prepare the Rig', tone: 'stopped' },
      });
    }
    return mergeHudView(view, {
      performanceState: event.status === 'passed' ? 'Ready' : 'Preflight',
      recoveryAction: null,
      ...(event.status === 'passed' ? { message: null } : {}),
      cue: {
        kicker: event.status === 'passed' ? 'Ready' : 'Checking',
        text: event.status === 'passed' ? 'Rig and song preflight passed' : 'Prepared Rig and song',
        tone: event.status === 'passed' ? 'playing' : 'queued',
      },
    });
  }
  if (event.type === 'setupMetric') {
    if (event.status !== 'started') return view;
    const resetting = event.operation === 'reset';
    return mergeHudView(view, {
      cue: {
        // PF6 vocabulary: Reset is "Restart Set" on the HUD.
        kicker: resetting ? 'Restarting set' : 'Preparing',
        text: event.label ?? SETUP_PHASE_LABELS[event.phase] ?? `Setup · ${event.phase}`,
        tone: 'queued',
      },
    });
  }
  if (event.type === 'warning') {
    return mergeHudView(view, {
      cue: {
        kicker: 'Up next',
        text: event.text ?? 'Upcoming action',
        tone: event.tone ?? 'warning',
        barsUntil: Number.isInteger(event.warningBars) ? event.warningBars : undefined,
        actionId: event.actionId ?? null,
      },
    });
  }
  if (event.type === 'cue') {
    return mergeHudView(view, {
      cue: { kicker: 'Now', text: event.text, tone: event.tone ?? 'queued', barsUntil: 0 },
    });
  }
  // F12d: the passage click is telemetry — recorded in the view, never a
  // message on the performer's screen.
  if (event.type === 'captureMetronomeOn') {
    return mergeHudView(view, {
      metronome: { enabled: true, passage: { startBeat: event.startBeat, endBeat: event.endBeat } },
    });
  }
  // Live-smoke Finding B: a fixed-length capture window's END is not a
  // scheduled event boundary, so the engine emits captureComplete there.
  // The red RECORDING pill must not outlive the capture: it becomes a green
  // PLAYING pill (onFinish 'play') or leaves the board (onFinish 'store').
  // This also releases the recording condition driving the beat lamp's REC
  // mode and the layout caption's "recording" word.
  if (event.type === 'captureComplete') {
    const label = event.loop ?? event.source;
    const matches = (row) => row.kind === 'recordLoop' && (
      event.actionId != null && row.actionId != null
        ? row.actionId === event.actionId
        : row.label === label
    );
    if (!view.now.some(matches)) return view;
    const plays = event.onFinish === 'play';
    const now = view.now.flatMap((row) => (matches(row)
      ? (plays ? [{ ...row, kind: 'playLoop', status: 'Playing', tone: 'playing' }] : [])
      : [row]));
    const cue = view.cue?.tone === 'recording' && view.cue?.text === `Recording · ${label}`
      ? {
        kicker: 'Now',
        text: `${plays ? 'Playing' : 'Stored'} · ${label}`,
        tone: plays ? 'playing' : 'stopped',
        barsUntil: 0,
      }
      : undefined;
    return mergeHudView(view, { now, ...(cue ? { cue } : {}) });
  }
  // Series OD: an OVERDUB window's end returns its row to PLAYING — the loop
  // plays on with the notes it took — and releases the record tone.
  if (event.type === 'overdubComplete') {
    const matches = (row) => row.kind === 'overdubLoop' && (
      event.actionId != null && row.actionId != null
        ? row.actionId === event.actionId
        : row.label === (event.loop ?? event.source)
    );
    if (!view.now.some(matches)) return view;
    const now = view.now.map((row) => (matches(row)
      ? { ...row, kind: 'playLoop', status: 'Playing', tone: 'playing' }
      : row));
    return mergeHudView(view, { now });
  }
  if (event.type === 'captureMetronomeOff') {
    return mergeHudView(view, { metronome: { enabled: false, passage: null } });
  }
  // C11 F7a: capture-window monitoring is informational — the performer
  // hears it; the HUD only records it. Never a cue, never an error. Windows
  // for different sources can overlap, so the state is a set, not a scalar.
  if (event.type === 'captureMonitorOpen' || event.type === 'captureMonitorRestore') {
    const openSources = new Set(view.captureMonitor?.openSources ?? []);
    if (event.source) {
      if (event.type === 'captureMonitorOpen') openSources.add(event.source);
      else openSources.delete(event.source);
    }
    return mergeHudView(view, {
      captureMonitor: { open: openSources.size > 0, openSources: [...openSources] },
    });
  }
  if (event.type === 'actionQueued') {
    const row = actionRow(event);
    const next = view.next.filter(({ actionKey: key }) => key !== row.actionKey);
    next.push(row);
    next.sort((left, right) => (left.targetBeat ?? Infinity) - (right.targetBeat ?? Infinity));
    view = mergeHudView(view, {
      assignment: {
        source: event.source,
        loop: event.loop,
        asset: event.asset,
        assetLabel: event.assetLabel,
        sourceBankLabel: event.sourceBankLabel,
        laneLabel: event.laneLabel,
        slot: event.slot,
      },
      next,
    });
    return advanceActions(view, event.beat);
  }
  if (event.type === 'assetInventoryChanged') {
    return mergeHudView(view, {
      message: { text: 'Prerecorded Clip list changed · run Preflight again', tone: 'warning' },
    });
  }
  if (event.type === 'songTransition') {
    // F12d: the song's name, never its id — the runtime publishes the
    // target song's map before the transition event.
    const name = view.songMap?.songId === event.to
      ? view.songMap.songName ?? event.to
      : event.to;
    return mergeHudView(view, {
      performanceState: 'Transitioning',
      transition: { status: 'Preparing', songId: event.to },
      cue: { kicker: 'Transition', text: `Preparing ${name}`, tone: 'queued' },
    });
  }
  // F12d: "routes and slot bank ready" and "mutable capture slots reset" were
  // engineering telemetry; the transition state is kept, no message.
  if (event.type === 'transitionPrepared') {
    return mergeHudView(view, { transition: { status: 'Ready', songId: event.songId } });
  }
  if (event.type === 'songReset') return view;
  if (event.type === 'manualOverride') {
    return mergeHudView(view, {
      message: { text: `Manual override · ${event.target}`, tone: 'override' },
    });
  }
  if (event.type === 'panic') {
    // F8b: internally panic; the performer reads "Stopped".
    return mergeHudView(view, {
      performanceState: 'Panic',
      metronome: { enabled: false, passage: null },
      cue: {
        kicker: 'Stopped',
        text: 'Controlled lanes stopped · input monitoring preserved',
        tone: 'error',
      },
      next: [],
    });
  }
  if (event.type === 'error' && event.code === 'asset_preflight_stale') {
    return mergeHudView(view, {
      message: { text: 'Prerecorded Clip list changed · run Preflight again', tone: 'warning' },
    });
  }
  // V3: a Loop with nothing recorded in it is a normal thing to meet mid-show —
  // a take was cancelled, or Restart Song cleared it — so it reads as a warning
  // that names the Loop and moves on. It used to fall through to the error
  // branch below and render `event.message`, which the engine does not set on
  // this event; the performer got `undefined`, or engine wording like "bulk
  // slot launch requires an existing clip".
  // H8: Push did not follow to the Source being captured. A message, not a
  // cue - the performer's "Up next" must survive - and a warning, not an
  // error: the take can still happen once the track is selected by hand,
  // which is exactly what the text tells them to do.
  // 2026-10-01 night (the maintainer's rig): Live held the overdub's off to the bar
  // line because a track was recording a new clip. One amber line naming it,
  // instead of a red read-back toast on every retry.
  if (event.type === 'overdubOffHeld') {
    const tracks = Array.isArray(event.tracks) ? event.tracks.filter(Boolean) : [];
    return mergeHudView(view, {
      message: {
        text: tracks.length
          ? `Live held session record to the bar line · ${tracks.join(', ')} was recording a new clip`
          : 'Live held session record to the bar line',
        tone: 'warning',
      },
    });
  }
  if (event.type === 'focusFailed') {
    const where = [event.source, event.track].filter(Boolean).join(' · ');
    return mergeHudView(view, {
      message: {
        text: where
          ? `Push did not follow to ${where} · select the track by hand`
          : 'Push did not follow the capture · select the Source track by hand',
        tone: 'warning',
      },
    });
  }
  // B1 (2026-09-22): Start cleared the recorded takes that were the only thing
  // in its way. Said once, so the performer knows why a take is gone.
  if (event.type === 'takesCleared') {
    const songs = Array.isArray(event.songs) ? event.songs.filter(Boolean) : [];
    const where = songs.length > 1
      ? `${songs.slice(0, -1).join(', ')} and ${songs.at(-1)}`
      : songs[0] ?? 'another Song';
    const count = Number.isInteger(event.count) && event.count > 0 ? `${event.count} ` : '';
    return mergeHudView(view, {
      message: {
        text: `Cleared ${count}recorded take${event.count === 1 ? '' : 's'} on ${where}`,
        tone: 'warning',
      },
    });
  }
  if (event.type === 'missingLoop') {
    const named = [event.source, event.loop].filter(Boolean).join(' · ');
    return mergeHudView(view, {
      message: {
        text: named ? `Nothing recorded on ${named} · skipped` : 'A Loop was empty · skipped',
        tone: 'warning',
      },
    });
  }
  if (event.type === 'error' || event.type === 'rerecordFailed') {
    return withError(view, event.message ?? event.text, event.recoveryAction);
  }
  return view;
}
