import { bankSourceName, renameDefaultLoops, songSourceName } from './source-name.js';
import { normalizePlan, serializePlan } from './normalize.js';
import { validatePlan } from './schema.js';
import { applyActiveSetEdit, resolveActiveSet, setListFor, wrapAsLibrary } from './sets.js';
import { analyzePlanForEditor } from './editor-analysis.js';
import { createStarterSong } from './starter.js';
import { uniqueLogicalAlias } from './logical-alias.js';
import { validateKey } from './key.js';
import { validateTranspose } from './transpose.js';
import { defaultCaptureInputRoute } from '../setup/source-routing.js';
import {
  captureCycleGeometry,
  snapToCycles,
  defaultPlayDuration,
  finiteMonitorIssues,
  finitePlayGeometry,
} from './song-geometry.js';
import {
  BLOCK_ACTIONS, CAPTURE_METRONOME_MODES, RECORD_LENGTHS, defaultWarningBars,
} from './types.js';

const BLOCKS = new Set(BLOCK_ACTIONS);

function clone(value) {
  if (Array.isArray(value)) return value.map(clone);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, child]) => [key, clone(child)]));
  }
  return value;
}

export class PlanCommandError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'PlanCommandError';
    this.code = code;
    this.details = details;
  }
}

function fail(code, message, details) {
  throw new PlanCommandError(code, message, details);
}

function requireText(value, field) {
  if (typeof value !== 'string' || !value.trim()) {
    fail('command.value', `${field} must be a non-empty string`, { field });
  }
  return value.trim();
}

function requireInteger(value, field, minimum = 0) {
  if (!Number.isInteger(value) || value < minimum) {
    fail('command.value', `${field} must be an integer at least ${minimum}`, { field });
  }
  return value;
}

function requirePositiveNumber(value, field) {
  const numeric = Number(value);
  if (!Number.isFinite(numeric) || numeric <= 0) {
    fail('command.value', `${field} must be a positive number`, { field });
  }
  return numeric;
}

function snappedBar(value, maximum = Number.POSITIVE_INFINITY) {
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) fail('command.bar', 'bar position must be finite');
  if (numeric <= 0) fail('command.bar', 'bar position must be positive');
  return Math.min(maximum, Math.max(1, Math.round(numeric)));
}

function findSong(plan, songId) {
  const id = requireText(songId, 'songId');
  const song = plan.songs.find((candidate) => candidate.id === id);
  if (!song) fail('command.song_missing', `Song ${id} does not exist`, { songId: id });
  return song;
}

function assertUniqueSongId(plan, songId) {
  if (plan.songs.some((song) => song.id === songId)) {
    fail('command.song_duplicate', `Song ${songId} already exists`, { songId });
  }
}

function applyAddSong(plan, command) {
  const songId = requireText(command.songId, 'songId');
  assertUniqueSongId(plan, songId);
  const song = createStarterSong({
    id: songId,
    name: requireText(command.name ?? `Song ${plan.songs.length + 1}`, 'name'),
  });
  const afterId = command.afterSongId;
  const index = afterId
    ? plan.songs.findIndex((candidate) => candidate.id === afterId) + 1
    : plan.songs.length;
  if (afterId && index === 0) {
    fail('command.song_missing', `Song ${afterId} does not exist`, { songId: afterId });
  }
  plan.songs.splice(index, 0, song);
}

function applyDuplicateSong(plan, command) {
  const source = findSong(plan, command.songId);
  const newSongId = requireText(command.newSongId, 'newSongId');
  assertUniqueSongId(plan, newSongId);
  const copy = {
    ...clone(source),
    id: newSongId,
    name: requireText(command.name ?? `${source.name} Copy`, 'name'),
  };
  const index = plan.songs.findIndex((song) => song.id === source.id) + 1;
  plan.songs.splice(index, 0, copy);
}

function applyDeleteSong(plan, command) {
  const song = findSong(plan, command.songId);
  if (plan.songs.length === 1) fail('command.last_song', 'A Set must keep at least one Song');
  plan.songs = plan.songs.filter((candidate) => candidate.id !== song.id);
}

function applyReorderSong(plan, command) {
  const song = findSong(plan, command.songId);
  const fromIndex = plan.songs.findIndex((candidate) => candidate.id === song.id);
  const toIndex = Math.min(
    plan.songs.length - 1,
    requireInteger(command.toIndex, 'toIndex'),
  );
  plan.songs.splice(fromIndex, 1);
  plan.songs.splice(toIndex, 0, song);
}

function applySetSongTransition(plan, command) {
  const song = findSong(plan, command.songId);
  const mode = requireText(command.mode, 'mode');
  if (!['auto', 'autoAfterPart', 'wait'].includes(mode)) {
    fail('command.value', 'mode must be auto, autoAfterPart, or wait', { field: 'mode' });
  }
  if (mode === 'autoAfterPart') {
    const partId = requireText(command.partId, 'partId');
    findPart(song, partId);
    song.transition = { mode, partId };
  } else song.transition = { mode };
}

// S2d: a key is `Root Scale` as Live's control bar shows it. Null clears the
// field (a Song or Part with no key leaves the Set's scale alone); a root or
// scale Live does not name is refused on its field.
function requireKeyOrNull(key) {
  if (key === undefined || key === null) return null;
  const [issue] = validateKey(key);
  if (!issue) return { root: key.root, scale: key.scale };
  if (issue.code === 'key.object') fail('command.value', 'key must be an object with root and scale', { field: 'key' });
  if (issue.code === 'key.root') {
    fail('command.value', 'root must be one of the twelve pitch classes as Live names them', { field: 'root' });
  }
  if (issue.code === 'key.scale') fail('command.value', 'scale must be one of Live 12\'s scale names', { field: 'scale' });
  fail('command.value', `${issue.field} is not part of a key`, { field: issue.field });
  return null;
}

// KL (maintainer at the rig, 2026-09-23): a PLAY transposed in degrees needs a key
// in force — the Part's, else the Song's. Taking the last key away from such
// a PLAY is refused here, by name, so the plan can never be saved without it
// (the load used to refuse the whole Set for it).
function requireKeyInForce(song, parts, keyOf) {
  for (const part of parts) {
    if (keyOf(part)) continue;
    const stranded = part.actions.find((action) => action.type === 'playLoop' && action.transpose?.unit === 'degrees');
    if (stranded) {
      fail('command.key_in_force', `${part.name} has a PLAY in degrees (${stranded.loop}): set its key, or the Song's, before removing this one`, {
        partId: part.id, actionId: stranded.id,
      });
    }
  }
}

function applySetSongKey(plan, command) {
  const song = findSong(plan, command.songId);
  const key = requireKeyOrNull(command.key);
  if (!key) requireKeyInForce(song, song.parts, (part) => part.key);
  if (key) song.key = key;
  else delete song.key;
}

function applySetPartKey(plan, command) {
  const song = findSong(plan, command.songId);
  const part = findPart(song, command.partId);
  const key = requireKeyOrNull(command.key);
  if (!key) requireKeyInForce(song, [part], () => song.key);
  if (key) part.key = key;
  else delete part.key;
}

function findPart(song, partId) {
  const id = requireText(partId, 'partId');
  const part = song.parts.find((candidate) => candidate.id === id);
  if (!part) fail('command.part_missing', `Part ${id} does not exist`, { partId: id });
  return part;
}

function findAction(part, actionId) {
  const id = requireText(actionId, 'actionId');
  const action = part.actions.find((candidate) => candidate.id === id);
  if (!action) fail('command.action_missing', `Action ${id} does not exist`, { actionId: id });
  return action;
}

function assertUniquePartId(song, partId) {
  if (song.parts.some((part) => part.id === partId)) {
    fail('command.part_duplicate', `Part ${partId} already exists`, { partId });
  }
}

