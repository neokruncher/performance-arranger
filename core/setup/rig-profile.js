import { compileSong } from '../compile/compile.js';

// Maintainer, 2026-09-19: eight MIDI loop lanes, so a MIDI Source can own a second
// lane (the editor's duplicate) and record a fresh clip over its playing loop
// — the fixed pool's answer to overdub. Four MIDI Sources on four lanes left
// no lane for the duplicate.
const LOOP_TYPES = Object.freeze([
  'audio', 'audio', 'audio', 'audio',
  'midi', 'midi', 'midi', 'midi',
  'midi', 'midi', 'midi', 'midi',
]);

// S2a (maintainer, 2026-09-08): the Source Bank is its own array — four audio and
// six MIDI Sources, eight MIDI since 2026-09-19 — so a long set carries more
// instruments while the loop lanes above stay the ceiling on loops sounding
// at once. Ids, track names, routes, cards, provisioning and the fixed pool
// derive from it. A Source costs the bridge one row per Song transition and
// nothing on Stop; a lane costs a slot sweep on every Stop.
const SOURCE_TYPES = Object.freeze([
  'audio', 'audio', 'audio', 'audio',
  'midi', 'midi', 'midi', 'midi', 'midi', 'midi', 'midi', 'midi',
]);

export const STANDARD_LOOP_LANE_COUNT = LOOP_TYPES.length;
export const STANDARD_ASSET_LANE_COUNT = 8;
export const STANDARD_ASSET_CONTENT_SLOT_COUNT = 8;
export const STANDARD_ASSET_STOP_SLOT = 8;
export const STANDARD_SOURCE_BANK_COUNT = SOURCE_TYPES.length;
export const SUPPORTED_TEMPO_CEILING_BPM = 180;
export const DENSE_TEMPO_BPM = 160;
export const DENSE_LANE_THRESHOLD = 3;

function numberedEntries(prefix, role, types) {
  const counters = { audio: 0, midi: 0 };
  return types.map((type) => {
    counters[type] += 1;
    const label = type === 'audio' ? 'Audio' : 'MIDI';
    const shortRole = { loop: 'L', source: 'S', asset: 'A' }[prefix];
    return Object.freeze({
      id: `${prefix}-${type}-${counters[type]}`,
      role,
      type,
      trackAlias: prefix === 'asset'
        ? `ARR-A${counters[type]}`
        : `ARR-${shortRole}${counters[type]}-${label}`,
    });
  });
}

export const STANDARD_RIG_PROFILE = Object.freeze({
  id: 'standard-4a6m',
  assetContentSlots: STANDARD_ASSET_CONTENT_SLOT_COUNT,
  assetStopSlot: STANDARD_ASSET_STOP_SLOT,
  control: Object.freeze({
    id: 'control',
    role: 'Control',
    type: 'audio',
    trackAlias: 'ARR-Control',
  }),
  songBus: Object.freeze({
    id: 'song-bus',
    role: 'Song-Bus',
    type: 'audio',
    trackAlias: 'ARR-Bus',
  }),
  showPrint: Object.freeze({
    id: 'show-print',
    role: 'Show-Print',
    type: 'audio',
    trackAlias: 'ARR-Print',
  }),
  loopLanes: Object.freeze(numberedEntries('loop', 'Loop', LOOP_TYPES)),
  assetLanes: Object.freeze(numberedEntries(
    'asset',
    'Asset',
    Array.from({ length: STANDARD_ASSET_LANE_COUNT }, () => 'audio'),
  )),
  sourceBank: Object.freeze(numberedEntries('source', 'Source', SOURCE_TYPES)),
});

export const STANDARD_RIG_TRACK_ALIASES = Object.freeze(Object.fromEntries([
  STANDARD_RIG_PROFILE.control,
  STANDARD_RIG_PROFILE.songBus,
  STANDARD_RIG_PROFILE.showPrint,
  ...STANDARD_RIG_PROFILE.loopLanes,
  ...STANDARD_RIG_PROFILE.assetLanes,
  ...STANDARD_RIG_PROFILE.sourceBank,
].map(({ id, trackAlias }) => [id, trackAlias])));

function assertTrackEntry(entry, collection) {
  if (!entry || typeof entry !== 'object') {
    throw new TypeError(`${collection} entries must be objects`);
  }
  if (typeof entry.id !== 'string' || !entry.id) {
    throw new TypeError(`${collection} entry id must be a non-empty string`);
  }
  if (typeof entry.trackAlias !== 'string' || !entry.trackAlias) {
    throw new TypeError(`${collection} trackAlias must be a non-empty string`);
  }
  if (entry.type !== 'audio' && entry.type !== 'midi') {
    throw new TypeError(`${collection} entry type must be audio or midi`);
  }
  return entry;
}

function capacity(entries) {
  return entries.reduce((counts, { type }) => ({
    ...counts,
    [type]: counts[type] + 1,
  }), { audio: 0, midi: 0 });
}

