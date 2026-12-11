import {
  ACTION_TYPES,
  AUTOMATION_ROWS,
  BLOCK_ACTIONS,
  CAPTURE_METRONOME_MODES,
  QUANTIZATIONS,
  RECORD_LENGTHS,
  RETIRED_ACTIONS,
  TRANSITION_MODES,
} from './types.js';
import { finiteMonitorIssues } from './song-geometry.js';
import { validateKey } from './key.js';
import { validateTranspose } from './transpose.js';
import { bankSourceName, songSourceName } from './source-name.js';

const ACTION_SET = new Set(ACTION_TYPES);
const QUANTIZATION_SET = new Set(QUANTIZATIONS);
const BLOCK_SET = new Set(BLOCK_ACTIONS);
const CAPTURE_METRONOME_SET = new Set(CAPTURE_METRONOME_MODES);
const TRANSITION_SET = new Set(TRANSITION_MODES);

// S2d: a key is `Root Scale` as Live's control bar shows it. The root and the
// scale are Live's own names (core/model/key.js); a wrong one is reported on
// the field, a non-object on the key itself, an extra field by its name.
function validateKeyField(errors, key, path, codePrefix) {
  for (const { field, code } of validateKey(key)) {
    if (code === 'key.object') {
      add(errors, path, `${codePrefix}.key`, 'must be an object with root and scale');
    } else if (code === 'key.root') {
      add(errors, `${path}.root`, `${codePrefix}.key_root`, 'must be one of the twelve pitch classes as Live names them');
    } else if (code === 'key.scale') {
      add(errors, `${path}.scale`, `${codePrefix}.key_scale`, 'must be one of Live 12\'s scale names');
    } else {
      add(errors, `${path}.${field}`, `${codePrefix}.key_field`, 'is not part of a key');
    }
  }
}
const RECORD_LENGTH_SET = new Set(RECORD_LENGTHS);

function isObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function isIntegerAtLeast(value, minimum) {
  return Number.isInteger(value) && value >= minimum;
}

function add(errors, path, code, message, details) {
  errors.push({ path, code, message, ...(details ? { details } : {}) });
}

function contextualIssueSink(errors, context) {
  return {
    push(...issues) {
      return errors.push(...issues.map((entry) => ({ ...entry, ...context })));
    },
  };
}

function pushGeometryIssues(errors, song, issues, editorContext) {
  if (!editorContext) {
    errors.push(...issues);
    return;
  }
  for (const entry of issues) {
    const actionId = entry.details?.actionId ?? entry.details?.conflictingActionId;
    const part = actionId === undefined
      ? undefined
      : song.parts.find((candidate) => candidate.actions.some(({ id }) => id === actionId));
    const sink = contextualIssueSink(errors, {
      ...(part ? { partId: part.id, partName: part.name } : {}),
      ...(actionId ? { actionId } : {}),
    });
    sink.push(entry);
  }
}

function rejectUnknownKeys(errors, value, path, allowed) {
  if (!isObject(value)) return;
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) {
      add(errors, `${path}.${key}`, 'schema.unknown_property', 'is not part of the plan schema');
    }
  }
}

function requireString(errors, value, path, code = 'schema.string') {
  if (!isNonEmptyString(value)) add(errors, path, code, 'must be a non-empty string');
}

function requireInteger(errors, value, path, code = 'schema.integer') {
  if (!Number.isInteger(value)) add(errors, path, code, 'must be an integer');
}

// Maintainer, 2026-09-18: a Loop's name is unique on its lane — the compiler and
// runtime key every loop by Source and name — so two lanes may both hold a
// "Take A". Sources and Assets still share one set of names, and a Loop may
// not take one of those.
function validateAliases(song, songPath, errors) {
  const seen = new Map();
  const aliases = [];
  (Array.isArray(song.sources) ? song.sources : []).forEach((source, sourceIndex) => {
    aliases.push([source?.alias, `${songPath}.sources[${sourceIndex}].alias`]);
  });
  (Array.isArray(song.assets) ? song.assets : []).forEach((asset, assetIndex) => {
    aliases.push([asset?.alias, `${songPath}.assets[${assetIndex}].alias`]);
  });
  for (const [alias, path] of aliases) {
    if (!isNonEmptyString(alias)) continue;
    if (seen.has(alias)) {
      add(errors, path, 'alias.duplicate', `duplicates logical alias at ${seen.get(alias)}`);
    } else {
      seen.set(alias, path);
    }
  }
  (Array.isArray(song.sources) ? song.sources : []).forEach((source, sourceIndex) => {
    const lane = new Map();
    (Array.isArray(source?.loops) ? source.loops : []).forEach((loop, loopIndex) => {
      if (!isNonEmptyString(loop)) return;
      const path = `${songPath}.sources[${sourceIndex}].loops[${loopIndex}]`;
      if (seen.has(loop)) add(errors, path, 'alias.duplicate', `duplicates logical alias at ${seen.get(loop)}`);
      else if (lane.has(loop)) add(errors, path, 'alias.duplicate', `duplicates loop at ${lane.get(loop)}`);
      else lane.set(loop, path);
    });
  });
}

