import { resolvePreparedAssetBindings } from '../assets/catalogue.js';
import { scaleIntervals } from '../model/key.js';
import { variantKey, variantName } from '../model/transpose.js';

const MAX_PLAYABLE_VOICES = 12;

function keyFor(source, loop) {
  return `${source}\u0000${loop}`;
}

function splitKey(key) {
  return key.split('\u0000');
}

function overlaps(left, right) {
  return left.start < right.end && right.start < left.end;
}

function mergeIntervals(intervals) {
  const sorted = intervals.toSorted((left, right) => left.start - right.start || left.end - right.end);
  const merged = [];
  for (const interval of sorted) {
    const previous = merged.at(-1);
    if (previous && interval.start <= previous.end) previous.end = Math.max(previous.end, interval.end);
    else merged.push({ ...interval });
  }
  return merged;
}

function buildPlaybackIntervals(actions, songEndExclusive, { monophonic = false } = {}) {
  const intervals = new Map();
  const open = new Map();
  const effects = [];
  // S3b: a take sounds only where a PLAY block is placed; the compiled
  // record-then-play handoff has its explicit PLAY event, so nothing here
  // implies one.
  actions.forEach((action, index) => {
    if (['recordLoop', 'playLoop', 'overdubLoop', 'stopLoop'].includes(action.kind)) {
      // Series OD: an OVERDUB sounds its loop like a PLAY.
      effects.push({ at: action.songBar, phase: 1, index, kind: action.kind === 'overdubLoop' ? 'playLoop' : action.kind, action });
    }
  });
  effects.sort((left, right) => (
    left.at - right.at || left.phase - right.phase || left.index - right.index
  ));

  const close = (source, loop, at) => {
    const key = keyFor(source, loop);
    const start = open.get(key);
    if (start === undefined) return;
    if (start < at) {
      const current = intervals.get(key) ?? [];
      current.push({ start, end: at });
      intervals.set(key, current);
    }
    open.delete(key);
  };

  const closeSource = (source, at, exceptLoop) => {
    for (const key of [...open.keys()]) {
      const [openSource, loop] = splitKey(key);
      if (openSource === source && loop !== exceptLoop) close(openSource, loop, at);
    }
  };

  for (const effect of effects) {
    const { action } = effect;
    if (effect.kind === 'playLoop') {
      if (monophonic) closeSource(action.source, effect.at, action.loop);
      const key = keyFor(action.source, action.loop);
      if (!open.has(key)) open.set(key, effect.at);
    } else if (effect.kind === 'recordLoop') {
      if (monophonic) closeSource(action.source, effect.at);
    } else if (effect.kind === 'stopLoop') {
      close(action.source, action.loop, effect.at);
    }
  }
  for (const key of [...open.keys()]) {
    const [source, loop] = splitKey(key);
    close(source, loop, songEndExclusive);
  }
  return intervals;
}

export function buildLoopIntervals(actions, songEndExclusive, options) {
  const intervals = buildPlaybackIntervals(actions, songEndExclusive, options);
  for (const action of actions) {
    if (action.kind !== 'recordLoop') continue;
    const key = keyFor(action.source, action.loop);
    const current = intervals.get(key) ?? [];
    current.push({ start: action.songBar, end: action.songBar + action.durationBars });
    intervals.set(key, current);
  }
  return new Map([...intervals].map(([key, value]) => [key, mergeIntervals(value)]));
}

function conflictGraph(loopNames, intervalsByLoop) {
  const graph = new Map(loopNames.map((loop) => [loop, new Set()]));
  for (let leftIndex = 0; leftIndex < loopNames.length; leftIndex += 1) {
    for (let rightIndex = leftIndex + 1; rightIndex < loopNames.length; rightIndex += 1) {
      const left = loopNames[leftIndex];
      const right = loopNames[rightIndex];
      if (intervalsByLoop.get(left).some((a) => intervalsByLoop.get(right).some((b) => overlaps(a, b)))) {
        graph.get(left).add(right);
        graph.get(right).add(left);
      }
    }
  }
  return graph;
}