export function buildRigTopology(rig = STANDARD_RIG_PROFILE, { printEnabled = true } = {}) {
  if (!Number.isInteger(rig?.assetContentSlots) || rig.assetContentSlots < 1) {
    throw new TypeError('assetContentSlots must be a positive integer');
  }
  if (!Number.isInteger(rig?.assetStopSlot) || rig.assetStopSlot < rig.assetContentSlots) {
    throw new TypeError('assetStopSlot must be an integer outside the managed content window');
  }
  // C11 F5 (finding 6a / design note §12.1): performers inspect preparation
  // tracks, never capture lanes — Control first, then Sources and Assets,
  // with the fixed Loop lanes last.
  const collections = [
    ['sourceBank', rig?.sourceBank],
    ['assetLanes', rig?.assetLanes],
  ];
  const tracks = [{ ...assertTrackEntry(rig?.control, 'control') }];
  for (const [name, entries] of collections) {
    if (!Array.isArray(entries)) throw new TypeError(`${name} must be an array`);
    for (const entry of entries) tracks.push({ ...assertTrackEntry(entry, name) });
  }
  tracks.push({ ...assertTrackEntry(rig?.songBus, 'songBus') });
  if (printEnabled && rig?.showPrint) {
    tracks.push({ ...assertTrackEntry(rig.showPrint, 'showPrint') });
  }
  if (!Array.isArray(rig?.loopLanes)) throw new TypeError('loopLanes must be an array');
  for (const entry of rig.loopLanes) {
    tracks.push({ ...assertTrackEntry(entry, 'loopLanes') });
  }

  const ids = new Set();
  const names = new Set();
  for (const track of tracks) {
    if (ids.has(track.id)) throw new TypeError(`rig track id is not unique: ${track.id}`);
    if (names.has(track.trackAlias)) {
      throw new TypeError(`rig trackAlias is not unique: ${track.trackAlias}`);
    }
    ids.add(track.id);
    names.add(track.trackAlias);
  }
  return {
    rigId: rig.id,
    tracks,
    loopCapacity: capacity(rig.loopLanes),
    assetCapacity: capacity(rig.assetLanes),
    assetContentSlots: rig.assetContentSlots,
    assetStopSlot: rig.assetStopSlot,
    sourceCapacity: capacity(rig.sourceBank),
  };
}

function songDemand(song, rig, schemaVersion) {
  const compiled = compileSong(song, { schemaVersion, ...(schemaVersion === 2 ? { rig } : {}) });
  const loopDemand = { audio: 0, midi: 0 };
  for (const source of compiled.song.sources) {
    const required = schemaVersion === 2
      ? 1
      : Math.max(0, ...Object.values(compiled.voiceMap[source.alias] ?? {}).map(({ voice }) => voice));
    loopDemand[source.type] += required;
  }
  const selectedBanks = new Set();
  return {
    songId: song.id,
    loopDemand,
    sourceDemand: compiled.song.sources.reduce((counts, source) => {
      if (schemaVersion !== 2) return { ...counts, [source.type]: counts[source.type] + 1 };
      if (selectedBanks.has(source.sourceBankId)) return counts;
      selectedBanks.add(source.sourceBankId);
      return { ...counts, [source.type]: counts[source.type] + 1 };
    }, { audio: 0, midi: 0 }),
    compileErrors: compiled.errors.map((error) => ({ ...error })),
  };
}

export function assessShowRigCapacity(show, rig = STANDARD_RIG_PROFILE, options = {}) {
  if (!show || !Array.isArray(show.songs) || show.songs.length === 0) {
    throw new TypeError('show must contain at least one song');
  }
  const topology = buildRigTopology(rig, options);
  const songs = show.songs.map((song) => songDemand(song, rig, show.schemaVersion));
  const violations = [];
  for (const song of songs) {
    for (const error of song.compileErrors) {
      violations.push({ songId: song.songId, code: 'compile.invalid', error });
    }
    for (const type of ['audio', 'midi']) {
      if (song.loopDemand[type] > topology.loopCapacity[type]) {
        violations.push({
          songId: song.songId,
          code: 'rig.loop_capacity',
          type,
          required: song.loopDemand[type],
          available: topology.loopCapacity[type],
        });
      }
      if (song.sourceDemand[type] > topology.sourceCapacity[type]) {
        violations.push({
          songId: song.songId,
          code: 'rig.source_capacity',
          type,
          required: song.sourceDemand[type],
          available: topology.sourceCapacity[type],
        });
      }
    }
  }
  const peakLoopDemand = {
    audio: Math.max(...songs.map(({ loopDemand }) => loopDemand.audio)),
    midi: Math.max(...songs.map(({ loopDemand }) => loopDemand.midi)),
  };
  // Command delivery pressure scales with events per second: tempo compresses
  // bar boundaries while each capture lane multiplies the per-boundary work,
  // so fast songs get an advisory ceiling and fast dense songs a lane hint.
  const advisories = [];
  for (const [index, song] of songs.entries()) {
    const bpm = show.songs[index].bpm;
    const captureLanes = song.loopDemand.audio + song.loopDemand.midi;
    if (bpm > SUPPORTED_TEMPO_CEILING_BPM) {
      advisories.push({
        songId: song.songId,
        code: 'tempo.unsupported',
        bpm,
        supportedCeilingBpm: SUPPORTED_TEMPO_CEILING_BPM,
      });
    } else if (bpm > DENSE_TEMPO_BPM && captureLanes >= DENSE_LANE_THRESHOLD) {
      advisories.push({
        songId: song.songId,
        code: 'tempo.dense_lanes',
        bpm,
        denseTempoBpm: DENSE_TEMPO_BPM,
        captureLanes,
        denseLaneThreshold: DENSE_LANE_THRESHOLD,
      });
    }
  }
  return {
    ok: violations.length === 0,
    songCount: songs.length,
    physicalTrackCount: topology.tracks.length,
    topology,
    peakLoopDemand,
    songs,
    advisories,
    violations,
  };
}