function validateTrackEntry(entry, path, errors, { source = false } = {}) {
  if (!isObject(entry)) {
    add(errors, path, 'schema.object', 'rig track entry must be an object');
    return null;
  }
  rejectUnknownKeys(errors, entry, path, new Set([
    'id', 'type', 'trackAlias',
    ...(source
      ? [
        'inputRouting', 'inputSubRouting',
        'captureInputRouting', 'captureInputSubRouting',
        // KR walk: the first device Live reports on the track, written by the
        // bank read — the name the card shows when nothing was typed.
        'outputRouting', 'preparedState', 'deviceName',
      ]
      : []),
  ]));
  requireString(errors, entry.id, `${path}.id`, 'rig.id');
  requireString(errors, entry.trackAlias, `${path}.trackAlias`, 'rig.track_alias');
  if (!['audio', 'midi'].includes(entry.type)) {
    add(errors, `${path}.type`, 'rig.type', 'must be audio or midi');
  }
  for (const key of [
    'inputRouting', 'inputSubRouting',
    'captureInputRouting', 'captureInputSubRouting',
    'outputRouting', 'preparedState', 'deviceName',
  ]) {
    if (entry[key] !== undefined) requireString(errors, entry[key], `${path}.${key}`, 'rig.routing');
  }
  if (entry.inputRouting && entry.captureInputRouting
    && entry.inputRouting !== entry.captureInputRouting) {
    add(
      errors,
      `${path}.captureInputRouting`,
      'rig.capture_route_conflict',
      'must match legacy inputRouting when both are present',
    );
  }
  if (entry.inputSubRouting && entry.captureInputSubRouting
    && entry.inputSubRouting !== entry.captureInputSubRouting) {
    add(
      errors,
      `${path}.captureInputSubRouting`,
      'rig.capture_subroute_conflict',
      'must match legacy inputSubRouting when both are present',
    );
  }
  // 2026-09-20 (maintainer at the rig): a channel with no input used to be
  // `rig.capture_route_missing`, a hard plan error — so clearing a Source's
  // capture input left "All Channels" behind and the whole Set stopped
  // validating, Preflight refused to run, and the performer was shown a
  // JSONPath. "A benign setting shouldn't hold things up."
  //
  // And it IS benign: a sub-routing never reaches Live without a routing type.
  // `provisioningRoutes` does not carry it, and the input gate refuses without
  // a route (`input_gate.route`). Keeping the value is the friendlier half
  // too: the channel is still there when an input is chosen again.
  return entry;
}

function validateRig(rig, errors) {
  const context = {
    loopLanes: new Map(),
    assetLanes: new Map(),
    sourceBank: new Map(),
  };
  if (!isObject(rig)) {
    add(errors, '$.rig', 'schema.object', 'schema version 2 requires a Rig Profile object');
    return context;
  }
  rejectUnknownKeys(errors, rig, '$.rig', new Set([
    'id', 'assetContentSlots', 'assetStopSlot',
    'loopLanes', 'assetLanes', 'sourceBank', 'songBus', 'control', 'showPrint',
  ]));
  requireString(errors, rig.id, '$.rig.id', 'rig.id');
  requireInteger(errors, rig.assetContentSlots, '$.rig.assetContentSlots', 'rig.asset_content_slots');
  requireInteger(errors, rig.assetStopSlot, '$.rig.assetStopSlot', 'rig.asset_stop_slot');
  if (Number.isInteger(rig.assetContentSlots) && rig.assetContentSlots < 1) {
    add(
      errors,
      '$.rig.assetContentSlots',
      'rig.asset_content_slots',
      'must be at least 1',
    );
  }
  if (
    Number.isInteger(rig.assetStopSlot)
    && Number.isInteger(rig.assetContentSlots)
    && rig.assetStopSlot < rig.assetContentSlots
  ) {
    add(
      errors,
      '$.rig.assetStopSlot',
      'rig.asset_stop_slot',
      'must be outside the managed Asset content window',
    );
  }
  const allIds = new Map();
  const allTracks = new Map();
  const register = (entry, path, collection) => {
    if (!entry || !isNonEmptyString(entry.id)) return;
    if (allIds.has(entry.id)) {
      add(errors, `${path}.id`, 'rig.id_duplicate', `duplicates rig id at ${allIds.get(entry.id)}`);
    } else {
      allIds.set(entry.id, `${path}.id`);
      context[collection]?.set(entry.id, entry);
    }
    if (!isNonEmptyString(entry.trackAlias)) return;
    if (allTracks.has(entry.trackAlias)) {
      add(
        errors,
        `${path}.trackAlias`,
        'rig.track_duplicate',
        `duplicates track alias at ${allTracks.get(entry.trackAlias)}`,
      );
    } else {
      allTracks.set(entry.trackAlias, `${path}.trackAlias`);
    }
  };

  for (const collection of ['loopLanes', 'assetLanes', 'sourceBank']) {
    const entries = rig[collection];
    if (!Array.isArray(entries)) {
      add(errors, `$.rig.${collection}`, 'schema.array', 'must be an array');
      continue;
    }
    entries.forEach((entry, index) => {
      const path = `$.rig.${collection}[${index}]`;
      register(
        validateTrackEntry(entry, path, errors, { source: collection === 'sourceBank' }),
        path,
        collection,
      );
    });
  }
  for (const singleton of ['songBus', 'control']) {
    const path = `$.rig.${singleton}`;
    register(validateTrackEntry(rig[singleton], path, errors), path);
  }
  if (rig.showPrint !== undefined) {
    const path = '$.rig.showPrint';
    register(validateTrackEntry(rig.showPrint, path, errors), path);
  }
  return context;
}

