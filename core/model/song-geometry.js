function actionsOf(part) {
  return Array.isArray(part?.actions) ? part.actions : [];
}

function partsOf(song) {
  return Array.isArray(song?.parts) ? song.parts : [];
}

function arrangementOf(song) {
  return Array.isArray(song?.arrangement) ? song.arrangement : [];
}

/** Resolve the one persisted capture length for a Source/Loop pair. */
export function captureCycleGeometry(song, source, loop) {
  const recordings = partsOf(song).flatMap((part) => actionsOf(part)).filter((action) => (
    action?.type === 'recordLoop' && action.source === source && action.loop === loop
  ));
  if (recordings.length === 0) return { status: 'unavailable', source, loop };
  const lengths = [...new Set(recordings.map(({ durationBars }) => durationBars))]
    .sort((left, right) => left - right);
  if (lengths.length !== 1) {
    return {
      status: 'conflict',
      source,
      loop,
      lengths,
      actionIds: recordings.map(({ id }) => id),
    };
  }
  return { status: 'ok', source, loop, cycleBars: lengths[0] };
}

// Series OD (maintainer, 2026-09-30): an OVERDUB spans whole cycles of its loop.
/** Nearest whole number of cycles, at least one, never past `maximum`. */
export function snapToCycles(requested, cycleBars, maximum) {
  if (!cycleBars) return Math.max(1, Math.min(requested, maximum));
  const cycles = Math.max(1, Math.round(requested / cycleBars));
  const fitting = Math.floor(maximum / cycleBars);
  // No whole cycle fits: stay inside the Part; the compiler refuses by name.
  if (fitting < 1) return Math.max(1, maximum);
  return Math.min(cycles, fitting) * cycleBars;
}

/** Expand only the Part placement geometry; no compiler or Live state is involved. */
export function expandSongGeometry(song) {
  const partsById = new Map(partsOf(song).map((part) => [part?.id, part]));
  const occurrences = [];
  let startBar = 1;
  for (const entry of arrangementOf(song)) {
    const part = partsById.get(entry?.partId);
    if (!part || !Number.isInteger(part.bars) || part.bars < 1) continue;
    const repeats = Number.isInteger(entry.repeats) && entry.repeats > 0 ? entry.repeats : 0;
    for (let repeat = 0; repeat < repeats; repeat += 1) {
      occurrences.push({ partId: part.id, startBar, bars: part.bars });
      startBar += part.bars;
    }
  }
  return { occurrences, totalBars: startBar - 1 };
}

/** Return the whole-Song limits shared by finite actions that may cross Parts. */
export function wholeSongActionGeometry(song, partId, action) {
  const expanded = expandSongGeometry(song);
  const occurrenceStartBars = expanded.occurrences
    .filter((occurrence) => occurrence.partId === partId)
    .map(({ startBar }) => startBar);
  if (occurrenceStartBars.length === 0) {
    return { status: 'unavailable', reason: 'part_not_arranged', partId };
  }
  const latestStartBar = occurrenceStartBars.at(-1) + action.bar - 1;
  return {
    status: 'ok',
    totalBars: expanded.totalBars,
    occurrenceStartBars,
    latestStartBar,
    maxDurationBars: Math.max(0, expanded.totalBars - latestStartBar + 1),
  };
}

/**
 * S3b: the limits for one Play block. Everything is limited to its Part, so a
 * Play fits between its start bar and its Part's end. Any whole number of
 * bars is a length (the spec's 1, 2, 4, 8 and "until Part end" chips), not
 * only whole capture cycles: a block's end is a bar-quantized stop.
 */
export function finitePlayGeometry(song, partId, action) {
  const cycle = captureCycleGeometry(song, action?.source, action?.loop);
  if (cycle.status !== 'ok') return cycle;
  const part = partsOf(song).find((candidate) => candidate?.id === partId);
  if (!part || !Number.isInteger(part.bars) || !Number.isInteger(action?.bar)) {
    return {
      status: 'unavailable', source: action?.source, loop: action?.loop,
      reason: 'part_missing', partId,
    };
  }
  return {
    ...cycle,
    partId,
    partBars: part.bars,
    maxDurationBars: Math.max(0, part.bars - action.bar + 1),
  };
}

/** Resolve the non-persisted authoring default: one capture cycle, or what fits. */
export function defaultPlayDuration(song, partId, action) {
  const geometry = finitePlayGeometry(song, partId, action);
  if (geometry.status === 'ok' && geometry.maxDurationBars >= 1) {
    return { mode: 'finite', durationBars: Math.min(geometry.cycleBars, geometry.maxDurationBars) };
  }
  return { mode: 'unavailable' };
}

/** Persisted Monitor block bounds and conflict invariant after repeat expansion. */
export function finiteMonitorIssues(song, { pathPrefix = 'song' } = {}) {
  const issues = [];
  const parts = partsOf(song);
  const partsById = new Map(parts.map((part, partIndex) => [part?.id, { part, partIndex }]));
  const events = [];
  let songBar = 1;
  const occurrenceByPart = new Map();
  for (const entry of arrangementOf(song)) {
    const found = partsById.get(entry?.partId);
    if (!found || !Number.isInteger(found.part?.bars) || found.part.bars < 1) continue;
    const repeats = Number.isInteger(entry?.repeats) && entry.repeats > 0 ? entry.repeats : 0;
    for (let repeat = 0; repeat < repeats; repeat += 1) {
      const occurrence = (occurrenceByPart.get(found.part.id) ?? 0) + 1;
      occurrenceByPart.set(found.part.id, occurrence);
      actionsOf(found.part).forEach((action, actionIndex) => {
        if (action?.type !== 'monitorOn') return;
        if (!Number.isInteger(action.bar) || action.bar < 1) return;
        events.push({
          action,
          occurrence,
          songBar: songBar + action.bar - 1,
          path: `${pathPrefix}.parts[${found.partIndex}].actions[${actionIndex}]`,
        });
      });
      songBar += found.part.bars;
    }
  }
  const totalBars = songBar - 1;
  events.forEach((interval, intervalIndex) => {
    const { action } = interval;
    if (action.type !== 'monitorOn' || !Number.isInteger(action.durationBars)
      || action.durationBars < 1) return;
    const endBar = interval.songBar + action.durationBars;
    if (endBar > totalBars + 1) {
      issues.push({
        path: `${interval.path}.durationBars`,
        code: 'monitor.interval_out_of_bounds',
        message: `${action.id} monitoring extends beyond the Song`,
        details: {
          actionId: action.id,
          occurrence: interval.occurrence,
          startBar: interval.songBar,
          endBar,
          totalBars,
        },
      });
      return;
    }
    events.forEach((candidate, candidateIndex) => {
      if (candidateIndex === intervalIndex || candidate.action.source !== action.source) return;
      if (candidate.songBar < interval.songBar || candidate.songBar >= endBar) return;
      issues.push({
        path: candidate.path,
        code: 'monitor.interval_conflict',
        message: `${candidate.action.id} occurs inside finite monitor interval ${action.id}`,
        details: {
          source: action.source,
          intervalActionId: action.id,
          intervalOccurrence: interval.occurrence,
          intervalStartBar: interval.songBar,
          intervalEndBar: endBar,
          conflictingActionId: candidate.action.id,
          conflictingOccurrence: candidate.occurrence,
          conflictingBar: candidate.songBar,
        },
      });
    });
  });
  return issues;
}