function colorWithLimit(graph, limit) {
  const colors = new Map();
  const names = [...graph.keys()].sort();

  function chooseNext() {
    return names
      .filter((name) => !colors.has(name))
      .map((name) => ({
        name,
        saturation: new Set([...graph.get(name)].flatMap((neighbor) => (
          colors.has(neighbor) ? [colors.get(neighbor)] : []
        ))).size,
        degree: graph.get(name).size,
      }))
      .sort((left, right) => (
        right.saturation - left.saturation
        || right.degree - left.degree
        || left.name.localeCompare(right.name)
      ))[0]?.name;
  }

  function visit() {
    if (colors.size === names.length) return true;
    const name = chooseNext();
    const unavailable = new Set([...graph.get(name)].flatMap((neighbor) => (
      colors.has(neighbor) ? [colors.get(neighbor)] : []
    )));
    const highestUsed = Math.max(0, ...colors.values());
    for (let color = 1; color <= Math.min(limit, highestUsed + 1); color += 1) {
      if (unavailable.has(color)) continue;
      colors.set(name, color);
      if (visit()) return true;
      colors.delete(name);
    }
    return false;
  }

  return visit() ? colors : null;
}

function minimumColoring(graph, maximum = MAX_PLAYABLE_VOICES) {
  if (graph.size === 0) return new Map();
  for (let limit = 1; limit <= Math.min(maximum, graph.size); limit += 1) {
    const coloring = colorWithLimit(graph, limit);
    if (coloring) return coloring;
  }
  return null;
}

function recordingConflicts(actions, { global = false } = {}) {
  const errors = [];
  const recordings = actions.filter((action) => action.kind === 'recordLoop');
  // Series OD: an OVERDUB may not overlap a REC on any Source — the window
  // arms only overdubbing lanes — but OVERDUBs of different loops may overlap.
  // Review C2 (2026-10-01): the engine arms a REC's lane up to a bar before
  // its target and disarms the standing lanes at the window's open, so a REC
  // needs a clear bar either side of the window, as the same-loop rule has.
  // Rule 1 lifted (2026-10-01, harness/live/overdub-join-probe.mjs): a REC
  // of the SAME loop ending on the window's first bar is the join — its
  // lane is the window's lane, the take closes on its bar and the dub
  // writes into it from that bar. Only that case is exempt; a REC of the
  // same loop after the window still keeps its clear bar.
  const isJoin = (overdub, recording) => recording.source === overdub.source
    && recording.loop === overdub.loop
    && recording.songBar + recording.durationBars === overdub.songBar;
  if (global) {
    for (const overdub of actions.filter((action) => action.kind === 'overdubLoop')) {
      for (const recording of recordings) {
        if (isJoin(overdub, recording)) continue;
        if (!overlaps(
          { start: overdub.songBar - 1, end: overdub.songBar + overdub.durationBars + 1 },
          { start: recording.songBar, end: recording.songBar + recording.durationBars },
        )) continue;
        errors.push({
          path: overdub.path,
          code: 'record.conflict',
          message: `leave a bar between the OVERDUB and the REC of ${recording.loop} at bar ${recording.songBar}`,
          details: {
            actionId: overdub.actionId,
            conflictingActionId: recording.actionId,
            actionIds: [recording.actionId, overdub.actionId],
          },
        });
      }
    }
  }
  for (let leftIndex = 0; leftIndex < recordings.length; leftIndex += 1) {
    for (let rightIndex = leftIndex + 1; rightIndex < recordings.length; rightIndex += 1) {
      const left = recordings[leftIndex];
      const right = recordings[rightIndex];
      if (
        (global || left.source === right.source)
        && overlaps(
          { start: left.songBar, end: left.songBar + left.durationBars },
          { start: right.songBar, end: right.songBar + right.durationBars },
        )
      ) {
        errors.push({
          path: right.path,
          code: 'record.conflict',
          message: global
            ? `overlaps recording ${left.actionId}; V1 permits only one active capture`
            : `overlaps recording ${left.actionId} for Source ${left.source}`,
          details: {
            actionId: right.actionId,
            conflictingActionId: left.actionId,
            actionIds: [left.actionId, right.actionId],
          },
        });
      }
    }
  }
  return errors;
}