// Series TV (maintainer, 2026-09-19): a PLAY of a MIDI loop may carry a transpose
// (core/model/transpose.js validates the shape and range). PLAY only; never
// on an audio Source; degrees need a key in force — the Part's, else the
// Song's — because the scale steps are the key's.
function validateTransposeField(errors, action, actionPath, source, part, songKey) {
  const path = `${actionPath}.transpose`;
  for (const { field, code } of validateTranspose(action.transpose)) {
    if (code === 'transpose.object') add(errors, path, code, 'must be an object with unit and amount');
    else if (code === 'transpose.unit') add(errors, `${path}.unit`, code, 'must be semitones or degrees');
    else if (code === 'transpose.amount') add(errors, `${path}.amount`, code, 'must be a whole number from -12 to 12, never 0');
    else add(errors, `${path}.${field}`, code, 'is not part of a transpose');
  }
  if (action.type !== 'playLoop') {
    add(errors, path, 'transpose.type', 'only a PLAY block plays a take transposed');
    return;
  }
  if (source && source.type !== 'midi') {
    add(errors, path, 'transpose.audio', 'a transpose needs a MIDI Source; an audio take cannot be transposed');
    return;
  }
  if (action.transpose?.unit === 'degrees' && !(isObject(part) && part.key) && !songKey) {
    add(errors, path, 'transpose.no_key', 'degrees need a key in force: set the Part\'s key or the Song\'s');
  }
}

