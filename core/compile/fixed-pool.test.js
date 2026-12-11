import assert from 'node:assert/strict';
import test from 'node:test';
import { representativeFixedPoolShow } from '../fixtures/representative-12-bars.js';
import { normalizePlan } from '../model/normalize.js';
import { validatePlan } from '../model/schema.js';
import { compileSong } from './compile.js';

function representativeShow() {
  return representativeFixedPoolShow();
}

test('12-bar song compiles to deterministic typed lanes and local mutable slots', () => {
  const show = representativeShow();
  assert.deepEqual(validatePlan(show), { ok: true, errors: [] });
  const compiled = compileSong(show.songs[0], { schemaVersion: 2, rig: show.rig });
  assert.deepEqual(compiled.errors, []);
  assert.equal(compiled.song.totalBars, 12);
  assert.deepEqual(compiled.laneMap.Guitar, {
    'Guitar A': { laneId: 'loop-audio-1', slot: 0 },
    'Guitar B': { laneId: 'loop-audio-1', slot: 1 },
  });
  assert.deepEqual(compiled.laneMap.Bass['Bass A'], { laneId: 'loop-midi-1', slot: 0 });
  assert.deepEqual(compiled.slotBank.assetSlots, []);
  assert.deepEqual(compiled.assetBindings.Drums, {
    preparedId: 'asset-audio-1:0',
    laneId: 'asset-audio-1',
    slot: 0,
    label: 'Drums',
    kind: 'clip',
    quantization: 'bar',
    legacy: false,
  });
  assert.deepEqual(compiled.recordingReservations.map((reservation) => ({
    source: reservation.source,
    loop: reservation.loop,
    songBar: reservation.songBar,
    durationBars: reservation.durationBars,
    laneId: reservation.laneId,
    slot: reservation.slot,
  })), [
    { source: 'Bass', loop: 'Bass A', songBar: 2, durationBars: 1, laneId: 'loop-midi-1', slot: 0 },
    { source: 'Guitar', loop: 'Guitar A', songBar: 3, durationBars: 1, laneId: 'loop-audio-1', slot: 0 },
    { source: 'Synth', loop: 'Synth A', songBar: 4, durationBars: 1, laneId: 'loop-midi-2', slot: 0 },
    { source: 'Guitar', loop: 'Guitar B', songBar: 6, durationBars: 2, laneId: 'loop-audio-1', slot: 1 },
  ]);
  assert.deepEqual(compiled.slotBank.stopSlots, {
    'loop-audio-1': 3,
    'loop-midi-1': 2,
    'loop-midi-2': 2,
  });
});

test('finite prerecorded Clip regions stop globally and reject same-lane overlap', () => {
  const show = representativeShow();
  const song = show.songs[0];
  song.assets.push({
    alias: 'Drums Main',
    kind: 'clip',
    quantization: 'bar',
    preparedId: 'asset-audio-1:1',
    laneId: 'asset-audio-1',
    slot: 1,
    label: 'Drums Main',
  });
  song.parts = [{
    id: 'assets',
    name: 'Assets',
    bars: 6,
    actions: [
      { id: 'intro', type: 'launchClip', bar: 1, durationBars: 2, asset: 'Drums', quantization: 'bar', warningBars: 0 },
      { id: 'main', type: 'launchClip', bar: 3, durationBars: 2, asset: 'Drums Main', quantization: 'bar', warningBars: 0 },
    ],
  }];
  song.arrangement = [{ partId: 'assets', repeats: 1 }];
  const compiled = compileSong(song, { schemaVersion: 2, rig: show.rig });
  assert.deepEqual(compiled.errors, []);
  assert.deepEqual(
    compiled.parts[0].events.map(({ actionId, kind, songBar, preparedId }) => ({
      actionId, kind, songBar, preparedId,
    })),
    [
      { actionId: 'intro', kind: 'launchClip', songBar: 1, preparedId: 'asset-audio-1:0' },
      { actionId: 'intro:finite-stop', kind: 'stopAsset', songBar: 3, preparedId: 'asset-audio-1:0' },
      { actionId: 'main', kind: 'launchClip', songBar: 3, preparedId: 'asset-audio-1:1' },
      { actionId: 'main:finite-stop', kind: 'stopAsset', songBar: 5, preparedId: 'asset-audio-1:1' },
    ],
  );
  song.parts[0].actions[1].bar = 2;
  const overlap = compileSong(song, { schemaVersion: 2, rig: show.rig });
  assert.equal(overlap.errors.some(({ code }) => code === 'asset.interval_overlap'), true);
});

function finiteMonitorShow(parts, arrangement = parts.map(({ id }) => ({ partId: id, repeats: 1 }))) {
  const show = representativeShow();
  Object.assign(show.songs[0], { parts, arrangement, assets: [] });
  return normalizePlan(show);
}

