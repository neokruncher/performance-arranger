import { compileSong } from '../compile/compile.js';
import { assessShowRigCapacity } from '../setup/rig-profile.js';
import { allocateSongSlotBanks } from '../setup/slot-banks.js';
import { validatePlan } from './schema.js';
import { CAPTURE_ACTIONS } from './types.js';

function issue(path, code, message, details) {
  return { path, code, message, ...(details ? { details } : {}) };
}

function stableValue(value) {
  if (Array.isArray(value)) return value.map(stableValue);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, stableValue(value[key])]));
  }
  return value;
}

export function editorIssueIdentity(entry) {
  return JSON.stringify(stableValue({
    code: entry.code ?? 'validation',
    songId: entry.songId ?? null,
    partId: entry.partId ?? null,
    actionId: entry.actionId ?? null,
    message: entry.message ?? '',
    details: entry.details ?? null,
  }));
}

export function deduplicateEditorIssues(issues) {
  const found = new Set();
  return issues.filter((entry) => {
    const identity = entry.issueId ?? editorIssueIdentity(entry);
    if (found.has(identity)) return false;
    found.add(identity);
    return true;
  });
}

function actionIdFromIssue(entry) {
  return entry.actionId
    ?? entry.details?.actionId
    ?? entry.details?.conflictingActionId
    ?? entry.details?.actionIds?.at(-1);
}

function enrichIssue(entry, song) {
  const actionId = actionIdFromIssue(entry);
  const parts = Array.isArray(song?.parts) ? song.parts : [];
  const part = entry.partId
    ? parts.find(({ id }) => id === entry.partId)
    : parts.find((candidate) => (
      Array.isArray(candidate.actions) && candidate.actions.some(({ id }) => id === actionId)
    ));
  const enriched = {
    ...entry,
    ...(song ? { songId: song.id, songName: song.name } : {}),
    ...(part ? { partId: part.id, partName: part.name } : {}),
    ...(actionId ? { actionId } : {}),
  };
  return { ...enriched, issueId: editorIssueIdentity(enriched) };
}

function captureSemantics(plan) {
  return plan.songs.flatMap((song) => {
    const repeats = new Map(song.arrangement.map((entry) => [entry.partId, entry.repeats]));
    return song.parts.flatMap((part) => part.actions
      .filter(({ type }) => CAPTURE_ACTIONS.includes(type))
      .map((action) => ({
        songId: song.id,
        partId: part.id,
        actionId: action.id,
        kind: action.type,
        source: action.source,
        loop: action.loop,
        durationBars: action.durationBars,
        partRepeats: repeats.get(part.id) ?? 1,
        captureOnce: true,
      })));
  });
}

function songLayout(song, compiled) {
  const parts = new Map(song.parts.map((part) => [part.id, part]));
  const actionOwners = new Map(song.parts.flatMap((part) => (
    part.actions.map((action) => [action.id, part.id])
  )));
  const occurrences = compiled.parts.map((part) => {
    const definition = parts.get(part.id);
    const recordCount = definition?.actions.filter(({ type }) => CAPTURE_ACTIONS.includes(type)).length ?? 0;
    return {
      partId: part.id,
      partName: definition?.name ?? part.id,
      occurrence: part.occurrence,
      bars: part.bars,
      startBar: part.startBar,
      endBar: part.startBar + part.bars,
      manualHold: definition?.actions.some(({ type }) => type === 'holdAtEnd') ?? false,
      derivedRepeat: part.occurrence > 1,
      capturesSkipped: part.occurrence > 1 ? recordCount : 0,
      events: part.events.map((event) => {
        const ownerActionId = event.synthetic === undefined
          ? event.actionId
          : event.actionId.replace(/:finite-stop$/u, '');
        return {
          ...event,
          ownerActionId,
          ownerPartId: actionOwners.get(ownerActionId) ?? part.id,
        };
      }),
      entryState: part.entryState,
      exitState: part.exitState,
    };
  });
  return {
    songId: compiled.song.id,
    songName: compiled.song.name,
    totalBars: compiled.song.totalBars,
    occurrences,
    holds: occurrences.filter(({ manualHold }) => manualHold).map((part) => ({
      partId: part.partId,
      occurrence: part.occurrence,
      afterBar: part.endBar - 1,
    })),
  };
}

