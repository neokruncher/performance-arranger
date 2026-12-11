import { copyState, createInitialState, deriveExitState } from './state.js';
import { resolvePreparedAssetBindings } from '../assets/catalogue.js';
import {
  allocateLanes,
  allocateVoices,
  deriveLoopLengths,
  validateSourceIntervals,
} from './voices.js';
import { compileWarnings } from './warnings.js';
import { keyLabel } from '../model/key.js';
import { finiteMonitorIssues } from '../model/song-geometry.js';
import { variantKey } from '../model/transpose.js';

function actionEvent(action, partId, occurrence, startBar, path, effectiveKey = null) {
  const { id: actionId, type: kind, ...fields } = action;
  return {
    actionId,
    kind,
    partId,
    occurrence,
    songBar: startBar + action.bar - 1,
    ...fields,
    // Series TV: a PLAY names the variant it launches — (unit, amount, key in
    // force) — or null for the take itself. The join rule and the lane
    // allocator both read it.
    ...(kind === 'playLoop' ? { variantKey: action.transpose ? variantKey(action.transpose, effectiveKey) : null } : {}),
    path,
  };
}

function expandParts(song, { captureOnce = false } = {}) {
  const partsById = new Map(song.parts.map((part, index) => [part.id, { part, index }]));
  const parts = [];
  const occurrences = new Map();
  let startBar = 1;
  for (const entry of song.arrangement) {
    const found = partsById.get(entry.partId);
    if (!found) continue;
    for (let repeat = 0; repeat < entry.repeats; repeat += 1) {
      const occurrence = (occurrences.get(found.part.id) ?? 0) + 1;
      occurrences.set(found.part.id, occurrence);
      // A REC records once. S3R walk (maintainer, 2026-09-11): in a later
      // occurrence of its Part, the bars it recorded play the take for the
      // REC's length, as a looper carries on; the join rule makes it one run
      // with the PLAYs either side.
      const effectiveKey = found.part.key ?? song.key ?? null;
      const events = found.part.actions.map((action, actionIndex) => {
        const path = `song.parts[${found.index}].actions[${actionIndex}]`;
        // Series OD: an OVERDUB runs once too; later the loop plays for its bars.
        if (captureOnce && (action.type === 'recordLoop' || action.type === 'overdubLoop') && occurrence > 1) {
          const { source, loop, bar, durationBars, quantization, warningBars } = action;
          return {
            ...actionEvent({
              id: `${action.id}:replay`, type: 'playLoop', source, loop, bar, durationBars,
              ...(quantization ? { quantization } : {}),
              ...(warningBars === undefined ? {} : { warningBars }),
            }, found.part.id, occurrence, startBar, path),
            replayOf: action.id,
          };
        }
        return actionEvent(action, found.part.id, occurrence, startBar, path, effectiveKey);
      });
      parts.push({
        id: found.part.id,
        occurrence,
        bars: found.part.bars,
        startBar,
        events,
      });
      startBar += found.part.bars;
    }
  }
  markJoins(parts.flatMap((part) => part.events));
  return { parts, totalBars: startBar - 1 };
}

// S3b: the join rule. Two blocks of the same thing touch when the second's
// first bar is the bar after the first's last, in the expanded Song — across
// a Part boundary and across a Part's own repeat alike.
// Series TV: a transposed PLAY is another clip on the lane, so PLAYs join
// only when they play the same variant, and a REC hands off only to its own
// untransposed take.
const sameVariant = (left, right) => (left.variantKey ?? null) === (right.variantKey ?? null);
// Series OD: an OVERDUB is a sounding block of its untransposed loop, so it
// joins a touching PLAY or OVERDUB of that loop either side. A REC joins a
// touching PLAY or OVERDUB of its loop through Live's record-then-play
// handoff (`onFinish: 'play'`, no finite stop, no relaunch) — the OVERDUB
// case since 2026-10-01 (overdub-join-probe: the take closes on its bar and
// the dub writes into it from that bar; the engine-probe's `--joined` boot
// showed what a finite stop does instead — disarm cuts the take short).
const JOIN_KINDS = Object.freeze({
  playLoop: (left, right) => (right.kind === 'playLoop' || right.kind === 'overdubLoop')
    && left.source === right.source && left.loop === right.loop && sameVariant(left, right),
  overdubLoop: (left, right) => (right.kind === 'playLoop' || right.kind === 'overdubLoop')
    && left.source === right.source && left.loop === right.loop && !right.variantKey,
  recordLoop: (left, right) => (right.kind === 'playLoop' || right.kind === 'overdubLoop')
    && left.source === right.source && left.loop === right.loop && !right.variantKey,
  monitorOn: (left, right) => right.kind === 'monitorOn' && left.source === right.source,
  launchClip: (left, right) => right.kind === 'launchClip' && left.asset === right.asset,
});