function insertionIndex(items, afterId, idFromItem) {
  if (!afterId) return items.length;
  const index = items.findIndex((item) => idFromItem(item) === afterId);
  if (index < 0) fail('command.part_missing', `Part ${afterId} does not exist`, { partId: afterId });
  return index + 1;
}

function reorderSongParts(song) {
  const rank = new Map();
  for (const entry of song.arrangement) {
    if (!rank.has(entry.partId)) rank.set(entry.partId, rank.size);
  }
  const original = new Map(song.parts.map((part, index) => [part.id, index]));
  song.parts.sort((left, right) => (
    (rank.get(left.id) ?? Number.POSITIVE_INFINITY) - (rank.get(right.id) ?? Number.POSITIVE_INFINITY)
    || original.get(left.id) - original.get(right.id)
  ));
}

function duplicateActions(actions, newPartId) {
  return actions.map((action, index) => ({
    ...clone(action),
    id: `${newPartId}-action-${index + 1}`,
  }));
}

function normalizeNewPart(plan, song, part) {
  return normalizePlan({
    schemaVersion: plan.schemaVersion,
    name: 'Part command',
    warningBars: plan.warningBars,
    ...(plan.schemaVersion === 2 ? { rig: clone(plan.rig) } : {}),
    songs: [{
      id: 'song',
      name: 'Song',
      bpm: 120,
      timeSig: { num: 4, den: 4 },
      sources: clone(song.sources),
      assets: clone(song.assets),
      parts: [part],
      arrangement: [{ partId: part.id, repeats: 1 }],
      transition: { mode: 'wait' },
    }],
  }).songs[0].parts[0];
}

function applyAddPart(plan, command) {
  const song = findSong(plan, command.songId);
  const partId = requireText(command.part?.id ?? command.partId, 'partId');
  assertUniquePartId(song, partId);
  const part = normalizeNewPart(plan, song, {
    id: partId,
    name: requireText(command.part?.name ?? command.name ?? 'New Part', 'name'),
    bars: requireInteger(command.part?.bars ?? command.bars ?? 4, 'bars', 1),
    actions: clone(command.part?.actions ?? []),
  });
  const partIndex = insertionIndex(song.parts, command.afterPartId, (item) => item.id);
  const arrangementIndex = insertionIndex(
    song.arrangement,
    command.afterPartId,
    (entry) => entry.partId,
  );
  song.parts.splice(partIndex, 0, part);
  song.arrangement.splice(arrangementIndex, 0, { partId, repeats: 1 });
}

function applyDeletePart(plan, command) {
  const song = findSong(plan, command.songId);
  const part = findPart(song, command.partId);
  if (song.parts.length === 1) fail('command.last_part', 'A Song must keep at least one Part');
  song.parts = song.parts.filter((candidate) => candidate.id !== part.id);
  song.arrangement = song.arrangement.filter((entry) => entry.partId !== part.id);
  if (song.transition.mode === 'autoAfterPart' && song.transition.partId === part.id) {
    song.transition = { mode: 'wait' };
  }
}

function applyDuplicatePart(plan, command) {
  const song = findSong(plan, command.songId);
  const source = findPart(song, command.partId);
  const newPartId = requireText(command.newPartId, 'newPartId');
  assertUniquePartId(song, newPartId);
  const copy = {
    ...clone(source),
    id: newPartId,
    name: requireText(command.name ?? `${source.name} Variation`, 'name'),
    actions: duplicateActions(source.actions, newPartId),
  };
  const partIndex = song.parts.findIndex((part) => part.id === source.id) + 1;
  const arrangementIndex = song.arrangement.findIndex((entry) => entry.partId === source.id) + 1;
  song.parts.splice(partIndex, 0, copy);
  song.arrangement.splice(arrangementIndex, 0, { partId: copy.id, repeats: 1 });
}

function applyReorderPart(plan, command) {
  const song = findSong(plan, command.songId);
  findPart(song, command.partId);
  const fromIndex = song.arrangement.findIndex((entry) => entry.partId === command.partId);
  if (fromIndex < 0) fail('command.arrangement_missing', 'Part is not in the Song arrangement');
  const toIndex = Math.min(
    song.arrangement.length - 1,
    requireInteger(command.toIndex, 'toIndex'),
  );
  const [entry] = song.arrangement.splice(fromIndex, 1);
  song.arrangement.splice(toIndex, 0, entry);
  reorderSongParts(song);
}

// S3b: everything is limited to its Part. Shortening clips every block that
// crosses the new end; a block that would start past it is refused by name,
// because clipping it would leave nothing.
// Series OD (maintainer, 2026-09-30): an OVERDUB spans whole cycles of its loop.
// The cycle is the loop's REC length; with no REC yet there is no cycle
// (null) and the length is left to the compiler to refuse.
function overdubCycleBars(song, action) {
  const geometry = captureCycleGeometry(song, action.source, action.loop);
  return geometry.status === 'ok' ? geometry.cycleBars : null;
}

function applySetPartDuration(plan, command) {
  const song = findSong(plan, command.songId);
  const part = findPart(song, command.partId);
  const bars = requireInteger(command.bars, 'bars', 1);
  const orphan = part.actions.find((action) => action.type !== 'holdAtEnd' && action.bar > bars);
  if (orphan) {
    fail(
      'command.part_shrink_orphans',
      `${orphan.id} starts at bar ${orphan.bar}; move or delete it before shortening the Part to ${bars} bars`,
      { actionId: orphan.id, bar: orphan.bar, bars },
    );
  }
  // Series OD: an OVERDUB keeps whole cycles; with no room for one, the
  // Part edit is refused like a block that would start past the new end.
  const cycleOrphan = part.actions.find((action) => (
    action.type === 'overdubLoop'
    && action.bar + action.durationBars - 1 > bars
    && bars - action.bar + 1 < (overdubCycleBars(song, action) ?? 1)
  ));
  if (cycleOrphan) {
    fail(
      'command.part_shrink_orphans',
      `${cycleOrphan.id} needs a whole cycle of ${cycleOrphan.loop}; move or delete it before shortening the Part to ${bars} bars`,
      { actionId: cycleOrphan.id, bar: cycleOrphan.bar, bars },
    );
  }
  part.bars = bars;
  for (const action of part.actions) {
    if (action.type === 'holdAtEnd') action.bar = bars;
    if (BLOCKS.has(action.type) && action.bar + action.durationBars - 1 > bars) {
      const room = bars - action.bar + 1;
      // A REC keeps a length it can record: the longest of 1, 2, 4 that fits.
      action.durationBars = action.type === 'recordLoop'
        ? Math.max(...RECORD_LENGTHS.filter((length) => length <= room))
        : action.type === 'overdubLoop'
          ? Math.max(1, Math.floor(room / (overdubCycleBars(song, action) ?? 1))) * (overdubCycleBars(song, action) ?? 1)
          : room;
    }
  }
}

function applySetRepeat(plan, command) {
  const song = findSong(plan, command.songId);
  findPart(song, command.partId);
  const entry = song.arrangement.find((candidate) => candidate.partId === command.partId);
  if (!entry) fail('command.arrangement_missing', 'Part is not in the Song arrangement');
  entry.repeats = requireInteger(command.repeats, 'repeats', 1);
}

function applySetManualHold(plan, command) {
  const song = findSong(plan, command.songId);
  const part = findPart(song, command.partId);
  part.actions = part.actions.filter((action) => action.type !== 'holdAtEnd');
  if (command.enabled) {
    part.actions.push({
      id: `${part.id}-manual-hold`,
      type: 'holdAtEnd',
      bar: part.bars,
      quantization: 'bar',
      warningBars: defaultWarningBars('holdAtEnd'),
    });
  }
}

function actionContext(plan, command) {
  const song = findSong(plan, command.songId);
  const part = findPart(song, command.partId);
  return { song, part, action: findAction(part, command.actionId) };
}