function validateAction(action, actionPath, part, sources, assets, errors, schemaVersion, songKey) {
  if (!isObject(action)) {
    add(errors, actionPath, 'schema.object', 'action must be an object');
    return;
  }
  // S3b: no backward compatibility. A retired type is refused by name with
  // the reason in words, and nothing else about it is worth reporting.
  if (Object.hasOwn(RETIRED_ACTIONS, action.type)) {
    add(
      errors,
      `${actionPath}.type`,
      'action.retired',
      `${action.type} was retired in Series 3: ${RETIRED_ACTIONS[action.type]}`,
    );
    return;
  }
  rejectUnknownKeys(errors, action, actionPath, new Set([
    'id', 'type', 'bar', 'durationBars', 'quantization', 'warningBars', 'color',
    'source', 'loop', 'asset', 'target', 'value', 'from', 'to', 'row', 'text',
    'tempo', 'bpm', 'timeSig', 'meter', 'transpose',
  ]));
  requireString(errors, action.id, `${actionPath}.id`);
  if (!ACTION_SET.has(action.type)) {
    add(errors, `${actionPath}.type`, 'action.type', 'is not a V1 action type');
  }
  if (!isIntegerAtLeast(action.bar, 1)) {
    add(errors, `${actionPath}.bar`, 'action.bar', 'must be an integer bar at least 1');
  }
  if (!QUANTIZATION_SET.has(action.quantization)) {
    add(errors, `${actionPath}.quantization`, 'action.quantization', 'must be bar or beat');
  } else if (action.quantization === 'beat' && action.type !== 'triggerOneShot') {
    // Maintainer, 2026-09-18 (the maintainer's private todo notes): every scheduled action fires on the
    // bar and the runtime never read this field, so `beat` is refused rather
    // than promised. A one-shot fired by hand from the HUD still uses it.
    add(errors, `${actionPath}.quantization`, 'action.quantization', 'beat is only for a one-shot; scheduled actions fire on the bar');
  }
  if (!isIntegerAtLeast(action.warningBars, 0)) {
    add(errors, `${actionPath}.warningBars`, 'action.warning_bars', 'must be an integer at least 0');
  }

  // S3b: a block carries a length and ends inside its Part; a point has none.
  const block = BLOCK_SET.has(action.type);
  const hasDuration = action.durationBars !== undefined;
  const validDuration = isIntegerAtLeast(action.durationBars, 1);
  if (block && !validDuration) {
    const code = action.type === 'recordLoop'
      ? 'record.duration'
      : action.type === 'rampParam' ? 'ramp.duration' : 'action.duration';
    add(errors, `${actionPath}.durationBars`, code, 'a block needs a whole length of at least 1 bar');
  }
  if (!block && hasDuration && ACTION_SET.has(action.type)) {
    add(errors, `${actionPath}.durationBars`, 'action.point_has_duration', 'a point has no length');
  }
  if (isIntegerAtLeast(action.bar, 1) && isIntegerAtLeast(part.bars, 1)) {
    if (action.bar > part.bars) {
      add(errors, actionPath, 'action.out_of_bounds', 'action must fit within the Part bar grid');
    } else if (block && validDuration && action.bar + action.durationBars - 1 > part.bars) {
      add(errors, actionPath, 'action.out_of_bounds', 'a block ends inside its Part');
    }
  }

  const source = sources.get(action.source);
  if (['recordLoop', 'playLoop', 'overdubLoop', 'monitorOn'].includes(action.type) && !source) {
    add(errors, `${actionPath}.source`, 'action.source', 'must reference an existing Source alias');
  }
  if (['recordLoop', 'playLoop', 'overdubLoop'].includes(action.type)) {
    if (!source?.loops?.includes(action.loop)) {
      add(errors, `${actionPath}.loop`, 'action.loop', 'must reference a Loop owned by the Source');
    }
  }
  // Series OD: an OVERDUB adds notes into a MIDI clip; an audio take has none.
  if (action.type === 'overdubLoop' && source && source.type !== 'midi') {
    add(errors, `${actionPath}.source`, 'overdub.audio', 'Overdub needs a MIDI Source; an audio take cannot be overdubbed');
  }
  if (
    action.type === 'recordLoop'
    && validDuration
    && schemaVersion === 2
    && !RECORD_LENGTH_SET.has(action.durationBars)
  ) {
    add(errors, `${actionPath}.durationBars`, 'record.length', 'must be 1, 2, or 4 bars');
  }
  if (['launchClip', 'triggerOneShot'].includes(action.type) && !assets.has(action.asset)) {
    add(errors, `${actionPath}.asset`, 'action.asset', 'must reference an existing Clip alias');
  }
  if (['setParam', 'rampParam'].includes(action.type)) {
    requireString(errors, action.target, `${actionPath}.target`, 'action.target');
    if (!Number.isInteger(action.row) || action.row < 0 || action.row >= AUTOMATION_ROWS) {
      add(errors, `${actionPath}.row`, 'automation.row', `must be an automation row 0 to ${AUTOMATION_ROWS - 1}`);
    }
  }
  if (action.type === 'setParam' && action.value === undefined) {
    add(errors, `${actionPath}.value`, 'set_param.value', 'is required');
  }
  if (action.type === 'rampParam') {
    if (typeof action.from !== 'number' || !Number.isFinite(action.from)) {
      add(errors, `${actionPath}.from`, 'ramp.from', 'must be a finite number');
    }
    if (typeof action.to !== 'number' || !Number.isFinite(action.to)) {
      add(errors, `${actionPath}.to`, 'ramp.to', 'must be a finite number');
    }
  }
  if (action.type === 'cue') requireString(errors, action.text, `${actionPath}.text`, 'cue.text');
  if (action.transpose !== undefined) {
    validateTransposeField(errors, action, actionPath, source, part, songKey);
  }

  if ('tempo' in action || 'bpm' in action) {
    add(errors, actionPath, 'song.tempo_change_unsupported', 'tempo changes inside a V1 song are unsupported');
  }
  if ('timeSig' in action || 'meter' in action) {
    add(errors, actionPath, 'song.meter_change_unsupported', 'meter changes inside a V1 song are unsupported');
  }
}