function explicitSourceIntervals(actions) {
  return actions.flatMap((action) => {
    if (action.kind === 'recordLoop') {
      return [{ action, start: action.songBar, end: action.songBar + action.durationBars }];
    }
    if ((action.kind === 'playLoop' || action.kind === 'overdubLoop') && Number.isInteger(action.durationBars)) {
      return [{ action, start: action.songBar, end: action.songBar + action.durationBars }];
    }
    return [];
  });
}

export function validateSourceIntervals(actions) {
  const errors = [];
  const intervals = explicitSourceIntervals(actions);
  for (let leftIndex = 0; leftIndex < intervals.length; leftIndex += 1) {
    for (let rightIndex = leftIndex + 1; rightIndex < intervals.length; rightIndex += 1) {
      const left = intervals[leftIndex];
      const right = intervals[rightIndex];
      if (left.action.source !== right.action.source || !overlaps(left, right)) continue;
      if (left.action.kind === 'recordLoop' && right.action.kind === 'recordLoop') continue;
      errors.push({
        path: right.action.path,
        code: 'source.interval_overlap',
        message: `${right.action.actionId} overlaps ${left.action.actionId} for Source ${left.action.source}`,
        details: {
          actionId: right.action.actionId,
          conflictingActionId: left.action.actionId,
          source: left.action.source,
          actionIds: [left.action.actionId, right.action.actionId],
        },
      });
    }
  }
  return errors;
}

export function deriveLoopLengths(actions) {
  const grouped = new Map();
  for (const action of actions) {
    if (action.kind !== 'recordLoop') continue;
    const key = keyFor(action.source, action.loop);
    if (!grouped.has(key)) grouped.set(key, []);
    grouped.get(key).push(action);
  }
  const lengths = {};
  const errors = [];
  for (const recordings of grouped.values()) {
    const distinct = [...new Set(recordings.map(({ durationBars }) => durationBars))].sort((a, b) => a - b);
    const [{ source, loop }] = recordings;
    if (distinct.length > 1) {
      for (const recording of recordings) {
        errors.push({
          path: recording.path,
          code: 'loop.length_conflict',
          message: `${source}/${loop} has inconsistent capture lengths ${distinct.join(', ')}`,
          details: {
            actionId: recording.actionId,
            source,
            loop,
            actionIds: recordings.map(({ actionId }) => actionId),
            lengths: distinct,
          },
        });
      }
      continue;
    }
    lengths[source] ??= {};
    lengths[source][loop] = distinct[0];
  }
  return { lengths, errors };
}

export function allocateVoices(song, actions, songEndExclusive) {
  const errors = recordingConflicts(actions);
  const allIntervals = buildLoopIntervals(actions, songEndExclusive);
  const voiceMap = {};
  const scratchBySource = {};

  for (const source of song.sources) {
    const sourceIntervals = new Map();
    for (const loop of source.loops) {
      const intervals = allIntervals.get(keyFor(source.alias, loop));
      if (intervals?.length) sourceIntervals.set(loop, intervals);
    }
    const graph = conflictGraph([...sourceIntervals.keys()], sourceIntervals);
    const coloring = minimumColoring(graph);
    voiceMap[source.alias] = {};
    if (!coloring && graph.size > 0) {
      errors.push({
        path: `song.sources.${source.alias}`,
        code: 'voice.exhausted',
        message: `Source ${source.alias} requires more than ${MAX_PLAYABLE_VOICES} playable voices`,
      });
    } else {
      source.loops.forEach((loop, loopIndex) => {
        if (!coloring?.has(loop)) return;
        voiceMap[source.alias][loop] = { voice: coloring.get(loop), slot: loopIndex + 1 };
      });
    }
    const recordCounts = new Map();
    actions.filter((action) => action.kind === 'recordLoop' && action.source === source.alias)
      .forEach((action) => recordCounts.set(action.loop, (recordCounts.get(action.loop) ?? 0) + 1));
    const needsScratch = source.rerecord === true
      || [...recordCounts.values()].some((count) => count > 1);
    const voiceCount = Math.max(0, ...Object.values(voiceMap[source.alias]).map(({ voice }) => voice));
    scratchBySource[source.alias] = needsScratch ? { voice: voiceCount + 1 } : null;
  }
  return { voiceMap, scratchBySource, intervals: allIntervals, errors };
}