function applyMoveAction(plan, command) {
  const { part, action } = actionContext(plan, command);
  const length = BLOCKS.has(action.type) ? action.durationBars ?? 1 : 1;
  action.bar = snappedBar(command.bar, Math.max(1, part.bars - length + 1));
}

function applyResizeAction(plan, command) {
  const { song, part, action } = actionContext(plan, command);
  if (!BLOCKS.has(action.type)) {
    fail('command.action_not_resizable', `${action.type} is not resizable`, { actionId: action.id });
  }
  const maximum = part.bars - action.bar + 1;
  const requested = snappedBar(command.durationBars, maximum);
  if (action.type === 'recordLoop') {
    const allowed = RECORD_LENGTHS.filter((duration) => duration <= maximum);
    action.durationBars = allowed.reduce((selected, duration) => (
      Math.abs(duration - requested) < Math.abs(selected - requested) ? duration : selected
    ));
    return;
  }
  if (action.type === 'overdubLoop') {
    action.durationBars = snapToCycles(requested, overdubCycleBars(song, action), maximum);
    return;
  }
  if (action.type === 'playLoop') assertAvailablePlayGeometry(action, finitePlayGeometry(song, part.id, action));
  action.durationBars = requested;
}

// S3b: `durationMode` is a command convenience, never stored: `default` is
// one capture cycle (or what fits), `max` runs to the Part's end.
function resolveCommandPlayDuration(song, part, action) {
  const mode = action.durationMode;
  if (mode === undefined) return;
  delete action.durationMode;
  if (action.type !== 'playLoop') {
    fail('command.play_duration_mode', 'durationMode is available only for Play actions');
  }
  if (!['default', 'max'].includes(mode)) {
    fail('command.play_duration_mode', `Unknown Play duration mode: ${mode}`);
  }
  if (action.durationBars !== undefined) {
    fail(
      'command.play_duration_exclusive',
      'Play durationMode and durationBars are mutually exclusive',
      { actionId: action.id },
    );
  }
  assertAvailablePlayGeometry(action, finitePlayGeometry(song, part.id, action));
  const maximum = part.bars - action.bar + 1;
  const fallback = defaultPlayDuration(song, part.id, action);
  action.durationBars = mode === 'default' && fallback.mode === 'finite'
    ? fallback.durationBars
    : maximum;
}

// S3b: a Play needs a take to play. Two takes of one loop at different
// lengths are the compiler's `loop.length_conflict`, shown in validation and
// refused on a drop; a Play's own length no longer depends on the take's.
function assertAvailablePlayGeometry(action, geometry) {
  if (geometry.status === 'unavailable') {
    fail(
      'command.play_cycle_unavailable',
      `${action.id} needs one matching Record before a Play can be placed`,
      { actionId: action.id, source: action.source, loop: action.loop, reason: geometry.reason },
    );
  }
}

// S3b: every block fits its Part (the schema's rule, refused at the command
// so a drop springs back), a Play has a take to play, and no two Monitor
// blocks on one Source overlap.
function assertBlocksFitParts(plan) {
  for (const song of plan.songs) {
    for (const part of song.parts) {
      for (const action of part.actions) {
        if (!BLOCKS.has(action.type)) continue;
        if (!Number.isInteger(action.durationBars) || action.durationBars < 1) {
          fail('command.block_duration', `${action.id} is a block and needs a length`, {
            actionId: action.id,
          });
        }
        if (action.bar + action.durationBars - 1 > part.bars) {
          fail(
            'command.block_out_of_bounds',
            `${action.id} must end inside its Part (bar ${part.bars})`,
            { actionId: action.id, bar: action.bar, durationBars: action.durationBars, partBars: part.bars },
          );
        }
        if (action.type === 'playLoop') {
          assertAvailablePlayGeometry(action, finitePlayGeometry(song, part.id, action));
        }
      }
    }
    const issue = finiteMonitorIssues(song)[0];
    if (issue) fail('command.monitor_interval_conflict', issue.message, issue.details);
  }
}

// Series TV: the inspector's transpose row. A patch of `null` clears it; a
// value is refused here in the schema's words when it could never validate —
// the shape, PLAY only, MIDI only — so the row springs back. A missing key
// for degrees is left to validation, which names it on the chip.
function assertTransposePatch(song, action, transpose) {
  if (transpose === null) return;
  const fault = validateTranspose(transpose)[0];
  if (fault) {
    fail('command.transpose', `transpose ${fault.field} is invalid`, { actionId: action.id, field: fault.field, code: fault.code });
  }
  if (action.type !== 'playLoop') {
    fail('command.transpose', 'only a PLAY block plays a take transposed', { actionId: action.id, code: 'transpose.type' });
  }
  const source = song.sources.find(({ alias }) => alias === action.source);
  if (source && source.type !== 'midi') {
    fail('command.transpose', 'a transpose needs a MIDI Source; an audio take cannot be transposed', {
      actionId: action.id, code: 'transpose.audio',
    });
  }
}

function applyUpdateAction(plan, command) {
  const { song, part, action } = actionContext(plan, command);
  if (!command.patch || typeof command.patch !== 'object' || Array.isArray(command.patch)) {
    fail('command.patch', 'action patch must be an object');
  }
  if (Object.hasOwn(command.patch, 'transpose')) assertTransposePatch(song, action, command.patch.transpose);
  if (
    action.type === 'recordLoop'
    && command.patch.durationBars !== undefined
    && !RECORD_LENGTHS.includes(command.patch.durationBars)
  ) {
    fail('command.record_length', 'recording duration must be 1, 2, or 4 bars');
  }
  const patch = clone(command.patch);
  if (action.type === 'overdubLoop' && patch.durationBars !== undefined && patch.durationBars !== null) {
    const maximum = part.bars - action.bar + 1;
    patch.durationBars = snapToCycles(
      requireInteger(patch.durationBars, 'durationBars', 1),
      overdubCycleBars(song, action),
      maximum,
    );
  }
  const hasDuration = Object.hasOwn(patch, 'durationBars');
  const hasMode = Object.hasOwn(patch, 'durationMode');
  if (hasDuration && hasMode) {
    fail(
      'command.play_duration_exclusive',
      'Play durationMode and durationBars are mutually exclusive',
      { actionId: action.id },
    );
  }
  if (hasMode) delete action.durationBars;
  // S3d: `durationBars: null` removes the length, so an Asset block's ▾ turns
  // a launch into a one-shot (a point carries none) in one command.
  const removesDuration = hasDuration && patch.durationBars === null;
  if (removesDuration) delete patch.durationBars;
  const removesTranspose = patch.transpose === null;
  if (removesTranspose) delete patch.transpose;
  Object.assign(action, patch, { id: action.id });
  if (removesDuration) delete action.durationBars;
  if (removesTranspose) delete action.transpose;
  if (hasMode) resolveCommandPlayDuration(song, part, action);
}

function applyAddAction(plan, command) {
  const song = findSong(plan, command.songId);
  const part = findPart(song, command.partId);
  const action = clone(command.action);
  requireText(action?.id, 'action.id');
  if (part.actions.some((candidate) => candidate.id === action.id)) {
    fail('command.action_duplicate', `Action ${action.id} already exists`);
  }
  action.bar = snappedBar(action.bar, part.bars);
  const normalizedAction = normalizeNewPart(plan, song, {
    id: part.id,
    name: part.name,
    bars: part.bars,
    actions: [action],
  }).actions[0];
  resolveCommandPlayDuration(song, part, normalizedAction);
  part.actions.push(normalizedAction);
}

function materializeUsedSourceBankDefaults(bank) {
  if (
    bank?.type !== 'midi'
    || bank.captureInputRouting
    || bank.inputRouting
    || bank.captureInputSubRouting
    || bank.inputSubRouting
  ) return;
  Object.assign(bank, defaultCaptureInputRoute(bank.type));
}

