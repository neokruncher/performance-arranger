import assert from 'node:assert/strict';
import test from 'node:test';
import { representativeFixedPoolShow } from '../fixtures/representative-12-bars.js';
import { normalizePlan } from '../model/normalize.js';
import {
  assessShowRigCapacity,
  buildRigTopology,
  STANDARD_ASSET_LANE_COUNT,
  STANDARD_LOOP_LANE_COUNT,
  STANDARD_RIG_PROFILE,
  STANDARD_RIG_TRACK_ALIASES,
  STANDARD_SOURCE_BANK_COUNT,
} from './rig-profile.js';

function song(id, sourceCount = 2) {
  const sources = Array.from({ length: sourceCount }, (_, index) => ({
    alias: `Source ${index + 1}`,
    type: index % 2 === 0 ? 'audio' : 'midi',
    loops: [`Loop ${index + 1}A`, `Loop ${index + 1}B`],
  }));
  let bar = 1;
  const records = sources.flatMap((source) => source.loops.map((loop) => ({
    id: `record-${bar}`,
    type: 'recordLoop',
    bar: bar++,
    durationBars: 1,
    source: source.alias,
    loop,
  })));
  // S3b: each take plays from its REC's end to the end of the Part.
  const plays = records.filter((record) => record.bar < records.length).map((record) => ({
    id: `play-${record.bar}`,
    type: 'playLoop',
    bar: record.bar + 1,
    durationBars: records.length - record.bar,
    source: record.source,
    loop: record.loop,
  }));
  const actions = [...records, ...plays];
  return {
    id,
    name: id,
    bpm: 120,
    timeSig: { num: 4, den: 4 },
    sources,
    assets: [],
    parts: [{ id: 'capture', name: 'Capture', bars: records.length, actions }],
    arrangement: ['capture'],
    transition: { mode: 'auto' },
  };
}

test('standard fixed rig contains 12 Loop, 8 Asset, and 12 Source tracks once', () => {
  const topology = buildRigTopology(STANDARD_RIG_PROFILE);
  assert.equal(STANDARD_RIG_PROFILE.loopLanes.length, STANDARD_LOOP_LANE_COUNT);
  assert.equal(STANDARD_RIG_PROFILE.assetLanes.length, STANDARD_ASSET_LANE_COUNT);
  assert.equal(STANDARD_RIG_PROFILE.sourceBank.length, STANDARD_SOURCE_BANK_COUNT);
  assert.equal(topology.tracks.length, 35);
  assert.equal(new Set(topology.tracks.map(({ trackAlias }) => trackAlias)).size, 35);
  assert.equal(topology.assetContentSlots, 8);
  assert.equal(topology.assetStopSlot, 8);
  assert.deepEqual(
    topology.tracks.slice(-STANDARD_LOOP_LANE_COUNT).map(({ trackAlias }) => trackAlias),
    STANDARD_RIG_PROFILE.loopLanes.map(({ trackAlias }) => trackAlias),
  );
  assert.deepEqual(
    new Map(topology.tracks.map(({ id, trackAlias }) => [id, trackAlias])),
    new Map(Object.entries(STANDARD_RIG_TRACK_ALIASES)),
  );
});

// S2a: the Source Bank is its own array — four audio and six MIDI, eight MIDI
// since 2026-09-19 — and the profile id, the count constant, the aliases and
// the capacity all follow it.
// The loop lanes are the ceiling on loops sounding at once, however many
// Sources the Set holds: eight MIDI since 2026-09-19 (a duplicate lane per
// MIDI Source for fresh-clip overdub), four audio.
test('standard profile holds twelve Sources, eight of them MIDI, aliased ARR-S1-MIDI through ARR-S8-MIDI', () => {
  assert.equal(STANDARD_RIG_PROFILE.id, 'standard-4a6m');
  assert.equal(STANDARD_SOURCE_BANK_COUNT, 12);
  assert.equal(STANDARD_RIG_PROFILE.sourceBank.length, STANDARD_SOURCE_BANK_COUNT);
  const audio = STANDARD_RIG_PROFILE.sourceBank.filter(({ type }) => type === 'audio');
  const midi = STANDARD_RIG_PROFILE.sourceBank.filter(({ type }) => type === 'midi');
  assert.equal(audio.length, 4);
  assert.deepEqual(
    midi.map(({ id, trackAlias }) => [id, trackAlias]),
    [1, 2, 3, 4, 5, 6, 7, 8].map((ordinal) => [`source-midi-${ordinal}`, `ARR-S${ordinal}-MIDI`]),
  );
  assert.equal(STANDARD_RIG_TRACK_ALIASES['source-midi-8'], 'ARR-S8-MIDI');
  const topology = buildRigTopology(STANDARD_RIG_PROFILE);
  assert.deepEqual(topology.sourceCapacity, { audio: 4, midi: 8 });
  assert.deepEqual(topology.loopCapacity, { audio: 4, midi: 8 });
});