// S3b: a Monitor block's end turns monitoring off, unless the next Monitor
// block on the Source touches it (the join rule), across a Part boundary too.
test('Monitor blocks compile an Off at their end, none at a join, and one at Song end', () => {
  const crossing = finiteMonitorShow([
    {
      id: 'first', name: 'First', bars: 4,
      actions: [{ id: 'tail', type: 'monitorOn', bar: 3, durationBars: 2, source: 'Guitar' }],
    },
    {
      id: 'second', name: 'Second', bars: 3,
      actions: [
        { id: 'joined', type: 'monitorOn', bar: 1, durationBars: 1, source: 'Guitar' },
        { id: 'endpoint-on', type: 'monitorOn', bar: 3, durationBars: 1, source: 'Guitar' },
      ],
    },
  ]);
  const compiled = compileSong(crossing.songs[0], { schemaVersion: 2, rig: crossing.rig });
  assert.deepEqual(compiled.errors, []);
  assert.deepEqual(compiled.parts.flatMap(({ events }) => events).map((event) => ({
    actionId: event.actionId, kind: event.kind, songBar: event.songBar, synthetic: event.synthetic,
  })), [
    { actionId: 'tail', kind: 'monitorOn', songBar: 3, synthetic: undefined },
    { actionId: 'joined', kind: 'monitorOn', songBar: 5, synthetic: undefined },
    { actionId: 'joined:finite-monitor-off', kind: 'monitorOff', songBar: 6, synthetic: 'finiteMonitorOff' },
    { actionId: 'endpoint-on', kind: 'monitorOn', songBar: 7, synthetic: undefined },
    { actionId: 'endpoint-on:finite-monitor-off', kind: 'monitorOff', songBar: 8, synthetic: 'finiteMonitorOff' },
  ]);
  assert.equal(compiled.parts[0].exitState.sources.Guitar.monitor, true);
  assert.equal(compiled.parts[1].exitState.sources.Guitar.monitor, false);

  const samePart = finiteMonitorShow([{
    id: 'only', name: 'Only', bars: 4,
    actions: [
      { id: 'same', type: 'monitorOn', bar: 1, durationBars: 2, source: 'Guitar' },
      { id: 'exact-end', type: 'monitorOn', bar: 3, durationBars: 2, source: 'Bass' },
    ],
  }]);
  const exact = compileSong(samePart.songs[0], { schemaVersion: 2, rig: samePart.rig });
  assert.deepEqual(exact.errors, []);
  assert.deepEqual(exact.parts[0].events.filter(({ kind }) => kind === 'monitorOff').map((event) => ({
    actionId: event.actionId, songBar: event.songBar, bar: event.bar,
  })), [
    { actionId: 'same:finite-monitor-off', songBar: 3, bar: 3 },
    { actionId: 'exact-end:finite-monitor-off', songBar: 5, bar: 5 },
  ]);
  assert.equal(exact.parts[0].exitState.sources.Guitar.monitor, false);
  assert.equal(exact.parts[0].exitState.sources.Bass.monitor, false);
});

test('Monitor blocks reject past-end and overlapping same-Source blocks after repeat expansion', () => {
  const pastEnd = finiteMonitorShow([{
    id: 'only', name: 'Only', bars: 4,
    actions: [{ id: 'past', type: 'monitorOn', bar: 4, durationBars: 2, source: 'Guitar' }],
  }]);
  assert.equal(
    compileSong(pastEnd.songs[0], { schemaVersion: 2, rig: pastEnd.rig }).errors
      .some(({ code }) => code === 'monitor.interval_out_of_bounds'),
    true,
  );

  const explicit = finiteMonitorShow([{
    id: 'only', name: 'Only', bars: 4,
    actions: [
      { id: 'finite', type: 'monitorOn', bar: 1, durationBars: 3, source: 'Guitar' },
      { id: 'inside', type: 'monitorOn', bar: 2, durationBars: 1, source: 'Guitar' },
    ],
  }]);
  assert.equal(
    compileSong(explicit.songs[0], { schemaVersion: 2, rig: explicit.rig }).errors
      .some(({ code }) => code === 'monitor.interval_conflict'),
    true,
  );

  const repeated = finiteMonitorShow([{
    id: 'repeat', name: 'Repeat', bars: 2,
    actions: [{ id: 'finite', type: 'monitorOn', bar: 1, durationBars: 3, source: 'Guitar' }],
  }], [{ partId: 'repeat', repeats: 2 }]);
  assert.equal(
    compileSong(repeated.songs[0], { schemaVersion: 2, rig: repeated.rig }).errors
      .some(({ code, details }) => code === 'monitor.interval_conflict'
        && details.conflictingOccurrence === 2),
    true,
  );
});