function ensurePreparedSource(plan, song, specification = {}) {
  if (plan.schemaVersion !== 2) {
    fail('command.schema', 'prepared Source selection requires schema version 2');
  }
  const sourceBankId = requireText(specification.sourceBankId, 'preparedSource.sourceBankId');
  const bank = plan.rig.sourceBank.find(({ id }) => id === sourceBankId);
  if (!bank) fail('command.source_bank_missing', `Source Bank entry ${sourceBankId} does not exist`);
  materializeUsedSourceBankDefaults(bank);
  const existing = song.sources.find((source) => source.sourceBankId === sourceBankId);
  if (existing) return existing;
  const alias = uniqueLogicalAlias(song, requireText(
    specification.alias ?? bank.preparedState ?? bank.trackAlias.replace(/^ARR-/, ''),
    'preparedSource.alias',
  ));
  const source = {
    alias,
    type: bank.type,
    loops: [],
    sourceBankId,
  };
  song.sources.push(source);
  return source;
}

function ensurePreparedAsset(plan, song, specification = {}) {
  if (plan.schemaVersion !== 2) {
    fail('command.schema', 'prerecorded Clip selection requires schema version 2');
  }
  const preparedId = requireText(specification.preparedId, 'preparedAsset.preparedId');
  const existing = song.assets.find((asset) => asset.preparedId === preparedId);
  if (existing) return existing;
  const laneId = requireText(specification.laneId, 'preparedAsset.laneId');
  if (!plan.rig.assetLanes.some(({ id }) => id === laneId)) {
    fail('command.asset_lane_missing', `Clip Lane ${laneId} does not exist`);
  }
  const label = requireText(specification.label ?? preparedId, 'preparedAsset.label');
  const slot = requireInteger(specification.slot, 'preparedAsset.slot');
  if (preparedId !== `${laneId}:${slot}`) {
    fail('command.asset_prepared_id', 'preparedAsset.preparedId must match lane and slot');
  }
  const asset = {
    alias: uniqueLogicalAlias(song, requireText(specification.alias ?? label, 'preparedAsset.alias')),
    kind: specification.kind ?? 'clip',
    quantization: specification.quantization ?? 'bar',
    laneId,
    slot,
    preparedId,
    label,
    ...(specification.fileIdentity ? {
      fileIdentity: requireText(specification.fileIdentity, 'preparedAsset.fileIdentity'),
    } : {}),
  };
  song.assets.push(asset);
  return asset;
}

function applyAddPreparedAction(plan, command) {
  const song = findSong(plan, command.songId);
  const action = clone(command.action);
  if (!action || typeof action !== 'object' || Array.isArray(action)) {
    fail('command.action', 'action must be an object');
  }
  if (command.preparedSource) {
    const source = ensurePreparedSource(plan, song, command.preparedSource);
    action.source = source.alias;
    if (action.loop) {
      const loop = requireText(action.loop, 'action.loop');
      if (!source.loops.includes(loop)) {
        if (command.createLoop !== true) {
          fail('command.loop_missing', `Loop ${loop} does not exist`, { loop });
        }
        if (loopNameTaken(song, source, loop)) {
          fail('command.loop_duplicate', `Loop ${loop} already exists`, { loop });
        }
        source.loops.push(loop);
      }
    }
  }
  if (command.preparedAsset) {
    action.asset = ensurePreparedAsset(plan, song, command.preparedAsset).alias;
  }
  applyAddAction(plan, { ...command, action });
}

// AB (maintainer at the rig, 2026-09-23: "asset lanes stay open after asset
// removed"): a Song's Asset is created by the first block that uses it
// (`ensurePreparedAsset`), so the last block's deletion takes it away again —
// its lane row and its palette chip with it. Undo restores both.
function applyDeleteAction(plan, command) {
  const { song, part, action } = actionContext(plan, command);
  part.actions = part.actions.filter((candidate) => candidate.id !== action.id);
  if (action.asset && !song.parts.some(({ actions }) => actions.some((other) => other.asset === action.asset))) {
    song.assets = song.assets.filter((candidate) => candidate.alias !== action.asset);
  }
}

function applyDuplicateAction(plan, command) {
  const { part, action } = actionContext(plan, command);
  const actionId = requireText(command.newActionId, 'newActionId');
  if (part.actions.some((candidate) => candidate.id === actionId)) {
    fail('command.action_duplicate', `Action ${actionId} already exists`, { actionId });
  }
  const copy = { ...clone(action), id: actionId };
  if (command.bar !== undefined) copy.bar = snappedBar(command.bar, part.bars);
  applyAddAction(plan, {
    ...command,
    action: copy,
  });
}

function findSource(song, alias) {
  const id = requireText(alias, 'source');
  const source = song.sources.find((candidate) => candidate.alias === id);
  if (!source) fail('command.source_missing', `Source ${id} does not exist`, { source: id });
  return source;
}

function findAsset(song, alias) {
  const id = requireText(alias, 'asset');
  const asset = song.assets.find((candidate) => candidate.alias === id);
  if (!asset) fail('command.asset_missing', `Clip ${id} does not exist`, { asset: id });
  return asset;
}

function applyAddSource(plan, command) {
  const song = findSong(plan, command.songId);
  const source = clone(command.source);
  const alias = requireText(source?.alias, 'source.alias');
  if (uniqueLogicalAlias(song, alias) !== alias) {
    fail('command.source_duplicate', `Source ${alias} already exists`, { source: alias });
  }
  const loops = Array.isArray(source.loops)
    ? source.loops.map((loop) => requireText(loop, 'loop'))
    : [];
  const local = new Set();
  for (const loop of loops) {
    if (local.has(loop) || loopNameTaken(song, null, loop)) {
      fail('command.loop_duplicate', `Loop ${loop} already exists`, { loop });
    }
    local.add(loop);
  }
  const sourceBankId = plan.schemaVersion === 2
    ? requireText(source.sourceBankId, 'source.sourceBankId')
    : undefined;
  const sourceBank = plan.schemaVersion === 2
    ? plan.rig.sourceBank.find(({ id }) => id === sourceBankId)
    : undefined;
  if (plan.schemaVersion === 2 && !sourceBank) {
    fail('command.source_bank_missing', `Source Bank entry ${sourceBankId} does not exist`);
  }
  materializeUsedSourceBankDefaults(sourceBank);
  song.sources.push({
    alias,
    type: source.type,
    loops,
    ...(source.rerecord === undefined ? {} : { rerecord: Boolean(source.rerecord) }),
    ...(plan.schemaVersion === 2 ? {
      sourceBankId,
      ...(Array.isArray(source.laneIds) && source.laneIds.length > 0 ? {
        laneIds: source.laneIds.map((laneId) => requireText(laneId, 'source.laneId')),
      } : {}),
    } : {}),
  });
}

function applySetSourceAssignment(plan, command) {
  if (plan.schemaVersion !== 2) fail('command.schema', 'fixed-pool assignment requires schema version 2');
  const song = findSong(plan, command.songId);
  const source = findSource(song, command.source);
  source.sourceBankId = requireText(command.sourceBankId, 'sourceBankId');
  const sourceBank = plan.rig.sourceBank.find(({ id }) => id === source.sourceBankId);
  if (!sourceBank) {
    fail('command.source_bank_missing', `Source Bank entry ${source.sourceBankId} does not exist`);
  }
  materializeUsedSourceBankDefaults(sourceBank);
  if (command.laneIds === undefined || command.laneIds === null || command.laneIds.length === 0) {
    delete source.laneIds;
  } else if (!Array.isArray(command.laneIds)) {
    fail('command.value', 'laneIds must be an array when present');
  } else {
    source.laneIds = command.laneIds.map((laneId) => requireText(laneId, 'laneId'));
  }
}