test('normalization derives standard aliases from the standard Rig profile', () => {
  const rig = structuredClone(STANDARD_RIG_PROFILE);
  for (const entry of [
    rig.control, rig.songBus, rig.showPrint,
    ...rig.loopLanes, ...rig.assetLanes, ...rig.sourceBank,
  ]) entry.trackAlias = `stale-${entry.id}`;
  const normalized = normalizePlan({ schemaVersion: 2, name: 'Alias proof', rig, songs: [] });
  for (const entry of [
    normalized.rig.control, normalized.rig.songBus, normalized.rig.showPrint,
    ...normalized.rig.loopLanes, ...normalized.rig.assetLanes, ...normalized.rig.sourceBank,
  ]) assert.equal(entry.trackAlias, STANDARD_RIG_TRACK_ALIASES[entry.id]);
});

test('physical topology is independent of whether the show has one or ten songs', () => {
  const one = normalizePlan({
    schemaVersion: 1,
    name: 'One',
    songs: [song('one', 3)],
  });
  const ten = normalizePlan({
    schemaVersion: 1,
    name: 'Ten',
    songs: Array.from({ length: 10 }, (_, index) => song(`song-${index + 1}`, 2 + index % 2)),
  });
  const oneAssessment = assessShowRigCapacity(one);
  const tenAssessment = assessShowRigCapacity(ten);
  assert.equal(oneAssessment.ok, true);
  assert.equal(tenAssessment.ok, true);
  assert.equal(oneAssessment.physicalTrackCount, 35);
  assert.equal(tenAssessment.physicalTrackCount, 35);
  assert.deepEqual(tenAssessment.peakLoopDemand, { audio: 4, midi: 2 });
});

test('capacity failure reports the required compatible lane type', () => {
  const show = normalizePlan({
    schemaVersion: 1,
    name: 'Too Many Audio Lanes',
    songs: [song('over-capacity', 5)],
  });
  const assessment = assessShowRigCapacity(show);
  assert.equal(assessment.ok, false);
  assert.deepEqual(
    assessment.violations.filter(({ code }) => code === 'rig.loop_capacity'),
    [{
      songId: 'over-capacity',
      code: 'rig.loop_capacity',
      type: 'audio',
      required: 6,
      available: 4,
    }],
  );
});

test('fixed-pool capacity counts logical Sources as lanes and shared prepared banks once', () => {
  const show = representativeFixedPoolShow();
  show.songs[0].sources.push({
    alias: 'Guitar 2',
    type: 'audio',
    sourceBankId: 'source-audio-1',
    loops: ['Guitar 2 A'],
  });
  const assessment = assessShowRigCapacity(show, show.rig);
  assert.equal(assessment.ok, true);
  assert.deepEqual(assessment.songs[0].loopDemand, { audio: 2, midi: 2 });
  assert.deepEqual(assessment.songs[0].sourceDemand, { audio: 1, midi: 2 });
});

test('tempo advisories warn above the supported ceiling and for dense fast songs', () => {
  const fast = song('fast-song', 1);
  fast.bpm = 200;
  const dense = song('dense-song', 3);
  dense.bpm = 170;
  const comfortable = song('comfortable-song', 3);
  comfortable.bpm = 150;
  const show = normalizePlan({
    schemaVersion: 1,
    name: 'Tempo advisories',
    songs: [fast, dense, comfortable],
  });

  const assessment = assessShowRigCapacity(show);
  assert.equal(assessment.ok, true);
  assert.deepEqual(assessment.advisories, [
    {
      songId: 'fast-song',
      code: 'tempo.unsupported',
      bpm: 200,
      supportedCeilingBpm: 180,
    },
    {
      songId: 'dense-song',
      code: 'tempo.dense_lanes',
      bpm: 170,
      denseTempoBpm: 160,
      captureLanes: 6,
      denseLaneThreshold: 3,
    },
  ]);
});