test('non-overlapping loops share one lane while retaining distinct clip slots', () => {
  const show = representativeShow();
  const song = show.songs[0];
  song.sources = [song.sources.find(({ alias }) => alias === 'Guitar')];
  song.assets = [];
  song.parts = [{
    id: 'versions',
    name: 'Versions',
    bars: 4,
    actions: [
      { id: 'a', type: 'recordLoop', bar: 1, durationBars: 1, source: 'Guitar', loop: 'Guitar A', quantization: 'bar', warningBars: 2 },
      { id: 'b', type: 'recordLoop', bar: 3, durationBars: 1, source: 'Guitar', loop: 'Guitar B', quantization: 'bar', warningBars: 2 },
    ],
  }];
  song.arrangement = [{ partId: 'versions', repeats: 1 }];
  const compiled = compileSong(song, { schemaVersion: 2, rig: show.rig });
  assert.deepEqual(compiled.errors, []);
  assert.deepEqual(compiled.laneMap.Guitar, {
    'Guitar A': { laneId: 'loop-audio-1', slot: 0 },
    'Guitar B': { laneId: 'loop-audio-1', slot: 1 },
  });
  assert.equal(compiled.slotBank.stopSlots['loop-audio-1'], 3);
});

test('same-Source variations remain monophonic on one compatible lane', () => {
  const show = representativeShow();
  assert.deepEqual(validatePlan(show), { ok: true, errors: [] });
  const compiled = compileSong(show.songs[0], { schemaVersion: 2, rig: show.rig });
  assert.deepEqual(compiled.errors, []);
  assert.deepEqual(new Set(Object.values(compiled.laneMap.Guitar).map(({ laneId }) => laneId)), new Set(['loop-audio-1']));
});

test('repeated Part captures once while playback logic repeats on every occurrence', () => {
  const show = representativeShow();
  const song = show.songs[0];
  song.parts = [{
    id: 'cycle',
    name: 'Cycle',
    bars: 2,
    actions: [
      { id: 'capture', type: 'recordLoop', bar: 1, durationBars: 1, source: 'Bass', loop: 'Bass A', quantization: 'bar', warningBars: 2 },
      { id: 'play', type: 'playLoop', bar: 2, durationBars: 1, source: 'Bass', loop: 'Bass A', quantization: 'bar', warningBars: 2 },
    ],
  }];
  song.arrangement = [{ partId: 'cycle', repeats: 3 }];
  const compiled = compileSong(song, { schemaVersion: 2, rig: show.rig });
  assert.deepEqual(compiled.errors, []);
  assert.equal(compiled.song.totalBars, 6);
  // S3R walk (maintainer, 2026-09-11, "3b"): a repeat does not record again; the
  // bar the REC recorded plays its take instead.
  assert.deepEqual(
    compiled.parts.map(({ events }) => events.filter(({ synthetic }) => !synthetic).map(({ kind, replayOf }) => (
      replayOf ? `replay:${replayOf}` : kind
    ))),
    [['recordLoop', 'playLoop'], ['replay:capture', 'playLoop'], ['replay:capture', 'playLoop']],
  );
});

test('schema v2 restricts recording length and compiler restricts global capture concurrency', () => {
  const invalidLength = representativeShow();
  invalidLength.songs[0].parts[0].actions[1].durationBars = 3;
  assert.ok(validatePlan(invalidLength).errors.some(({ code }) => code === 'record.length'));

  const conflict = representativeShow();
  conflict.songs[0].parts[0].actions.find(({ id }) => id === 'guitar-a').bar = 2;
  const compiled = compileSong(conflict.songs[0], { schemaVersion: 2, rig: conflict.rig });
  assert.ok(compiled.errors.some(({ code }) => code === 'record.conflict'));
});

// S2c: the Song is the unit of sound change. A Source's sound compiles to one
// Song-level Rack chain write that the transition performs before the
// count-in; no Part carries an event for it and no action type is added.
test('a Source sound compiles to one Song-level Rack chain write and nothing per Part', () => {
  const show = representativeFixedPoolShow();
  const bare = compileSong(show.songs[0], { schemaVersion: 2, rig: show.rig });
  // T6 (the maintainer's ruling, 2026-09-10): a MIDI Source with no sound plays its
  // Rack's first chain, so it compiles to a write too, with no chain named.
  assert.deepEqual(bare.song.sounds, [{ source: 'Bass', sound: null }, { source: 'Synth', sound: null }]);

  show.songs[0].sources[0].sound = 'Keys';
  const compiled = compileSong(show.songs[0], { schemaVersion: 2, rig: show.rig });
  assert.deepEqual(compiled.errors, []);
  assert.deepEqual(compiled.song.sounds, [{ source: 'Bass', sound: 'Keys' }, { source: 'Synth', sound: null }]);
  const events = compiled.parts.flatMap(({ events: partEvents }) => partEvents);
  assert.equal(events.length, bare.parts.flatMap(({ events: partEvents }) => partEvents).length);
  assert.equal(events.some((event) => event.sound !== undefined), false);
});

