import process from 'node:process';
import { pathToFileURL } from 'node:url';
import { planRigFromProfile } from '../core/model/migrate.js';
import { normalizePlan, serializePlan } from '../core/model/normalize.js';
import {
  assessShowRigCapacity,
  STANDARD_RIG_PROFILE,
} from '../core/setup/rig-profile.js';

export const HARDENING_SONG_COUNT = 10;
export const HARDENING_CAPTURE_LENGTHS = Object.freeze([1, 2, 4]);

function integerOption(value, fallback, label) {
  const resolved = value ?? fallback;
  if (!Number.isInteger(resolved) || resolved < 1) {
    throw new TypeError(`${label} must be a positive integer`);
  }
  return resolved;
}

function numberedId(prefix, type, zeroBasedIndex, capacity = 4) {
  return `${prefix}-${type}-${(zeroBasedIndex % capacity) + 1}`;
}

function generatedSources(songIndex, sourceCount) {
  const aliasCursor = { audio: 0, midi: 0 };
  const sourceBanks = {
    audio: numberedId('source', 'audio', songIndex),
    midi: numberedId('source', 'midi', songIndex + 2),
  };
  return Array.from({ length: sourceCount }, (_, sourceIndex) => {
    const type = (Math.floor(songIndex / 2) + sourceIndex) % 2 === 0 ? 'audio' : 'midi';
    aliasCursor[type] += 1;
    const alias = `${type === 'audio' ? 'Audio' : 'MIDI'} ${aliasCursor[type]}`;
    return {
      alias,
      type,
      sourceBankId: sourceBanks[type],
      ...(sourceIndex === 0 ? { rerecord: true } : {}),
      loops: sourceIndex === 0 ? [`${alias} A`, `${alias} B`] : [`${alias} A`],
    };
  });
}

function transitionFor(index, songCount) {
  if (index === songCount - 1 || index % 3 === 0) return { mode: 'auto' };
  if (index % 3 === 1) return { mode: 'autoAfterPart', partId: 'return' };
  return { mode: 'wait' };
}

function preparedAsset({ alias, laneId, slot, fileIdentity }) {
  return {
    alias,
    kind: 'clip',
    quantization: 'bar',
    laneId,
    slot,
    preparedId: `${laneId}:${slot}`,
    label: `${laneId} slot ${slot + 1}`,
    ...(fileIdentity ? { fileIdentity } : {}),
  };
}