export function joinedSuccessor(events, event) {
  const matches = JOIN_KINDS[event.kind];
  if (!matches || !Number.isInteger(event.durationBars)) return undefined;
  const nextBar = event.songBar + event.durationBars;
  return events.find((candidate) => candidate !== event
    && candidate.songBar === nextBar
    && matches(event, candidate));
}

// A REC whose take is followed by a touching PLAY of its own loop uses Live's
// record-then-play handoff (the scheduler reads `onFinish`); anything else is
// stored. A block joined to its predecessor is marked, so a launch that would
// restart what is already sounding does not.
function markJoins(events) {
  for (const event of events) {
    const successor = joinedSuccessor(events, event);
    if (event.kind === 'recordLoop') event.onFinish = successor ? 'play' : 'store';
    else if (successor) successor.joined = true;
  }
}

// S2d: a key per Song, overridable per Part. The Song's key rides the Song
// transition (compiled.song.key; core/show/transition.js prepareKey). A Part
// whose effective key (its own, else the Song's) differs from what the Set
// holds at its boundary gets a scheduled `setKey` write there, first in its
// events so it lands before the Part's first action; a Part after an override
// returns to the Song's key the same way. A Part or Song with no key leaves
// the Set alone, so with no Song key there is nothing to return to.
function addPartKeyWrites(parts, song) {
  const definitions = new Map(song.parts.map((part) => [part.id, part]));
  let held = song.key ?? null;
  for (const part of parts) {
    const effective = definitions.get(part.id)?.key ?? song.key ?? null;
    if (!effective || keyLabel(effective) === keyLabel(held)) continue;
    part.events.unshift({
      actionId: `${part.id}:key`,
      kind: 'setKey',
      partId: part.id,
      occurrence: part.occurrence,
      songBar: part.startBar,
      bar: 1,
      key: { root: effective.root, scale: effective.scale },
      warningBars: 0,
      synthetic: 'partKey',
    });
    held = effective;
  }
}

// S3b: a block's end is its stop, unless the block is joined to the next.
// KR walk (maintainer at the rig, 2026-09-15): a stored take too. Live plays a
// finished fixed-length recording on, so a REC with no touching PLAY sounded
// until the next block's stop. Fixed-pool Songs only: the schema-1 voice
// model's re-record rotation relies on a take playing on.
function addFinitePlaybackStops(parts, totalBars, { storedTakes = false } = {}) {
  const events = parts.flatMap((part) => part.events);
  const finite = events.filter((event) => (
    (['playLoop', 'overdubLoop', 'launchClip'].includes(event.kind)
      || (storedTakes && event.kind === 'recordLoop' && event.onFinish === 'store'))
    && Number.isInteger(event.durationBars)
  ));
  for (const event of finite) {
    if (event.kind !== 'recordLoop' && joinedSuccessor(events, event)) continue;
    const stopBar = event.songBar + event.durationBars;
    if (stopBar > totalBars + 1) continue;
    const target = parts.find((part) => (
      stopBar >= part.startBar && stopBar < part.startBar + part.bars
    )) ?? (stopBar === totalBars + 1 ? parts.at(-1) : undefined);
    if (!target) continue;
    target.events.push({
      actionId: `${event.actionId}:finite-stop`,
      kind: event.kind === 'launchClip' ? 'stopAsset' : 'stopLoop',
      partId: target.id,
      occurrence: target.occurrence,
      songBar: stopBar,
      bar: stopBar - target.startBar + 1,
      ...(event.kind === 'launchClip'
        ? { asset: event.asset }
        : { source: event.source, loop: event.loop }),
      quantization: event.quantization,
      warningBars: 0,
      synthetic: {
        playLoop: 'finitePlaybackStop', overdubLoop: 'overdubStop', recordLoop: 'storedTakeStop', launchClip: 'finiteAssetStop',
      }[event.kind],
      path: event.path,
    });
  }
  for (const part of parts) {
    part.events.sort((left, right) => (
      left.songBar - right.songBar
      || Number(Boolean(right.synthetic)) - Number(Boolean(left.synthetic))
    ));
  }
}