function validateSong(song, songIndex, errors, schemaVersion, rig, editorContext) {
  const songPath = `$.songs[${songIndex}]`;
  if (!isObject(song)) {
    add(errors, songPath, 'schema.object', 'song must be an object');
    return;
  }
  if (editorContext) {
    errors = contextualIssueSink(errors, {
      ...(isNonEmptyString(song.id) ? { songId: song.id } : {}),
      ...(isNonEmptyString(song.name) ? { songName: song.name } : {}),
    });
  }
  rejectUnknownKeys(errors, song, songPath, new Set([
    'id', 'name', 'bpm', 'timeSig', 'captureMetronome', 'sources', 'assets',
    'parts', 'arrangement', 'transition', 'key',
  ]));
  requireString(errors, song.id, `${songPath}.id`);
  requireString(errors, song.name, `${songPath}.name`);
  if (typeof song.bpm !== 'number' || !Number.isFinite(song.bpm) || song.bpm <= 0) {
    add(errors, `${songPath}.bpm`, 'song.bpm', 'must be a positive finite number');
  }
  if (!isObject(song.timeSig)) {
    add(errors, `${songPath}.timeSig`, 'song.time_signature', 'must be an object');
  } else if (
    !isIntegerAtLeast(song.timeSig.num, 1)
    || !isIntegerAtLeast(song.timeSig.den, 1)
  ) {
    add(errors, `${songPath}.timeSig`, 'song.time_signature', 'num and den must be positive integers');
  }
  // S2d: a Song with no key leaves the Set's scale alone.
  if (song.key !== undefined) validateKeyField(errors, song.key, `${songPath}.key`, 'song');
  if (!CAPTURE_METRONOME_SET.has(song.captureMetronome)) {
    add(
      errors,
      `${songPath}.captureMetronome`,
      'song.capture_metronome',
      `must be one of ${CAPTURE_METRONOME_MODES.join(', ')}`,
    );
  }

  if (!Array.isArray(song.sources)) add(errors, `${songPath}.sources`, 'schema.array', 'must be an array');
  if (!Array.isArray(song.assets)) add(errors, `${songPath}.assets`, 'schema.array', 'must be an array');
  if (!Array.isArray(song.parts)) add(errors, `${songPath}.parts`, 'schema.array', 'must be an array');
  if (!Array.isArray(song.arrangement)) {
    add(errors, `${songPath}.arrangement`, 'schema.array', 'must be an array');
  }

  const sources = new Map();
  const assignedLanes = new Map();
  // KR walk: what each Source Bank track is already told to play in this Song.
  const trackSounds = new Map();
  (Array.isArray(song.sources) ? song.sources : []).forEach((source, sourceIndex) => {
    const sourcePath = `${songPath}.sources[${sourceIndex}]`;
    if (!isObject(source)) {
      add(errors, sourcePath, 'schema.object', 'source must be an object');
      return;
    }
    rejectUnknownKeys(
      errors,
      source,
      sourcePath,
      new Set([
        'alias', 'type', 'loops', 'rerecord',
        ...(schemaVersion === 2 ? ['sourceBankId', 'laneIds', 'sound', 'variation', 'renamed'] : []),
      ]),
    );
    requireString(errors, source.alias, `${sourcePath}.alias`);
    if (!['audio', 'midi'].includes(source.type)) {
      add(errors, `${sourcePath}.type`, 'source.type', 'must be audio or midi');
    }
    if (!Array.isArray(source.loops)) {
      add(errors, `${sourcePath}.loops`, 'schema.array', 'must be an array');
    } else {
      source.loops.forEach((loop, loopIndex) => {
        requireString(errors, loop, `${sourcePath}.loops[${loopIndex}]`);
      });
    }
    if (source.rerecord !== undefined && typeof source.rerecord !== 'boolean') {
      add(errors, `${sourcePath}.rerecord`, 'source.rerecord', 'must be boolean when present');
    }
    // T6: a Source renamed on purpose stops showing its Bank entry's name.
    if (source.renamed !== undefined && source.renamed !== true) {
      add(errors, `${sourcePath}.renamed`, 'source.renamed', 'must be true when present');
    }
    // S2c: a sound is the chain name the Rack shows, chosen per Song on a
    // MIDI Source; the transition selects it before the count-in.
    if (source.sound !== undefined) {
      if (!isNonEmptyString(source.sound)) {
        add(errors, `${sourcePath}.sound`, 'source.sound', 'must be a Rack chain name when present');
      } else if (source.type !== 'midi') {
        add(errors, `${sourcePath}.sound`, 'source.sound_type', 'only a MIDI Source has a sound');
      }
    }
    // K4: a variation is the index of a Rack macro variation, per Song, on any
    // Source; the transition recalls it after the sounds.
    if (source.variation !== undefined && !(Number.isInteger(source.variation) && source.variation >= 0)) {
      add(errors, `${sourcePath}.variation`, 'source.variation', 'must be a non-negative integer when present');
    }
    if (schemaVersion === 2) {
      const bank = rig.sourceBank.get(source.sourceBankId);
      if (!bank) {
        add(
          errors,
          `${sourcePath}.sourceBankId`,
          'source.bank_missing',
          'must reference an existing Source Bank entry',
        );
      } else if (bank.type !== source.type) {
        add(errors, `${sourcePath}.sourceBankId`, 'source.bank_type', 'must match the Source type');
      }
      // KR walk (maintainer, 2026-09-15): one track plays one thing per Song. Two
      // Sources sharing a Bank entry and naming different chains (or different
      // variations) validated and compiled, and the transition recalled both
      // in order — so the last one won and both Sources played it. One naming
      // a sound and the other "Current selection" stays legal: the second
      // writes nothing.
      if (bank) {
        const trackName = bankSourceName(bank) ?? bank.trackAlias ?? source.sourceBankId;
        const played = trackSounds.get(source.sourceBankId) ?? {};
        if (isNonEmptyString(source.sound)) {
          if (played.sound !== undefined && played.sound !== source.sound) {
            add(
              errors,
              `${sourcePath}.sound`,
              'source.sound_conflict',
              `${trackName} already plays ${played.sound} for ${played.soundBy} on this track`,
            );
          } else trackSounds.set(source.sourceBankId, { ...played, sound: source.sound, soundBy: songSourceName(source, bank) });
        }
        if (Number.isInteger(source.variation) && source.variation >= 0) {
          if (played.variation !== undefined && played.variation !== source.variation) {
            add(
              errors,
              `${sourcePath}.variation`,
              'source.variation_conflict',
              `${trackName} already plays variation ${played.variation + 1} for ${played.variationBy} on this track`,
            );
          } else {
            trackSounds.set(source.sourceBankId, {
              ...(trackSounds.get(source.sourceBankId) ?? played),
              variation: source.variation,
              variationBy: songSourceName(source, bank),
            });
          }
        }
      }
      if (source.laneIds !== undefined && !Array.isArray(source.laneIds)) {
        add(errors, `${sourcePath}.laneIds`, 'source.lanes', 'must be an array when present');
      } else if (Array.isArray(source.laneIds)) {
        const local = new Set();
        source.laneIds.forEach((laneId, laneIndex) => {
          const lanePath = `${sourcePath}.laneIds[${laneIndex}]`;
          const lane = rig.loopLanes.get(laneId);
          requireString(errors, laneId, lanePath, 'source.lane');
          if (local.has(laneId)) add(errors, lanePath, 'source.lane_duplicate', 'is repeated for this Source');
          local.add(laneId);
          if (!lane) add(errors, lanePath, 'source.lane_missing', 'must reference an existing Loop Lane');
          else if (lane.type !== source.type) add(errors, lanePath, 'source.lane_type', 'must match the Source type');
          if (assignedLanes.has(laneId) && assignedLanes.get(laneId) !== source.alias) {
            add(
              errors,
              lanePath,
              'source.lane_conflict',
              `is already assigned to ${assignedLanes.get(laneId)}`,
            );
          } else assignedLanes.set(laneId, source.alias);
        });
      }
    }
    if (isNonEmptyString(source.alias)) sources.set(source.alias, source);
  });

  const assets = new Map();
  const preparedAssets = new Map();
  (Array.isArray(song.assets) ? song.assets : []).forEach((asset, assetIndex) => {
    const assetPath = `${songPath}.assets[${assetIndex}]`;
    if (!isObject(asset)) {
      add(errors, assetPath, 'schema.object', 'asset must be an object');
      return;
    }
    rejectUnknownKeys(
      errors,
      asset,
      assetPath,
      new Set([
        'alias', 'kind', 'quantization',
        ...(schemaVersion === 2
          ? ['laneId', 'slot', 'preparedId', 'label', 'fileIdentity']
          : []),
      ]),
    );
    requireString(errors, asset.alias, `${assetPath}.alias`);
    if (!['clip', 'oneShot'].includes(asset.kind)) {
      add(errors, `${assetPath}.kind`, 'asset.kind', 'must be clip or oneShot');
    }
    if (!QUANTIZATION_SET.has(asset.quantization)) {
      add(errors, `${assetPath}.quantization`, 'asset.quantization', 'must be bar or beat');
    }
    if (schemaVersion === 2) {
      if (!rig.assetLanes.has(asset.laneId)) {
        add(errors, `${assetPath}.laneId`, 'asset.lane_missing', 'must reference an existing Clip Lane');
      }
      if (asset.slot === undefined) {
        add(errors, `${assetPath}.slot`, 'asset.slot_missing', 'is required for stable prepared identity');
      } else if (!isIntegerAtLeast(asset.slot, 0)) {
        add(errors, `${assetPath}.slot`, 'asset.slot', 'must be a non-negative integer');
      }
      if (
        Number.isInteger(asset.slot)
        && Number.isInteger(rig.assetContentSlots)
        && asset.slot >= rig.assetContentSlots
      ) {
        add(errors, `${assetPath}.slot`, 'asset.slot_capacity', 'must be inside the managed content window');
      }
      if (asset.preparedId === undefined) {
        add(
          errors,
          `${assetPath}.preparedId`,
          'asset.prepared_id_missing',
          'is required for stable prepared identity',
        );
      } else requireString(errors, asset.preparedId, `${assetPath}.preparedId`, 'asset.prepared_id');
      if (asset.label !== undefined) requireString(errors, asset.label, `${assetPath}.label`, 'asset.label');
      if (asset.fileIdentity !== undefined) requireString(
        errors,
        asset.fileIdentity,
        `${assetPath}.fileIdentity`,
        'asset.file_identity',
      );
      const slot = asset.slot;
      if (isNonEmptyString(asset.laneId) && Number.isInteger(slot) && slot >= 0) {
        const preparedId = `${asset.laneId}:${slot}`;
        if (isNonEmptyString(asset.preparedId) && asset.preparedId !== preparedId) {
          add(
            errors,
            `${assetPath}.preparedId`,
            'asset.prepared_id_mismatch',
            `must equal ${preparedId}`,
          );
        }
        if (preparedAssets.has(preparedId)) {
          add(
            errors,
            `${assetPath}.slot`,
            'asset.prepared_duplicate',
            `duplicates prerecorded Clip ${preparedId} at ${preparedAssets.get(preparedId)}`,
          );
        } else preparedAssets.set(preparedId, assetPath);
      }
    }
    if (isNonEmptyString(asset.alias)) assets.set(asset.alias, asset);
  });

  validateAliases(song, songPath, errors);

  const partIds = new Set();
  (Array.isArray(song.parts) ? song.parts : []).forEach((part, partIndex) => {
    const partPath = `${songPath}.parts[${partIndex}]`;
    if (!isObject(part)) {
      add(errors, partPath, 'schema.object', 'part must be an object');
      return;
    }
    const partErrors = editorContext
      ? contextualIssueSink(errors, {
        ...(isNonEmptyString(part.id) ? { partId: part.id } : {}),
        ...(isNonEmptyString(part.name) ? { partName: part.name } : {}),
      })
      : errors;
    rejectUnknownKeys(
      partErrors,
      part,
      partPath,
      new Set(['id', 'name', 'bars', 'actions', 'tempo', 'bpm', 'timeSig', 'meter', 'key']),
    );
    // S2d: a Part's key overrides the Song's for that Part; none leaves it.
    if (part.key !== undefined) validateKeyField(partErrors, part.key, `${partPath}.key`, 'part');
    requireString(partErrors, part.id, `${partPath}.id`);
    requireString(partErrors, part.name, `${partPath}.name`);
    if (partIds.has(part.id)) add(partErrors, `${partPath}.id`, 'part.id_duplicate', 'must be unique');
    if (isNonEmptyString(part.id)) partIds.add(part.id);
    if (!isIntegerAtLeast(part.bars, 1)) {
      add(partErrors, `${partPath}.bars`, 'part.duration', 'must be an integer at least 1');
    }
    if ('tempo' in part || 'bpm' in part) {
      add(partErrors, partPath, 'song.tempo_change_unsupported', 'tempo changes inside a V1 song are unsupported');
    }
    if ('timeSig' in part || 'meter' in part) {
      add(partErrors, partPath, 'song.meter_change_unsupported', 'meter changes inside a V1 song are unsupported');
    }
    if (!Array.isArray(part.actions)) {
      add(partErrors, `${partPath}.actions`, 'schema.array', 'must be an array');
    } else {
      part.actions.forEach((action, actionIndex) => {
        validateAction(
          action,
          `${partPath}.actions[${actionIndex}]`,
          part,
          sources,
          assets,
          editorContext && isObject(action) && isNonEmptyString(action.id)
            ? contextualIssueSink(partErrors, { actionId: action.id })
            : partErrors,
          schemaVersion,
          isObject(song.key) ? song.key : undefined,
        );
      });
    }
  });

  (Array.isArray(song.arrangement) ? song.arrangement : []).forEach((entry, entryIndex) => {
    const entryPath = `${songPath}.arrangement[${entryIndex}]`;
    if (!isObject(entry)) {
      add(errors, entryPath, 'schema.object', 'arrangement entry must be an object');
      return;
    }
    const arrangedPart = song.parts.find((part) => part?.id === entry.partId);
    const entryErrors = editorContext && arrangedPart
      ? contextualIssueSink(errors, { partId: arrangedPart.id, partName: arrangedPart.name })
      : errors;
    rejectUnknownKeys(entryErrors, entry, entryPath, new Set(['partId', 'repeats']));
    if (!partIds.has(entry.partId)) {
      add(entryErrors, `${entryPath}.partId`, 'arrangement.part_missing', 'must reference an existing Part');
    }
    if (!isIntegerAtLeast(entry.repeats, 1)) {
      add(entryErrors, `${entryPath}.repeats`, 'arrangement.repeats', 'must be an integer at least 1');
    }
  });

  if (!isObject(song.transition) || !TRANSITION_SET.has(song.transition.mode)) {
    add(errors, `${songPath}.transition.mode`, 'transition.mode', 'must be auto, autoAfterPart, or wait');
  } else if (
    song.transition.mode === 'autoAfterPart'
    && !partIds.has(song.transition.partId)
  ) {
    add(errors, `${songPath}.transition.partId`, 'transition.part_missing', 'must reference an existing Part');
  }
  if (isObject(song.transition)) {
    rejectUnknownKeys(errors, song.transition, `${songPath}.transition`, new Set(['mode', 'partId']));
  }
  pushGeometryIssues(
    errors,
    song,
    finiteMonitorIssues(song, { pathPrefix: songPath }),
    editorContext,
  );
}