// S2c: the per-Song sound is the chain name the Rack shows on a MIDI Source.
// Blank means "leave the Rack alone" and removes the field.
function applySetSourceSound(plan, command) {
  if (plan.schemaVersion !== 2) fail('command.schema', 'Source sounds require schema version 2');
  const song = findSong(plan, command.songId);
  const source = findSource(song, command.source);
  const blank = command.sound === undefined || command.sound === null
    || (typeof command.sound === 'string' && !command.sound.trim());
  if (blank) {
    delete source.sound;
    return;
  }
  if (source.type !== 'midi') {
    fail('command.source_type', `Source ${source.alias} is ${source.type}; only a MIDI Source has a sound`, {
      source: source.alias,
      type: source.type,
    });
  }
  source.sound = requireText(command.sound, 'sound');
}

// K4: the per-Song variation is a Rack macro variation index on any Source.
// Blank (null, '' or absent) leaves the Rack alone and removes the field.
function applySetSourceVariation(plan, command) {
  if (plan.schemaVersion !== 2) fail('command.schema', 'Source variations require schema version 2');
  const song = findSong(plan, command.songId);
  const source = findSource(song, command.source);
  if (command.variation === undefined || command.variation === null || command.variation === '') {
    delete source.variation;
    return;
  }
  if (!Number.isInteger(command.variation) || command.variation < 0) {
    fail('command.value', 'variation must be a non-negative integer', { variation: command.variation });
  }
  source.variation = command.variation;
}

function applyAddSourceLoop(plan, command) {
  const song = findSong(plan, command.songId);
  const source = findSource(song, command.source);
  const loop = requireText(command.loop, 'loop');
  if (loopNameTaken(song, source, loop)) {
    fail('command.loop_duplicate', `Loop ${loop} already exists`);
  }
  source.loops.push(loop);
}

function applyAddRecordAction(plan, command) {
  const song = findSong(plan, command.songId);
  const source = findSource(song, command.source);
  const loop = requireText(command.loop, 'loop');
  if (command.createLoop === true) {
    if (loopNameTaken(song, source, loop)) {
      fail('command.loop_duplicate', `Loop ${loop} already exists`, { loop });
    }
    source.loops.push(loop);
  } else if (!source.loops.includes(loop)) {
    fail('command.loop_missing', `Loop ${loop} does not exist`, { loop });
  }
  applyAddAction(plan, {
    ...command,
    action: {
      id: command.actionId,
      type: 'recordLoop',
      bar: command.bar,
      durationBars: command.durationBars,
      source: source.alias,
      loop,
      ...(command.quantization === undefined ? {} : { quantization: command.quantization }),
      ...(command.warningBars === undefined ? {} : { warningBars: command.warningBars }),
    },
  });
}

function sourceDependencies(song, alias, loop) {
  return song.parts.flatMap((part) => part.actions.filter((action) => (
    action.source === alias && (loop === undefined || action.loop === loop)
  )).map((action) => ({ partId: part.id, actionId: action.id, type: action.type })));
}

/**
 * P6: Sources, Loops and Clips share ONE set of names within a Song
 * (`uniqueLogicalAlias`), but the editor shows a Loop as a child of its
 * Source, so naming a Source "Bass" and its Loop "Bass" is the obvious thing
 * to try and is refused. Worse, the refusal used to name the wrong kind of
 * thing: renaming a Source to a name held by a Loop reported "Source Bass
 * already exists" when no Source was called Bass. The maintainer lost a stretch of
 * 2026-09-05 to exactly that. Name what actually holds it.
 */
function aliasHolder(song, alias) {
  if (song.sources.some((source) => source.alias === alias)) return 'a Source';
  const owner = song.sources.find((source) => source.loops.includes(alias));
  if (owner) return `a Loop on ${owner.alias}`;
  if (song.assets.some((asset) => asset.alias === alias)) return 'a Clip';
  return 'something else in this Song';
}

// Maintainer, 2026-09-18: a Loop's name is unique on its lane (the compiler and
// runtime key loops by Source and name); two lanes may both hold a "Take A".
// It may not be a Source's or an Asset's name.
function loopNameTaken(song, source, loop) {
  return (source?.loops ?? []).includes(loop)
    || song.sources.some(({ alias }) => alias === loop)
    || song.assets.some(({ alias }) => alias === loop);
}

function failAliasTaken(song, alias, code, field) {
  fail(
    code,
    `"${alias}" is already used by ${aliasHolder(song, alias)}. `
    + 'Sources, Loops and Clips share one set of names within a Song.',
    { [field]: alias },
  );
}

function applyRenameSource(plan, command) {
  const song = findSong(plan, command.songId);
  const source = findSource(song, command.source);
  const alias = requireText(command.alias, 'alias');
  if (alias !== source.alias && uniqueLogicalAlias(song, alias) !== alias) {
    failAliasTaken(song, alias, 'command.source_duplicate', 'source');
  }
  const previous = source.alias;
  const entryForName = plan.rig?.sourceBank?.find(({ id }) => id === source.sourceBankId);
  const shownBefore = songSourceName(source, entryForName);
  source.alias = alias;
  for (const part of song.parts) {
    for (const action of part.actions) {
      if (action.source === previous) action.source = alias;
      // S3b: automation is authored by Source alias (`<alias>/volume` …).
      if (typeof action.target === 'string' && action.target.startsWith(`${previous}/`)) {
        action.target = `${alias}${action.target.slice(previous.length)}`;
      }
    }
  }
  // T6: a name other than the Bank entry's is a rename on purpose; typing the
  // Bank entry's name back returns the Source to following it.
  const entry = plan.rig?.sourceBank?.find(({ id }) => id === source.sourceBankId);
  if (alias === bankSourceName(entry)) delete source.renamed;
  else source.renamed = true;
  // K7: default-named loops follow the name the Source now shows.
  renameDefaultLoops(song, source, shownBefore, songSourceName(source, entry));
}

function applyDuplicateSource(plan, command) {
  const song = findSong(plan, command.songId);
  const source = findSource(song, command.source);
  const alias = requireText(command.alias, 'alias');
  if (uniqueLogicalAlias(song, alias) !== alias) {
    fail('command.source_duplicate', `Source ${alias} already exists`, { source: alias });
  }
  // Maintainer, 2026-09-18: a second lane on the same track starts with no loops
  // (its first REC names one); "Take A Copy" was never a loop anyone wanted.
  song.sources.push({
    ...clone(source),
    alias,
    loops: [],
    ...(source.laneIds ? { laneIds: [] } : {}),
    // T6: a copy has its own name, or it would show its original's Bank name.
    renamed: true,
  });
  if (song.sources.at(-1).laneIds?.length === 0) delete song.sources.at(-1).laneIds;
}

function applyRenameSourceLoop(plan, command) {
  const song = findSong(plan, command.songId);
  const source = findSource(song, command.source);
  const previous = requireText(command.loop, 'loop');
  if (!source.loops.includes(previous)) fail('command.loop_missing', `Loop ${previous} does not exist`);
  const loop = requireText(command.name, 'name');
  if (loop !== previous && loopNameTaken(song, source, loop)) {
    failAliasTaken(song, loop, 'command.loop_duplicate', 'loop');
  }
  source.loops[source.loops.indexOf(previous)] = loop;
  for (const part of song.parts) {
    for (const action of part.actions) {
      if (action.source === source.alias && action.loop === previous) action.loop = loop;
    }
  }
}

function applyDeleteSourceLoop(plan, command) {
  const song = findSong(plan, command.songId);
  const source = findSource(song, command.source);
  const loop = requireText(command.loop, 'loop');
  if (!source.loops.includes(loop)) fail('command.loop_missing', `Loop ${loop} does not exist`);
  const dependencies = sourceDependencies(song, source.alias, loop);
  if (dependencies.length > 0 && command.cascade !== true) {
    fail('command.loop_in_use', `Loop ${loop} is used by ${dependencies.length} action(s)`, {
      source: source.alias, loop, dependencies,
    });
  }
  source.loops = source.loops.filter((candidate) => candidate !== loop);
  if (command.cascade === true) {
    for (const part of song.parts) {
      part.actions = part.actions.filter((action) => !(
        action.source === source.alias && action.loop === loop
      ));
    }
  }
}