function nextLocalSlot(counters, laneId) {
  const slot = counters.get(laneId) ?? 0;
  counters.set(laneId, slot + 1);
  return slot;
}

function compatibleLoopPool(song, rig) {
  if (Array.isArray(rig?.loopLanes)) {
    return rig.loopLanes.map(({ id, type }) => ({ id, type }));
  }
  const inferred = new Map();
  for (const source of song.sources) {
    for (const id of source.laneIds ?? []) {
      if (!inferred.has(id)) inferred.set(id, { id, type: source.type });
    }
  }
  return [...inferred.values()];
}

function allocateSourceLanes(song, rig, errors) {
  const pool = compatibleLoopPool(song, rig);
  const byId = new Map(pool.map((lane) => [lane.id, lane]));
  const used = new Set();
  const assigned = new Map();
  const pinned = song.sources.filter((source) => (source.laneIds?.length ?? 0) > 0);
  const automatic = song.sources.filter((source) => (source.laneIds?.length ?? 0) === 0);
  for (const source of [...pinned, ...automatic]) {
    const compatible = pool.filter(({ type, id }) => type === source.type && !used.has(id));
    const candidates = source.laneIds?.length
      ? source.laneIds.map((id) => byId.get(id)).filter((lane) => (
        lane?.type === source.type && !used.has(lane.id)
      ))
      : pool.filter(({ type, id }) => type === source.type && !used.has(id));
    const lane = candidates[0];
    if (!lane) {
      errors.push({
        path: `song.sources.${source.alias}.laneIds`,
        code: 'lane.exhausted',
        message: `Source ${source.alias} requires 1 compatible ${source.type} lane; ${compatible.length} available`,
        details: {
          source: source.alias,
          type: source.type,
          required: 1,
          available: compatible.length,
        },
      });
      continue;
    }
    used.add(lane.id);
    assigned.set(source.alias, lane.id);
  }
  return assigned;
}

// Series TV (maintainer, 2026-09-19): the key in force at a PLAY is its Part's key,
// else the Song's — the same rule compile.js writes at Part boundaries.
function effectiveKeyOf(song, partId) {
  const key = song.parts.find(({ id }) => id === partId)?.key ?? song.key ?? null;
  return key ? { root: key.root, scale: key.scale } : null;
}

// Series TV, decision 5: one variant per distinct (unit, amount, effective
// key) per loop, in first-use order across the expanded Song. Each PLAY is
// stamped with its variant's key (null when untransposed) so the engine can
// launch the variant's slot. A MIDI Source only: the schema refuses the rest.
// A scale name with no pattern (core/model/key.js) cannot be built and is
// refused here, on the PLAY that asked for it.
function collectVariants(song, source, actions, errors) {
  const byLoop = Object.fromEntries(source.loops.map((loop) => [loop, new Map()]));
  for (const action of actions) {
    if (action.kind !== 'playLoop' || action.source !== source.alias) continue;
    if (!action.transpose || source.type !== 'midi') {
      action.variantKey = null;
      continue;
    }
    const key = effectiveKeyOf(song, action.partId);
    const degrees = action.transpose.unit === 'degrees';
    if (degrees && key && !scaleIntervals(key.scale)) {
      errors.push({
        path: action.path,
        code: 'transpose.scale',
        message: `${action.actionId} transposes in degrees of ${key.scale}, a scale with no pattern`,
        details: { actionId: action.actionId, source: source.alias, loop: action.loop, scale: key.scale },
      });
      action.variantKey = null;
      continue;
    }
    const id = action.variantKey ?? variantKey(action.transpose, key);
    action.variantKey = id;
    const variants = byLoop[action.loop];
    if (!variants || variants.has(id)) continue;
    variants.set(id, {
      transpose: { unit: action.transpose.unit, amount: action.transpose.amount },
      key: degrees ? key : null,
      name: variantName(action.loop, action.transpose),
    });
  }
  return byLoop;
}