/** Pure editor-facing capacity and Reset Song preview for a normalized Show. */
export function analyzePlanForEditor(plan) {
  if (!plan || plan.schemaVersion !== 2) {
    return {
      schemaVersion: plan?.schemaVersion ?? null,
      migrationRequired: plan?.schemaVersion === 1,
      issues: [],
      mutableSlots: [],
      captures: [],
      partStates: [],
      songLayouts: [],
    };
  }
  const validation = validatePlan(plan, { editorContext: true });
  if (!validation.ok) {
    const songs = new Map(plan.songs.map((song) => [song.id, song]));
    return {
      schemaVersion: 2,
      migrationRequired: false,
      issues: deduplicateEditorIssues(validation.errors.map((entry) => (
        enrichIssue(entry, songs.get(entry.songId))
      ))),
      mutableSlots: [],
      captures: captureSemantics(plan),
      partStates: [],
      songLayouts: [],
    };
  }

  const compiled = plan.songs.map((song) => compileSong(song, {
    schemaVersion: 2,
    rig: plan.rig,
  }));
  const songs = new Map(plan.songs.map((song) => [song.id, song]));
  const compileIssues = compiled.flatMap((compiledSong) => compiledSong.errors.map((error) => {
    const song = songs.get(compiledSong.song.id);
    const songIndex = plan.songs.findIndex(({ id }) => id === compiledSong.song.id);
    return enrichIssue(issue(
      `$.songs[${songIndex}].${error.path}`,
      error.code,
      error.message,
      error.details,
    ), song);
  }));
  let capacity;
  try {
    capacity = assessShowRigCapacity(plan, plan.rig);
  } catch (error) {
    compileIssues.push(enrichIssue(issue('$.rig', 'rig.analysis', error.message)));
  }
  for (const violation of capacity?.violations ?? []) {
    if (violation.code === 'compile.invalid') continue;
    const song = songs.get(violation.songId);
    compileIssues.push(enrichIssue(issue(
      `$.songs[${plan.songs.findIndex(({ id }) => id === violation.songId)}]`,
      violation.code,
      violation.type
        ? `requires ${violation.required} ${violation.type} lanes; ${violation.available} are available`
        : 'song does not fit the selected Rig Profile',
      violation,
    ), song));
  }

  let mutableSlots = [];
  if (compileIssues.length === 0) {
    const banks = allocateSongSlotBanks(compiled, { rig: plan.rig });
    const tracks = new Map(plan.rig.loopLanes.map((lane) => [lane.id, lane.trackAlias]));
    mutableSlots = banks.songOrder.flatMap((songId) => {
      const bank = banks.bySong[songId];
      return [...bank.captureSlots, ...(bank.variantSlots ?? []), ...bank.rerecordSlots].map((slot) => ({
        songId,
        source: slot.source,
        ...(slot.loop ? { loop: slot.loop } : { rerecord: true }),
        ...(slot.variantKey ? { variantKey: slot.variantKey } : {}),
        laneId: slot.laneId,
        trackAlias: tracks.get(slot.laneId),
        slot: slot.slot,
      }));
    });
  }
  return {
    schemaVersion: 2,
    migrationRequired: false,
    rigId: plan.rig.id,
    capacity,
    issues: deduplicateEditorIssues(compileIssues),
    mutableSlots,
    captures: captureSemantics(plan),
    partStates: compiled.flatMap((compiledSong) => compiledSong.parts.map((part) => ({
      songId: compiledSong.song.id,
      partId: part.id,
      occurrence: part.occurrence,
      entryState: part.entryState,
      exitState: part.exitState,
    }))),
    songLayouts: compiled.map((compiledSong, index) => songLayout(plan.songs[index], compiledSong)),
  };
}