function applyDeleteSource(plan, command) {
  const song = findSong(plan, command.songId);
  const source = findSource(song, command.source);
  const dependencies = sourceDependencies(song, source.alias);
  if (dependencies.length > 0 && command.cascade !== true) {
    fail('command.source_in_use', `Source ${source.alias} is used by ${dependencies.length} action(s)`, {
      source: source.alias,
      dependencies,
    });
  }
  if (command.cascade === true) {
    for (const part of song.parts) {
      part.actions = part.actions.filter((action) => action.source !== source.alias);
    }
  }
  song.sources = song.sources.filter((candidate) => candidate.alias !== source.alias);
}

function applyAddPlayRegion(plan, command) {
  const song = findSong(plan, command.songId);
  const source = findSource(song, command.source);
  const loop = requireText(command.loop, 'loop');
  if (!source.loops.includes(loop)) fail('command.loop_missing', `Loop ${loop} does not exist`);
  requireInteger(command.durationBars, 'durationBars', 1);
  applyAddAction(plan, {
    ...command,
    action: {
      id: command.actionId,
      type: 'playLoop',
      bar: command.bar,
      durationBars: command.durationBars,
      source: command.source,
      loop: command.loop,
    },
  });
}

function applyResizePlayRegion(plan, command) {
  const { action } = actionContext(plan, command);
  if (action.type !== 'playLoop' || action.durationBars === undefined) {
    fail('command.play_region', `${action.id} is not a finite Play region`, {
      actionId: action.id,
    });
  }
  applyResizeAction(plan, command);
}

function applyDeletePlayRegion(plan, command) {
  const { action } = actionContext(plan, command);
  if (action.type !== 'playLoop' || action.durationBars === undefined) {
    fail('command.play_region', `${action.id} is not a finite Play region`, {
      actionId: action.id,
    });
  }
  applyDeleteAction(plan, command);
}

function applyAddAsset(plan, command) {
  const song = findSong(plan, command.songId);
  const asset = clone(command.asset);
  const alias = requireText(asset?.alias, 'asset.alias');
  if (song.assets.some((candidate) => candidate.alias === alias)) {
    fail('command.asset_duplicate', `Clip ${alias} already exists`, { asset: alias });
  }
  const laneId = plan.schemaVersion === 2 ? requireText(asset.laneId, 'asset.laneId') : undefined;
  const slot = plan.schemaVersion === 2 ? requireInteger(asset.slot, 'asset.slot') : undefined;
  const preparedId = plan.schemaVersion === 2
    ? requireText(asset.preparedId ?? `${laneId}:${slot}`, 'asset.preparedId')
    : undefined;
  if (plan.schemaVersion === 2 && preparedId !== `${laneId}:${slot}`) {
    fail('command.asset_prepared_id', 'asset.preparedId must match lane and slot');
  }
  song.assets.push({
    alias,
    kind: asset.kind ?? 'clip',
    quantization: asset.quantization ?? 'bar',
    ...(plan.schemaVersion === 2 ? {
      laneId,
      slot,
      preparedId,
      label: requireText(asset.label ?? alias, 'asset.label'),
      ...(asset.fileIdentity === undefined
        ? {}
        : { fileIdentity: requireText(asset.fileIdentity, 'asset.fileIdentity') }),
    } : {}),
  });
}

function applySetAssetAssignment(plan, command) {
  if (plan.schemaVersion !== 2) fail('command.schema', 'fixed-pool assignment requires schema version 2');
  const song = findSong(plan, command.songId);
  const asset = findAsset(song, command.asset);
  // A3 (maintainer, 2026-09-22): "remapping should happen across all Songs and not
  // need one at a time." One Asset is usually one loop that many Songs play,
  // so `scope: 'set'` remaps every Song's Asset that is the same one - the
  // same alias, or bound to the same prepared slot - in this one command, one
  // undo step. Without it, only the named Song changes.
  const targets = command.scope === 'set'
    ? plan.songs.flatMap((candidate) => candidate.assets.filter((other) => (
      other.alias === asset.alias
      || (asset.preparedId !== undefined && other.preparedId === asset.preparedId)
    )))
    : [asset];
  for (const target of targets) assignAssetSlot(target, command);
}

function assignAssetSlot(asset, command) {
  asset.laneId = requireText(command.laneId, 'laneId');
  asset.slot = requireInteger(command.slot, 'slot');
  asset.preparedId = requireText(
    command.preparedId ?? `${asset.laneId}:${asset.slot}`,
    'preparedId',
  );
  if (asset.preparedId !== `${asset.laneId}:${asset.slot}`) {
    fail('command.asset_prepared_id', 'preparedId must match lane and slot');
  }
  asset.label = requireText(command.label ?? asset.alias, 'label');
  if (command.fileIdentity === undefined || command.fileIdentity === null) {
    delete asset.fileIdentity;
  } else asset.fileIdentity = requireText(command.fileIdentity, 'fileIdentity');
}

// A4 (maintainer, 2026-09-22): "changing an Asset in the Set should automatically
// propagate into the Songs." A new clip dropped into a prepared slot in Live
// is what every Song bound to that slot plays from now on: its label and file
// follow the slot. The runtime issues this after an Asset scan; the alias -
// the Asset's name in the Songs - is left alone.
function applySyncAssetMedia(plan, command) {
  if (!Array.isArray(command.entries)) {
    fail('command.value', 'entries must be an array', { field: 'entries' });
  }
  for (const entry of command.entries) {
    const preparedId = requireText(entry?.preparedId, 'preparedId');
    const label = requireText(entry?.label, 'label');
    for (const asset of plan.songs.flatMap(({ assets }) => assets)) {
      if (asset.preparedId !== preparedId) continue;
      asset.label = label;
      if (entry.fileIdentity === undefined || entry.fileIdentity === null) {
        delete asset.fileIdentity;
      } else asset.fileIdentity = requireText(entry.fileIdentity, 'fileIdentity');
    }
  }
}

function applyDeleteAsset(plan, command) {
  const song = findSong(plan, command.songId);
  const asset = findAsset(song, command.asset);
  const action = song.parts.flatMap((part) => part.actions).find((candidate) => (
    candidate.asset === asset.alias
  ));
  if (action) {
    fail('command.asset_in_use', `Clip ${asset.alias} is used by action ${action.id}`, {
      asset: asset.alias,
      actionId: action.id,
    });
  }
  song.assets = song.assets.filter((candidate) => candidate.alias !== asset.alias);
}