function addFiniteMonitorStops(parts, totalBars) {
  const events = parts.flatMap((part) => part.events);
  const finite = events.filter((event) => (
    event.kind === 'monitorOn' && Number.isInteger(event.durationBars)
  ));
  for (const event of finite) {
    if (joinedSuccessor(events, event)) continue;
    const stopBar = event.songBar + event.durationBars;
    if (stopBar > totalBars + 1) continue;
    const target = parts.find((part) => (
      stopBar >= part.startBar && stopBar < part.startBar + part.bars
    )) ?? (stopBar === totalBars + 1 ? parts.at(-1) : undefined);
    if (!target) continue;
    target.events.push({
      actionId: `${event.actionId}:finite-monitor-off`,
      kind: 'monitorOff',
      partId: target.id,
      occurrence: target.occurrence,
      songBar: stopBar,
      bar: stopBar - target.startBar + 1,
      source: event.source,
      quantization: event.quantization,
      warningBars: 0,
      synthetic: 'finiteMonitorOff',
      path: event.path,
    });
  }
  for (const part of parts) {
    part.events.sort((left, right) => (
      left.songBar - right.songBar
      || Number(Boolean(right.synthetic)) - Number(Boolean(left.synthetic))
    ));
  }
}

function validateAssetIntervals(actions, bindings) {
  const errors = [];
  const byLane = new Map();
  actions.forEach((action, index) => {
    if (!['launchClip', 'stopAsset'].includes(action.kind)) return;
    const binding = bindings[action.asset];
    if (!binding) return;
    if (!byLane.has(binding.laneId)) byLane.set(binding.laneId, []);
    byLane.get(binding.laneId).push({ action, binding, index });
  });
  for (const [laneId, events] of byLane) {
    events.sort((left, right) => (
      left.action.songBar - right.action.songBar
      || Number(Boolean(right.action.synthetic)) - Number(Boolean(left.action.synthetic))
      || left.index - right.index
    ));
    let active;
    for (const current of events) {
      const { action } = current;
      if (action.kind === 'stopAsset') {
        active = undefined;
        continue;
      }
      if (
        active
        && (
          action.songBar === active.action.songBar
          || (
            Number.isInteger(active.action.durationBars)
            && action.songBar < active.action.songBar + active.action.durationBars
          )
        )
      ) {
        errors.push({
          path: action.path,
          code: 'asset.interval_overlap',
          message: `${action.actionId} overlaps ${active.action.actionId} on Clip Lane ${laneId}`,
          details: {
            actionId: action.actionId,
            conflictingActionId: active.action.actionId,
            laneId,
            actionIds: [active.action.actionId, action.actionId],
          },
        });
      }
      active = current;
    }
  }
  return errors;
}

function validatePlayOrder(actions) {
  const errors = [];
  const recordCompletions = new Map();
  for (const action of actions) {
    if (action.kind !== 'recordLoop') continue;
    const key = `${action.source}\u0000${action.loop}`;
    const completions = recordCompletions.get(key) ?? [];
    completions.push(action.songBar + action.durationBars);
    recordCompletions.set(key, completions);
  }
  for (const action of actions) {
    if (action.kind !== 'playLoop' && action.kind !== 'overdubLoop') continue;
    const key = `${action.source}\u0000${action.loop}`;
    if (!(recordCompletions.get(key) ?? []).some((completion) => completion <= action.songBar)) {
      errors.push({
        path: action.path,
        code: 'loop.play_before_record',
        message: action.kind === 'overdubLoop'
          ? `${action.loop} is overdubbed before a recording completes`
          : `${action.loop} is played before a recording completes`,
        details: { actionId: action.actionId },
      });
    }
  }
  return errors;
}