// F12f: the schema-version-3 container — sets over the song library.
function validateSetLibrary(plan) {
  const errors = [];
  const songIds = new Set((plan.songs ?? []).map(({ id }) => id));
  if (!Array.isArray(plan.sets) || plan.sets.length === 0) {
    add(errors, '$.sets', 'sets.array', 'must be a non-empty array of sets');
    return errors;
  }
  const setIds = new Set();
  plan.sets.forEach((set, index) => {
    const path = `$.sets[${index}]`;
    if (!set || typeof set !== 'object' || Array.isArray(set)) {
      add(errors, path, 'schema.object', 'set must be an object');
      return;
    }
    for (const key of Object.keys(set)) {
      if (!['id', 'name', 'songIds'].includes(key)) {
        add(errors, `${path}.${key}`, 'schema.unknown_property', 'is not part of the plan schema');
      }
    }
    if (typeof set.id !== 'string' || !set.id.trim()) {
      add(errors, `${path}.id`, 'schema.string', 'must be a non-empty string');
    } else if (setIds.has(set.id)) {
      add(errors, `${path}.id`, 'set.id_duplicate', 'must be unique');
    } else {
      setIds.add(set.id);
    }
    if (typeof set.name !== 'string' || !set.name.trim()) {
      add(errors, `${path}.name`, 'schema.string', 'must be a non-empty string');
    }
    if (!Array.isArray(set.songIds) || set.songIds.length === 0) {
      add(errors, `${path}.songIds`, 'set.songs_empty', 'must list at least one song');
      return;
    }
    const seen = new Set();
    set.songIds.forEach((songId, songIndex) => {
      const songPath = `${path}.songIds[${songIndex}]`;
      if (!songIds.has(songId)) {
        add(errors, songPath, 'set.song_missing', 'must reference a song in the library');
      } else if (seen.has(songId)) {
        add(errors, songPath, 'set.song_duplicate', 'must appear once in a set');
      }
      seen.add(songId);
    });
  });
  if (!setIds.has(plan.activeSetId)) {
    add(errors, '$.activeSetId', 'sets.active_missing', 'must reference an existing set');
  }
  return errors;
}

