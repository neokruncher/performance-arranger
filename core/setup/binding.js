import { AdapterError } from '../adapter/adapter.js';

export const BINDING_STATUS = Object.freeze({
  bound: 'Bound',
  repairCandidate: 'RepairCandidate',
  missing: 'Missing',
  ambiguous: 'Ambiguous',
  typeMismatch: 'TypeMismatch',
});

function trackIndex(track, fallback) {
  return Number.isInteger(track?.index) && track.index >= 0 ? track.index : fallback;
}

function normalizedTracks(tracks) {
  if (!Array.isArray(tracks)) {
    throw new AdapterError('binding.tracks', 'binding resolution requires a track array');
  }
  return tracks.map((track, index) => ({ ...track, index: trackIndex(track, index) }));
}

function validateBinding(binding) {
  if (!binding || typeof binding !== 'object') {
    throw new AdapterError('binding.invalid', 'binding must be an object');
  }
  for (const property of ['alias', 'expectedName', 'type']) {
    if (typeof binding[property] !== 'string' || binding[property].length === 0) {
      throw new AdapterError('binding.invalid', `binding ${property} must be non-empty`, { property });
    }
  }
  if (!['audio', 'midi'].includes(binding.type)) {
    throw new AdapterError('binding.type', 'binding type must be audio or midi', { type: binding.type });
  }
  if (!Number.isInteger(binding.lastIndex) || binding.lastIndex < 0) {
    throw new AdapterError('binding.index', 'binding lastIndex must be a non-negative integer');
  }
  if (binding.optionalGroup !== undefined && typeof binding.optionalGroup !== 'string') {
    throw new AdapterError('binding.group', 'binding optionalGroup must be a string when present');
  }
  return {
    alias: binding.alias,
    expectedName: binding.expectedName,
    lastIndex: binding.lastIndex,
    type: binding.type,
    ...(binding.optionalGroup ? { optionalGroup: binding.optionalGroup } : {}),
  };
}

function groupMatches(binding, track) {
  return !binding.optionalGroup || track.groupName === binding.optionalGroup;
}

export function createBinding(binding) {
  return validateBinding(binding);
}

/** Build a stable rig-id keyed cache without weakening exact-name resolution. */
export function createBindingTable(bindings) {
  if (!Array.isArray(bindings)) {
    throw new AdapterError('binding.table', 'binding table requires an array');
  }
  const table = {};
  for (const input of bindings) {
    const binding = validateBinding(input);
    if (table[binding.alias]) {
      throw new AdapterError('binding.duplicate', 'binding aliases must be unique', {
        alias: binding.alias,
      });
    }
    table[binding.alias] = binding;
  }
  return Object.freeze(table);
}

export function resolveBinding(input, inputTracks) {
  const binding = validateBinding(input);
  const tracks = normalizedTracks(inputTracks);
  const exact = tracks.filter(({ name }) => name === binding.expectedName);
  if (exact.length > 1) {
    return { status: BINDING_STATUS.ambiguous, binding, candidates: exact };
  }
  if (exact.length === 1) {
    const track = exact[0];
    if (track.type !== binding.type || !groupMatches(binding, track)) {
      return { status: BINDING_STATUS.typeMismatch, binding, track };
    }
    return {
      status: BINDING_STATUS.bound,
      binding: { ...binding, lastIndex: track.index },
      track,
    };
  }

  const candidate = tracks.find((track) => (
    track.index === binding.lastIndex
    && track.type === binding.type
    && groupMatches(binding, track)
  ));
  if (candidate) {
    return {
      status: BINDING_STATUS.repairCandidate,
      binding,
      candidate,
    };
  }
  return { status: BINDING_STATUS.missing, binding };
}

export function confirmRepair(resolution) {
  if (resolution?.status !== BINDING_STATUS.repairCandidate || !resolution.candidate) {
    throw new AdapterError('binding.repair', 'only a RepairCandidate can be confirmed');
  }
  const binding = validateBinding(resolution.binding);
  const candidate = resolution.candidate;
  if (candidate.type !== binding.type || !groupMatches(binding, candidate)) {
    throw new AdapterError('binding.repair', 'repair candidate no longer matches the binding type/group');
  }
  return {
    ...binding,
    expectedName: candidate.name,
    lastIndex: candidate.index,
  };
}