/** Allocate one fixed-pool lane and local Session slots per schema-v2 Source. */
export function allocateLanes(song, actions, songEndExclusive, { rig } = {}) {
  const errors = recordingConflicts(actions, { global: true });
  const allIntervals = buildLoopIntervals(actions, songEndExclusive, { monophonic: true });
  const laneMap = {};
  const variantMap = {};
  const voiceMap = {};
  const slotCounters = new Map();
  const captureSlots = [];
  const variantSlots = [];
  const rerecordSlots = [];
  const sourceBindings = {};
  const scratchBySource = {};
  const assignedLanes = allocateSourceLanes(song, rig, errors);

  for (const source of song.sources) {
    const laneId = assignedLanes.get(source.alias);
    sourceBindings[source.alias] = {
      sourceBankId: source.sourceBankId,
      laneIds: laneId ? [laneId] : [],
    };
    laneMap[source.alias] = {};
    variantMap[source.alias] = {};
    voiceMap[source.alias] = {};
    scratchBySource[source.alias] = null;
    const variants = collectVariants(song, source, actions, errors);
    if (!laneId) continue;
    if (!slotCounters.has(laneId)) slotCounters.set(laneId, 0);
    for (const loop of source.loops) {
      const slot = nextLocalSlot(slotCounters, laneId);
      const assignment = { laneId, slot };
      laneMap[source.alias][loop] = assignment;
      voiceMap[source.alias][loop] = { voice: 1, slot };
      captureSlots.push({ source: source.alias, loop, ...assignment });
      // Series TV: the loop's variants sit right after its take, before the
      // next loop and the Source's scratch slot.
      variantMap[source.alias][loop] = {};
      for (const [id, variant] of variants[loop]) {
        const variantSlot = nextLocalSlot(slotCounters, laneId);
        variantMap[source.alias][loop][id] = { laneId, slot: variantSlot, ...variant };
        variantSlots.push({
          source: source.alias, loop, variantKey: id, laneId, slot: variantSlot, name: variant.name,
        });
      }
    }
    const scratch = {
      source: source.alias,
      laneId,
      slot: nextLocalSlot(slotCounters, laneId),
    };
    rerecordSlots.push(scratch);
    scratchBySource[source.alias] = { laneId: scratch.laneId, slot: scratch.slot };
  }

  const assetBindings = resolvePreparedAssetBindings(song.assets, { rig });
  const stopSlots = Object.fromEntries(
    [...slotCounters.entries()]
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([laneId, slot]) => [laneId, slot]),
  );
  const height = Math.max(0, ...Object.values(stopSlots)) + (slotCounters.size ? 1 : 0);
  return {
    laneMap,
    variantMap,
    sourceBindings,
    voiceMap,
    scratchBySource,
    slotBank: {
      captureSlots,
      variantSlots,
      rerecordSlots,
      assetSlots: [],
      stopSlots,
      height,
    },
    assetBindings,
    intervals: allIntervals,
    errors,
  };
}

export function intervalsOverlap(left, right) {
  return overlaps(left, right);
}

export const MAX_VOICES_PER_SOURCE = MAX_PLAYABLE_VOICES;