/**
 * Validate a normalized schema-version-1 Show, a fixed-pool schema-version-2
 * Show, or a schema-version-3 song library with sets (F12f). Version 1
 * remains readable solely for explicit migration and compatibility. In
 * version 3 `songs` is the library (fixed-pool song rules), `sets` are
 * ordered collections of library songs, and `activeSetId` names the one
 * that resolves to the version-2 shape everything downstream consumes.
 * @returns {{ok:boolean, errors:Array<{path:string, code:string, message:string}>}}
 */
export function validatePlan(plan, { editorContext = false } = {}) {
  const errors = [];
  if (!isObject(plan)) {
    add(errors, '$', 'schema.object', 'plan must be an object');
    return { ok: false, errors };
  }
  const schemaVersion = plan.schemaVersion;
  const library = schemaVersion === 3;
  const songSchemaVersion = library ? 2 : schemaVersion;
  rejectUnknownKeys(
    errors,
    plan,
    '$',
    new Set([
      'schemaVersion', 'warningBars', 'songs',
      ...(library ? ['rig', 'sets', 'activeSetId'] : ['name']),
      ...(schemaVersion === 2 ? ['rig'] : []),
    ]),
  );
  if (![1, 2, 3].includes(schemaVersion)) {
    add(errors, '$.schemaVersion', 'schema.version', 'must equal 1, 2, or 3');
  }
  if (!library) requireString(errors, plan.name, '$.name');
  if (!isIntegerAtLeast(plan.warningBars, 0)) {
    add(errors, '$.warningBars', 'show.warning_bars', 'must be an integer at least 0');
  }
  const rig = songSchemaVersion === 2 ? validateRig(plan.rig, errors) : {
    loopLanes: new Map(),
    assetLanes: new Map(),
    sourceBank: new Map(),
  };
  if (!Array.isArray(plan.songs)) {
    add(errors, '$.songs', 'schema.array', 'must be an array');
  } else {
    const songIds = new Set();
    plan.songs.forEach((song, songIndex) => {
      if (songIds.has(song?.id)) {
        add(errors, `$.songs[${songIndex}].id`, 'song.id_duplicate', 'must be unique');
      }
      if (isNonEmptyString(song?.id)) songIds.add(song.id);
      validateSong(song, songIndex, errors, songSchemaVersion, rig, editorContext);
    });
  }
  if (library) errors.push(...validateSetLibrary(plan));
  return { ok: errors.length === 0, errors };
}

export function barLengthBeats(timeSig) {
  return timeSig.num * 4 / timeSig.den;
}