function generatedSong(index, songCount, assetFileIdentity) {
  const songNumber = index + 1;
  const sourceCount = 2 + (index % 2);
  const sources = generatedSources(index, sourceCount);
  let bar = 1;
  const captureActions = [];
  const captureLengths = new Map();
  for (const [sourceIndex, source] of sources.entries()) {
    const durationBars = HARDENING_CAPTURE_LENGTHS[(index + sourceIndex) % 3];
    captureLengths.set(source.alias, durationBars);
    captureActions.push({
      id: `capture-${source.alias.toLowerCase().replace(' ', '-')}-a`,
      type: 'recordLoop',
      bar,
      durationBars,
      source: source.alias,
      loop: source.loops[0],
    });
    bar += durationBars;
  }
  const captureBars = bar - 1;
  // S3b: a take sounds where a PLAY block is placed. Each take plays from the
  // end of its capture to the end of the Part, touching its REC (the handoff)
  // and the Groove's recall (a join); the last take hands off across the
  // boundary into the Groove.
  for (const capture of captureActions.filter(({ type }) => type === 'recordLoop')) {
    const playBar = capture.bar + capture.durationBars;
    if (playBar > captureBars) continue;
    captureActions.push({
      id: `${capture.id}-play`,
      type: 'playLoop',
      bar: playBar,
      durationBars: captureBars - playBar + 1,
      source: capture.source,
      loop: capture.loop,
    });
  }
  const primaryAssetLane = numberedId('asset', 'audio', index, 8);
  const overlappingAssetLane = numberedId('asset', 'audio', index + 4, 8);
  const assets = [
    preparedAsset({
      alias: 'Prepared Intro',
      laneId: primaryAssetLane,
      slot: 0,
      fileIdentity: assetFileIdentity,
    }),
    preparedAsset({
      alias: 'Prepared Main',
      laneId: primaryAssetLane,
      slot: 1,
      fileIdentity: assetFileIdentity,
    }),
    preparedAsset({
      alias: 'Prepared Pad',
      laneId: overlappingAssetLane,
      slot: 0,
      fileIdentity: assetFileIdentity,
    }),
  ];
  captureActions.unshift(
    {
      id: 'launch-intro',
      type: 'launchClip',
      bar: 1,
      durationBars: 1,
      asset: 'Prepared Intro',
    },
    {
      id: 'launch-main',
      type: 'launchClip',
      bar: 2,
      durationBars: Math.max(1, captureBars - 1),
      asset: 'Prepared Main',
    },
    {
      id: 'launch-pad',
      type: 'launchClip',
      bar: 1,
      durationBars: captureBars,
      asset: 'Prepared Pad',
    },
  );
  const first = sources[0];
  const last = sources.at(-1);
  return {
    id: `s${String(songNumber).padStart(2, '0')}`,
    name: `Hardening ${String(songNumber).padStart(2, '0')}`,
    bpm: 120 + (index % 3) * 30,
    timeSig: { num: 4, den: 4 },
    captureMetronome: index % 2 === 0 ? 'allRecords' : 'off',
    sources,
    assets,
    parts: [
      {
        id: 'capture',
        name: 'Capture',
        bars: captureBars,
        actions: captureActions,
      },
      {
        id: 'groove',
        name: 'Groove',
        bars: 4,
        actions: [
          ...sources.map((source, sourceIndex) => ({
            id: `recall-${sourceIndex + 1}`,
            type: 'playLoop',
            bar: 1,
            source: source.alias,
            loop: source.loops[0],
            durationBars: sourceIndex === 0 ? captureLengths.get(source.alias) : 4,
          })),
          { id: 'level', type: 'setParam', bar: 1, target: 'Song Volume', value: 0.82, row: 0 },
          ...(index % 2 === 0 ? [
            { id: 'monitor-in', type: 'monitorOn', bar: 1, durationBars: 1, source: last.alias },
          ] : []),
        ],
      },
      {
        id: 'variation',
        name: 'Variation',
        bars: 2,
        actions: [
          {
            id: 'capture-variation',
            type: 'recordLoop',
            bar: 1,
            durationBars: 1,
            source: first.alias,
            loop: first.loops[1],
          },
          {
            id: 'variation-play', type: 'playLoop', bar: 2, durationBars: 1, source: first.alias, loop: first.loops[1],
          },
          ...sources.slice(1).map((source, sourceIndex) => ({
            id: `variation-bed-${sourceIndex + 2}`,
            type: 'playLoop',
            bar: 1,
            durationBars: 2,
            source: source.alias,
            loop: source.loops[0],
          })),
        ],
      },
      {
        id: 'return',
        name: 'Return',
        bars: 2,
        actions: [
          {
            id: 'original-return', type: 'playLoop', bar: 1, durationBars: 2, source: first.alias, loop: first.loops[0],
          },
          ...sources.slice(1).map((source, sourceIndex) => ({
            id: `return-bed-${sourceIndex + 2}`,
            type: 'playLoop',
            bar: 1,
            durationBars: 2,
            source: source.alias,
            loop: source.loops[0],
          })),
          {
            id: 'fade', type: 'rampParam', bar: 1, durationBars: 2, target: 'Song Volume', from: 0.82, to: 0, row: 0,
          },
        ],
      },
    ],
    arrangement: [
      'capture',
      { partId: 'groove', repeats: 2 },
      'variation',
      'return',
    ],
    transition: transitionFor(index, songCount),
  };
}

export function generateHardeningShow({
  songCount,
  assetFileIdentity,
  audioCaptureInputRouting = 'Ext. In',
  audioCaptureInputSubRouting = audioCaptureInputRouting === 'Ext. In' ? '1' : undefined,
} = {}) {
  const songs = integerOption(songCount, HARDENING_SONG_COUNT, 'songCount');
  const rig = planRigFromProfile(STANDARD_RIG_PROFILE);
  rig.sourceBank = rig.sourceBank.map((entry) => ({
    ...entry,
    captureInputRouting: entry.type === 'audio' ? audioCaptureInputRouting : 'All Ins',
    ...(entry.type === 'audio'
      ? audioCaptureInputSubRouting ? { captureInputSubRouting: audioCaptureInputSubRouting } : {}
      : { captureInputSubRouting: 'All Channels' }),
  }));
  return normalizePlan({
    schemaVersion: 2,
    name: `Fixed-Pool ${songs}-Song Hardening Show`,
    warningBars: 0,
    rig,
    songs: Array.from(
      { length: songs },
      (_, index) => generatedSong(index, songs, assetFileIdentity),
    ),
  });
}

export function showLaneSummary(show, rig = STANDARD_RIG_PROFILE) {
  const sources = show.songs.flatMap((song) => song.sources);
  const assessment = assessShowRigCapacity(show, rig);
  return {
    songCount: show.songs.length,
    sourceDeclarations: sources.length,
    loopDeclarations: sources.reduce((total, source) => total + source.loops.length, 0),
    assetDeclarations: show.songs.reduce((total, song) => total + song.assets.length, 0),
    physicalLoopLanes: rig.loopLanes.length,
    physicalAssetLanes: rig.assetLanes.length,
    physicalSourceTracks: rig.sourceBank.length,
    physicalTrackCount: assessment.physicalTrackCount,
    peakLoopDemand: assessment.peakLoopDemand,
    fitsRig: assessment.ok,
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.stdout.write(serializePlan(generateHardeningShow()));
}