function applyUpdateSourceBank(plan, command) {
  if (plan.schemaVersion !== 2) fail('command.schema', 'Source Bank editing requires schema version 2');
  const id = requireText(command.sourceBankId, 'sourceBankId');
  const entry = plan.rig.sourceBank.find((candidate) => candidate.id === id);
  if (!entry) fail('command.source_bank_missing', `Source Bank entry ${id} does not exist`);
  const patch = command.patch;
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
    fail('command.patch', 'Source Bank patch must be an object');
  }
  const allowed = new Set([
    'trackAlias',
    'inputRouting', 'inputSubRouting',
    'captureInputRouting', 'captureInputSubRouting',
    'outputRouting', 'preparedState',
    // KR walk: the first device Live reports on the track, written by the bank
    // read. It is the name the card shows when nothing was typed, so a Source
    // following it — and that Source's default loops — follow it too.
    'deviceName',
  ]);
  // K7: every Song Source following this entry shows a new name when its
  // typed name changes; their default-named loops follow.
  const shownBefore = (plan.songs ?? []).flatMap((song) => song.sources
    .filter(({ sourceBankId }) => sourceBankId === id)
    .map((source) => ({ song, source, name: songSourceName(source, entry) })));
  const mirrored = { ...patch };
  for (const [legacy, explicit] of [
    ['inputRouting', 'captureInputRouting'],
    ['inputSubRouting', 'captureInputSubRouting'],
  ]) {
    const hasLegacy = Object.hasOwn(patch, legacy);
    const hasExplicit = Object.hasOwn(patch, explicit);
    if (hasLegacy && !hasExplicit) mirrored[explicit] = patch[legacy];
    if (!hasLegacy && hasExplicit && Object.hasOwn(entry, legacy)) mirrored[legacy] = patch[explicit];
  }
  for (const [key, value] of Object.entries(mirrored)) {
    if (!allowed.has(key)) fail('command.patch', `Source Bank field ${key} is not editable`);
    if (value === undefined || value === '') delete entry[key];
    else entry[key] = requireText(value, key);
  }
  for (const { song, source, name } of shownBefore) {
    renameDefaultLoops(song, source, name, songSourceName(source, entry));
  }
}

function applySyncSourceBank(plan, command) {
  if (!Array.isArray(command.entries)) {
    fail('command.value', 'entries must be an array', { field: 'entries' });
  }
  for (const entry of command.entries) {
    applyUpdateSourceBank(plan, {
      type: 'updateSourceBank',
      sourceBankId: entry?.sourceBankId,
      patch: entry?.patch,
    });
  }
}

// S3e: the targets a drop may name are the ones Live read after prepare
// (runtime `automationTargets`: `Main` and one entry per Source Bank id, each
// with its sends by return name and its Rack's macros by name). Volume, pan,
// `Main/volume` and `Song Bus/volume` need nothing read; a send or a macro the
// snapshot lacks, or any send or macro before a prepare, is refused in words.
function automationTargetRefusal(song, target, snapshot) {
  const source = [...song.sources].sort((left, right) => right.alias.length - left.alias.length)
    .find(({ alias }) => target.startsWith(`${alias}/`));
  if (!source) return null;
  const [kind, ...rest] = target.slice(source.alias.length + 1).split('/');
  if (kind !== 'send' && kind !== 'macro') return null;
  const name = rest.join('/');
  const read = snapshot?.[source.sourceBankId];
  if (!read) return `${source.alias} was not read from Live yet — Preflight`;
  if (kind === 'send' && !(read.sends ?? []).some((send) => send.name === name)) {
    return `the Set has no return named ${name}`;
  }
  if (kind === 'macro' && !(read.macros ?? []).some((macro) => macro.name === name)) {
    return `${source.alias} has no macro ${name}`;
  }
  return null;
}

function touchedActionId(command) {
  if (command.type === 'addAction' || command.type === 'addPreparedAction') return command.action?.id;
  if (command.type === 'updateAction' && Object.hasOwn(command.patch ?? {}, 'target')) return command.actionId;
  return undefined;
}

function assertAutomationTarget(plan, command, snapshot) {
  const actionId = touchedActionId(command);
  if (actionId === undefined) return;
  const song = plan.songs.find(({ id }) => id === command.songId);
  const action = song?.parts.find(({ id }) => id === command.partId)?.actions
    .find(({ id }) => id === actionId);
  if (!action || !['setParam', 'rampParam'].includes(action.type) || typeof action.target !== 'string') return;
  const refusal = automationTargetRefusal(song, action.target, snapshot);
  if (refusal) {
    fail('command.invalid_drop', `Drop is not valid: ${refusal}`, { actionId, target: action.target });
  }
}

/**
 * Apply one immutable editor command to the normalized plan document.
 * `context.automationTargets` (S3e), when present, is what Live read: null
 * before a prepare. Absent, no target is checked (offline tools, fixtures).
 */
export function applyPlanCommand(inputPlan, command, context = {}) {
  if (!command || typeof command !== 'object' || Array.isArray(command)) {
    fail('command.object', 'command must be an object');
  }
  const plan = normalizePlan(clone(inputPlan));
  const validateDrop = command.validateDrop === true
    && analyzePlanForEditor(plan).issues.length === 0;
  switch (command.type) {
    case 'renameShow': plan.name = requireText(command.name, 'name'); break;
    case 'addSong': applyAddSong(plan, command); break;
    case 'duplicateSong': applyDuplicateSong(plan, command); break;
    case 'deleteSong': applyDeleteSong(plan, command); break;
    case 'reorderSong': applyReorderSong(plan, command); break;
    case 'renameSong': findSong(plan, command.songId).name = requireText(command.name, 'name'); break;
    case 'setSongBpm': findSong(plan, command.songId).bpm = requirePositiveNumber(command.bpm, 'bpm'); break;
    case 'setSongTransition': applySetSongTransition(plan, command); break;
    case 'setSongKey': applySetSongKey(plan, command); break;
    case 'setPartKey': applySetPartKey(plan, command); break;
    case 'addPart': applyAddPart(plan, command); break;
    case 'deletePart': applyDeletePart(plan, command); break;
    case 'duplicatePart': applyDuplicatePart(plan, command); break;
    case 'renamePart': {
      const song = findSong(plan, command.songId);
      findPart(song, command.partId).name = requireText(command.name, 'name');
      break;
    }
    case 'reorderPart': applyReorderPart(plan, command); break;
    case 'setPartDuration': applySetPartDuration(plan, command); break;
    case 'setPartRepeat': applySetRepeat(plan, command); break;
    case 'setManualHold': applySetManualHold(plan, command); break;
    case 'moveAction': applyMoveAction(plan, command); break;
    case 'resizeAction': applyResizeAction(plan, command); break;
    case 'updateAction': applyUpdateAction(plan, command); break;
    case 'addAction': applyAddAction(plan, command); break;
    case 'addPreparedAction': applyAddPreparedAction(plan, command); break;
    case 'deleteAction': applyDeleteAction(plan, command); break;
    case 'duplicateAction': applyDuplicateAction(plan, command); break;
    case 'addSource': applyAddSource(plan, command); break;
    case 'renameSource': applyRenameSource(plan, command); break;
    case 'duplicateSource': applyDuplicateSource(plan, command); break;
    case 'setSourceAssignment': applySetSourceAssignment(plan, command); break;
    case 'setSourceSound': applySetSourceSound(plan, command); break;
    case 'setSourceVariation': applySetSourceVariation(plan, command); break;
    case 'addSourceLoop': applyAddSourceLoop(plan, command); break;
    case 'addRecordAction': applyAddRecordAction(plan, command); break;
    case 'renameSourceLoop': applyRenameSourceLoop(plan, command); break;
    case 'deleteSourceLoop': applyDeleteSourceLoop(plan, command); break;
    case 'deleteSource': applyDeleteSource(plan, command); break;
    case 'addPlayRegion': applyAddPlayRegion(plan, command); break;
    case 'resizePlayRegion': applyResizePlayRegion(plan, command); break;
    case 'deletePlayRegion': applyDeletePlayRegion(plan, command); break;
    case 'addAsset': applyAddAsset(plan, command); break;
    case 'setAssetAssignment': applySetAssetAssignment(plan, command); break;
    case 'deleteAsset': applyDeleteAsset(plan, command); break;
    case 'updateSourceBank': applyUpdateSourceBank(plan, command); break;
    case 'syncSourceBank': applySyncSourceBank(plan, command); break;
    case 'syncAssetMedia': applySyncAssetMedia(plan, command); break;
    case 'setCaptureMetronome': {
      const mode = requireText(command.mode, 'mode');
      if (!CAPTURE_METRONOME_MODES.includes(mode)) {
        fail('command.capture_metronome', `${mode} is not a capture-click mode`, { mode });
      }
      findSong(plan, command.songId).captureMetronome = mode;
      break;
    }
    default: fail('command.type', `Unknown plan command: ${command.type ?? ''}`);
  }
  const normalized = normalizePlan(plan);
  assertBlocksFitParts(normalized);
  if (Object.hasOwn(context, 'automationTargets')) {
    assertAutomationTarget(normalized, command, context.automationTargets);
  }
  if (validateDrop) {
    const issues = analyzePlanForEditor(normalized).issues;
    if (issues.length > 0) {
      fail('command.invalid_drop', `Drop is not valid: ${issues[0].message}`, {
        issues,
      });
    }
  }
  return normalized;
}