// S2d: a key per Song, overridable per Part. The Song's key rides the Song
// transition (compiled.song.key, written before the count-in); a Part
// override is a scheduled write at the Part boundary, first in that Part's
// events so it lands before the Part's first action. A Part with no
// override that follows one returns to the Song's key at its own boundary;
// nothing is emitted when nothing changes, and nothing at all when unset.
test('a Song key is one Song-level write and a Part override one boundary write before the first action', () => {
  const show = representativeFixedPoolShow();
  const bare = compileSong(show.songs[0], { schemaVersion: 2, rig: show.rig });
  assert.equal(bare.song.key, undefined);
  assert.equal(bare.parts.flatMap(({ events }) => events).some(({ kind }) => kind === 'setKey'), false);

  show.songs[0].key = { root: 'A', scale: 'Minor Pentatonic' };
  const songOnly = compileSong(show.songs[0], { schemaVersion: 2, rig: show.rig });
  assert.deepEqual(songOnly.errors, []);
  assert.deepEqual(songOnly.song.key, { root: 'A', scale: 'Minor Pentatonic' });
  assert.equal(songOnly.parts.flatMap(({ events }) => events).some(({ kind }) => kind === 'setKey'), false);

  show.songs[0].parts[1].key = { root: 'D', scale: 'Dorian' };
  const compiled = compileSong(show.songs[0], { schemaVersion: 2, rig: show.rig });
  assert.deepEqual(compiled.errors, []);
  assert.deepEqual(compiled.song.key, { root: 'A', scale: 'Minor Pentatonic' });
  assert.equal(compiled.parts[0].events.some(({ kind }) => kind === 'setKey'), false);
  const [override, ...rest] = compiled.parts[1].events;
  assert.deepEqual(override, {
    actionId: 'open-space:key',
    kind: 'setKey',
    partId: 'open-space',
    occurrence: 1,
    songBar: 5,
    bar: 1,
    key: { root: 'D', scale: 'Dorian' },
    warningBars: 0,
    synthetic: 'partKey',
  });
  assert.equal(rest[0].actionId, 'bass-a-play:finite-stop', 'the override precedes the Part\'s first action');
  const [restore] = compiled.parts[2].events;
  assert.equal(restore.kind, 'setKey');
  assert.deepEqual(restore.key, { root: 'A', scale: 'Minor Pentatonic' });
  assert.equal(restore.songBar, 9);
  assert.equal(compiled.warnings.find(({ actionId }) => actionId === 'open-space:key').text, 'KEY D Dorian');
});

test('a Part key with no Song key is written once at its boundary and not undone after', () => {
  const show = representativeFixedPoolShow();
  show.songs[0].parts[0].key = { root: 'E', scale: 'Minor' };
  show.songs[0].arrangement = [
    { partId: 'build', repeats: 2 }, { partId: 'open-space', repeats: 1 }, { partId: 'return', repeats: 1 },
  ];
  const compiled = compileSong(show.songs[0], { schemaVersion: 2, rig: show.rig });
  assert.deepEqual(compiled.errors, []);
  assert.equal(compiled.song.key, undefined);
  const writes = compiled.parts.flatMap(({ events }) => events).filter(({ kind }) => kind === 'setKey');
  // The first occurrence writes it; the repeat is the same key, so nothing;
  // the Parts after have no key of their own and no Song key to return to.
  assert.deepEqual(writes.map(({ partId, occurrence, songBar }) => ({ partId, occurrence, songBar })), [
    { partId: 'build', occurrence: 1, songBar: 1 },
  ]);
});

// K4: a Source's variation compiles to one Song-level recall the transition
// performs after the sounds; a Source without one compiles to nothing (the
// kit stays as it is), and no Part carries it.
test('a Source variation compiles to one Song-level recall, and none for a Source without one', () => {
  const show = representativeFixedPoolShow();
  const bare = compileSong(show.songs[0], { schemaVersion: 2, rig: show.rig });
  assert.deepEqual(bare.song.variations, []);
  show.songs[0].sources[0].variation = 1;
  show.songs[0].sources[2].variation = 0;
  const compiled = compileSong(show.songs[0], { schemaVersion: 2, rig: show.rig });
  assert.deepEqual(compiled.errors, []);
  assert.deepEqual(compiled.song.variations, [
    { source: show.songs[0].sources[0].alias, variation: 1 },
    { source: show.songs[0].sources[2].alias, variation: 0 },
  ]);
  const events = compiled.parts.flatMap(({ events: partEvents }) => partEvents);
  assert.equal(events.some((event) => event.variation !== undefined), false);
});