// Series OD (maintainer, 2026-09-30): an OVERDUB spans whole cycles of its loop.
// It MAY start on the bar a REC of that loop ends: the design's caution
// (`overdub.after_record`) was measured away on 2026-10-01 by
// harness/live/overdub-join-probe.mjs — the fixed length belongs to the
// fire, the take closes on its bar and loops, and the notes arriving from
// that bar on are written into it, with the switch thrown before the take
// or 20 ms before its end bar alike.
function validateOverdubs(actions, loopLengths) {
  const errors = [];
  for (const action of actions) {
    if (action.kind !== 'overdubLoop') continue;
    const length = loopLengths[action.source]?.[action.loop];
    if (Number.isInteger(length) && action.durationBars % length !== 0) {
      errors.push({
        path: action.path,
        code: 'overdub.cycles',
        message: `An OVERDUB spans whole cycles of ${action.loop} (${length} bar${length === 1 ? '' : 's'} each)`,
        details: { actionId: action.actionId, source: action.source, loop: action.loop, cycleBars: length, durationBars: action.durationBars },
      });
    }
  }
  return errors;
}

// S3b: two automation blocks on one parameter at one bar cannot both win.
function validateAutomationCollisions(actions) {
  const errors = [];
  const seen = new Map();
  for (const action of actions) {
    if (!['setParam', 'rampParam'].includes(action.kind)) continue;
    const key = `${action.target}\u0000${action.songBar}`;
    const first = seen.get(key);
    if (!first) {
      seen.set(key, action);
      continue;
    }
    errors.push({
      path: action.path,
      code: 'automation.collision',
      message: `${action.actionId} and ${first.actionId} both set ${action.target} at bar ${action.songBar}`,
      details: {
        actionId: action.actionId,
        conflictingActionId: first.actionId,
        actionIds: [first.actionId, action.actionId],
        target: action.target,
        songBar: action.songBar,
      },
    });
  }
  return errors;
}

function validateRamps(actions) {
  const errors = [];
  const ramps = actions.filter((action) => action.kind === 'rampParam');
  for (let leftIndex = 0; leftIndex < ramps.length; leftIndex += 1) {
    for (let rightIndex = leftIndex + 1; rightIndex < ramps.length; rightIndex += 1) {
      const left = ramps[leftIndex];
      const right = ramps[rightIndex];
      if (
        left.target === right.target
        && left.songBar < right.songBar + right.durationBars
        && right.songBar < left.songBar + left.durationBars
      ) {
        errors.push({
          path: right.path,
          code: 'ramp.overlap',
          message: `overlaps ramp ${left.actionId} for ${left.target}`,
          details: {
            actionId: right.actionId,
            conflictingActionId: left.actionId,
            target: left.target,
          },
        });
      }
    }
  }
  return errors;
}

function attachAssignment(event, allocation) {
  let assignment;
  if (event.loop) {
    const voice = allocation.voiceMap[event.source]?.[event.loop];
    const lane = allocation.laneMap?.[event.source]?.[event.loop];
    assignment = { ...voice, ...lane };
  } else if (['launchClip', 'stopAsset', 'triggerOneShot'].includes(event.kind)) {
    assignment = allocation.assetBindings?.[event.asset]
      ?? allocation.slotBank?.assetSlots?.find(({ asset }) => asset === event.asset);
  } else if (event.source) {
    assignment = allocation.sourceBindings?.[event.source];
  }
  if (assignment && ['launchClip', 'stopAsset', 'triggerOneShot'].includes(event.kind)) {
    assignment = {
      preparedId: assignment.preparedId,
      laneId: assignment.laneId,
      slot: assignment.slot,
      label: assignment.label,
      legacy: assignment.legacy,
      ...(assignment.fileIdentity !== undefined
        ? { fileIdentity: assignment.fileIdentity }
        : {}),
    };
  }
  const { path, ...publicEvent } = event;
  return assignment && Object.keys(assignment).length > 0
    ? { ...publicEvent, ...assignment }
    : publicEvent;
}

function isFixedPoolSong(song, schemaVersion) {
  if (schemaVersion !== undefined) return schemaVersion === 2;
  return song.sources.some((source) => Array.isArray(source.laneIds))
    || song.assets.some((asset) => typeof asset.laneId === 'string');
}