// F12g: set-level commands act on the schema-v3 library (sets over the song
// library); every other command acts on the active set resolved to the
// schema-v2 shape and is written back.
const SET_COMMANDS = new Set([
  'addSet', 'renameSet', 'removeSet', 'selectSet',
  'addSongToSet', 'removeSongFromSet', 'moveSongInSet',
]);

function findSet(library, setId) {
  const id = requireText(setId ?? library.activeSetId, 'setId');
  const set = library.sets.find((candidate) => candidate.id === id);
  if (!set) fail('command.set_missing', `Set ${id} does not exist`, { setId: id });
  return set;
}

function dropOrphanSongs(library) {
  const referenced = new Set(library.sets.flatMap(({ songIds }) => songIds));
  library.songs = library.songs.filter(({ id }) => referenced.has(id));
}

function applyAddSet(library, command) {
  const setId = requireText(command.setId, 'setId');
  if (library.sets.some(({ id }) => id === setId)) {
    fail('command.set_exists', `Set ${setId} already exists`, { setId });
  }
  const name = requireText(command.name ?? `Set ${library.sets.length + 1}`, 'name');
  let songIds;
  if (Array.isArray(command.songIds) && command.songIds.length) {
    songIds = command.songIds.map((songId) => {
      const id = requireText(songId, 'songIds');
      if (!library.songs.some((song) => song.id === id)) {
        fail('command.song_missing', `Song ${id} does not exist`, { songId: id });
      }
      return id;
    });
  } else {
    // A new set starts with one new starter song so it is playable at once.
    const songId = requireText(command.songId, 'songId');
    if (library.songs.some((song) => song.id === songId)) {
      fail('command.song_exists', `Song ${songId} already exists`, { songId });
    }
    library.songs.push(createStarterSong({ id: songId, name: command.songName ?? 'Song 1' }));
    songIds = [songId];
  }
  library.sets.push({ id: setId, name, songIds });
  library.activeSetId = setId;
}

function applyRemoveSet(library, command) {
  const set = findSet(library, command.setId);
  if (library.sets.length === 1) fail('command.last_set', 'The library must keep at least one Set');
  library.sets = library.sets.filter((candidate) => candidate !== set);
  if (library.activeSetId === set.id) library.activeSetId = library.sets[0].id;
  dropOrphanSongs(library);
}

function applyAddSongToSet(library, command) {
  const set = findSet(library, command.setId);
  const songId = requireText(command.songId, 'songId');
  if (!library.songs.some((song) => song.id === songId)) {
    fail('command.song_missing', `Song ${songId} does not exist`, { songId });
  }
  if (set.songIds.includes(songId)) {
    fail('command.song_in_set', `Song ${songId} is already in the Set`, { songId });
  }
  const index = Number.isInteger(command.toIndex)
    ? Math.max(0, Math.min(set.songIds.length, command.toIndex))
    : set.songIds.length;
  set.songIds.splice(index, 0, songId);
}

function applyRemoveSongFromSet(library, command) {
  const set = findSet(library, command.setId);
  const songId = requireText(command.songId, 'songId');
  if (!set.songIds.includes(songId)) {
    fail('command.song_missing', `Song ${songId} is not in the Set`, { songId });
  }
  if (set.songIds.length === 1) fail('command.last_song', 'A Set must keep at least one Song');
  set.songIds = set.songIds.filter((id) => id !== songId);
  dropOrphanSongs(library);
}

function applyMoveSongInSet(library, command) {
  const set = findSet(library, command.setId);
  const songId = requireText(command.songId, 'songId');
  const fromIndex = set.songIds.indexOf(songId);
  if (fromIndex < 0) fail('command.song_missing', `Song ${songId} is not in the Set`, { songId });
  const toIndex = Math.max(0, Math.min(
    set.songIds.length - 1,
    requireInteger(command.toIndex, 'toIndex'),
  ));
  set.songIds.splice(fromIndex, 1);
  set.songIds.splice(toIndex, 0, songId);
}

/** Apply one set-level command to the schema-v3 library document. */
export function applyLibraryCommand(inputLibrary, command) {
  const library = wrapAsLibrary(clone(inputLibrary));
  switch (command.type) {
    case 'addSet': applyAddSet(library, command); break;
    case 'renameSet': findSet(library, command.setId).name = requireText(command.name, 'name'); break;
    case 'removeSet': applyRemoveSet(library, command); break;
    case 'selectSet': library.activeSetId = findSet(library, command.setId).id; break;
    case 'addSongToSet': applyAddSongToSet(library, command); break;
    case 'removeSongFromSet': applyRemoveSongFromSet(library, command); break;
    case 'moveSongInSet': applyMoveSongInSet(library, command); break;
    default: fail('command.type', `Unknown library command: ${command.type ?? ''}`);
  }
  return normalizePlan(library);
}

export function isLibraryCommand(command) {
  return Boolean(command && SET_COMMANDS.has(command.type));
}

/**
 * The editor's undo history. It holds the schema-v3 LIBRARY; `snapshot()`
 * and `state().plan` are the active set resolved to the schema-v2 shape,
 * so every existing consumer is unchanged. Set-level commands (addSet,
 * renameSet, removeSet, selectSet, addSongToSet, removeSongFromSet,
 * moveSongInSet) act on the library; everything else acts on the active set
 * and is written back.
 */
export class PlanHistory {
  constructor(plan = null) {
    this.present = wrapAsLibrary(plan === null ? null : clone(plan));
    this.past = [];
    this.future = [];
  }

  replace(plan) {
    this.present = wrapAsLibrary(plan === null ? null : clone(plan));
    this.past = [];
    this.future = [];
    return this.snapshot();
  }

  library() {
    return clone(this.present);
  }

  execute(command, context) {
    if (this.present === null) fail('command.plan_missing', 'Create a Set before editing');
    const next = isLibraryCommand(command)
      ? applyLibraryCommand(this.present, command)
      : applyActiveSetEdit(this.present, applyPlanCommand(resolveActiveSet(this.present), command, context));
    this.past.push(this.present);
    this.present = next;
    this.future = [];
    return this.snapshot();
  }

  undo() {
    if (!this.past.length) fail('command.undo_empty', 'There is nothing to undo');
    this.future.push(this.present);
    this.present = this.past.pop();
    return this.snapshot();
  }

  redo() {
    if (!this.future.length) fail('command.redo_empty', 'There is nothing to redo');
    this.past.push(this.present);
    this.present = this.future.pop();
    return this.snapshot();
  }

  snapshot() {
    return this.present === null ? null : resolveActiveSet(this.present);
  }

  state(preflight = { status: 'not_run' }) {
    const plan = this.snapshot();
    const validation = plan === null
      ? { ok: false, errors: [{ path: '$', code: 'plan.missing', message: 'Create a starter Set' }] }
      : validatePlan(plan);
    const analysis = analyzePlanForEditor(plan);
    return {
      plan,
      library: this.library(),
      setList: setListFor(this.present),
      validation: validation.ok || plan === null
        ? validation
        : { ok: false, errors: analysis.issues },
      analysis,
      preflight: clone(preflight),
      canUndo: this.past.length > 0,
      canRedo: this.future.length > 0,
      serialized: plan === null ? '' : serializePlan(plan),
    };
  }
}