export function compileSong(song, { schemaVersion, rig } = {}) {
  const fixedPool = isFixedPoolSong(song, schemaVersion);
  const { parts, totalBars } = expandParts(song, { captureOnce: fixedPool });
  addPartKeyWrites(parts, song);
  addFinitePlaybackStops(parts, totalBars, { storedTakes: fixedPool });
  addFiniteMonitorStops(parts, totalBars);
  const actions = parts.flatMap((part) => part.events);
  const loopLengths = deriveLoopLengths(actions);
  const allocation = fixedPool
    ? allocateLanes(song, actions, totalBars + 1, { rig })
    : allocateVoices(song, actions, totalBars + 1);
  const errors = [
    ...validatePlayOrder(actions),
    ...validateOverdubs(actions, loopLengths.lengths),
    ...finiteMonitorIssues(song),
    ...(fixedPool ? validateSourceIntervals(actions) : []),
    ...(fixedPool ? loopLengths.errors : []),
    ...(fixedPool ? validateAssetIntervals(actions, allocation.assetBindings) : []),
    ...allocation.errors,
    ...validateRamps(actions),
    ...validateAutomationCollisions(actions),
  ].sort((left, right) => left.path.localeCompare(right.path) || left.code.localeCompare(right.code));
  const recordingReservations = fixedPool
    ? actions.filter(({ kind }) => kind === 'recordLoop').map((event) => ({
      actionId: event.actionId,
      source: event.source,
      loop: event.loop,
      songBar: event.songBar,
      durationBars: event.durationBars,
      ...allocation.laneMap[event.source]?.[event.loop],
    }))
    : undefined;

  let state = createInitialState(song);
  const compiledParts = parts.map((part) => {
    const entryState = copyState(state);
    const publicEvents = part.events.map((event) => attachAssignment(event, allocation));
    state = deriveExitState(entryState, publicEvents, { monophonic: fixedPool });
    return {
      id: part.id,
      occurrence: part.occurrence,
      bars: part.bars,
      startBar: part.startBar,
      events: publicEvents,
      entryState,
      exitState: copyState(state),
    };
  });

  return {
    song: {
      id: song.id,
      name: song.name,
      bpm: song.bpm,
      timeSig: { ...song.timeSig },
      captureMetronome: song.captureMetronome,
      sources: song.sources.map((source) => ({
        ...source,
        loops: [...source.loops],
        ...(Array.isArray(source.laneIds) ? { laneIds: [...source.laneIds] } : {}),
      })),
      assets: song.assets.map((asset) => ({ ...asset })),
      transition: { ...song.transition },
      totalBars,
      // S2d: the Song's key rides the transition before the count-in.
      ...(song.key ? { key: { root: song.key.root, scale: song.key.scale } } : {}),
      // S2c: the Song is the unit of sound change. Each MIDI Source's sound
      // is one Rack chain write the transition performs before the count-in
      // (core/show/transition.js, prepareSounds); no Part carries it. A MIDI
      // Source with no sound compiles to `sound: null`, which writes nothing
      // (K7, the maintainer 2026-09-15: "Current selection").
      ...(fixedPool ? {
        sounds: song.sources
          .filter((source) => source.type === 'midi')
          .map((source) => ({
            source: source.alias,
            sound: typeof source.sound === 'string' && source.sound ? source.sound : null,
          })),
        // K4: a Source's variation is one Rack recall the transition performs
        // after the sounds; a Source without one leaves the Rack alone.
        variations: song.sources
          .filter((source) => Number.isInteger(source.variation))
          .map((source) => ({ source: source.alias, variation: source.variation })),
      } : {}),
    },
    voiceMap: allocation.voiceMap,
    scratchBySource: allocation.scratchBySource,
    ...(fixedPool ? {
      loopLengths: loopLengths.lengths,
      laneMap: allocation.laneMap,
      // Series TV: one slot per distinct shift per loop, beside the lane map.
      variantMap: allocation.variantMap,
      sourceBindings: allocation.sourceBindings,
      assetBindings: allocation.assetBindings,
      slotBank: allocation.slotBank,
      recordingReservations,
    } : {}),
    parts: compiledParts,
    warnings: compileWarnings(compiledParts),
    errors,
  };
}
