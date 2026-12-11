import assert from 'node:assert/strict';
import test from 'node:test';
import {
  HUD_EVENT_TYPES,
  createHudView,
  deriveSongMap,
  reduceHudEvent,
} from '../../hud/event-contract.js';
import { compileSong } from '../../core/compile/compile.js';
import { applyPlanCommand } from '../../core/model/commands.js';
import { shownSourceNames, shownSourceTracks, songSourceName } from '../../core/model/source-name.js';
import { templateStarterShow } from '../../core/fixtures/starter-template.js';

// A compiled-song shape as produced by core/compile/compile.js: expanded
// parts with absolute startBar and per-part events carrying songBar.
const COMPILED_FIRST_LOOP = {
  song: {
    id: 'first-loop',
    name: 'First Loop',
    bpm: 100,
    timeSig: { num: 4, den: 4 },
    captureMetronome: 'firstRecord',
    totalBars: 10,
  },
  parts: [
    { id: 'intro', occurrence: 1, bars: 2, startBar: 1, events: [] },
    {
      id: 'capture',
      occurrence: 1,
      bars: 4,
      startBar: 3,
      events: [
        {
          actionId: 'rec-guitar-a', kind: 'recordLoop', partId: 'capture',
          bar: 1, songBar: 3, source: 'Guitar', loop: 'Guitar A', durationBars: 2,
        },
        {
          actionId: 'play-guitar-a', kind: 'playLoop', partId: 'capture',
          bar: 3, songBar: 5, source: 'Guitar', loop: 'Guitar A',
        },
        {
          actionId: 'filter', kind: 'setParam', partId: 'capture',
          bar: 1, songBar: 3, target: 'Filter', value: 0.5,
        },
      ],
    },
    { id: 'intro', occurrence: 2, bars: 2, startBar: 7, events: [] },
    {
      id: 'outro',
      occurrence: 1,
      bars: 2,
      startBar: 9,
      events: [
        {
          actionId: 'hit-1', kind: 'launchClip', partId: 'outro',
          bar: 1, songBar: 9, asset: 'Hit', label: 'Hit 1', durationBars: 1,
        },
        {
          actionId: 'play-guitar-a:finite-stop', kind: 'stopLoop', partId: 'outro',
          bar: 2, songBar: 10, source: 'Guitar', loop: 'Guitar A',
          synthetic: 'finitePlaybackStop',
        },
      ],
    },
  ],
};

const FIRST_LOOP_PLAN_SONG = {
  id: 'first-loop',
  parts: [
    { id: 'intro', name: 'Intro', bars: 2 },
    { id: 'capture', name: 'Capture', bars: 4 },
    { id: 'outro', name: 'Outro', bars: 2 },
  ],
};

test('deriveSongMap reduces a compiled song to ordered named parts and action markers', () => {
  const songMap = deriveSongMap(COMPILED_FIRST_LOOP, FIRST_LOOP_PLAN_SONG);
  assert.equal(songMap.songId, 'first-loop');
  assert.equal(songMap.songName, 'First Loop');
  assert.equal(songMap.bpm, 100);
  assert.deepEqual(songMap.timeSig, { num: 4, den: 4 });
  assert.equal(songMap.barBeats, 4);
  assert.equal(songMap.totalBars, 10);
  assert.deepEqual(songMap.parts, [
    { id: 'intro', name: 'Intro', occurrence: 1, bars: 2, startBar: 1 },
    { id: 'capture', name: 'Capture', occurrence: 1, bars: 4, startBar: 3 },
    { id: 'intro', name: 'Intro', occurrence: 2, bars: 2, startBar: 7 },
    { id: 'outro', name: 'Outro', occurrence: 1, bars: 2, startBar: 9 },
  ]);
  assert.deepEqual(songMap.markers, [
    {
      partIndex: 1, partId: 'capture', kind: 'recordLoop', bar: 1, songBar: 3,
      source: 'Guitar', loop: 'Guitar A', durationBars: 2,
    },
    {
      partIndex: 1, partId: 'capture', kind: 'playLoop', bar: 3, songBar: 5,
      source: 'Guitar', loop: 'Guitar A',
    },
    {
      partIndex: 3, partId: 'outro', kind: 'launchClip', bar: 1, songBar: 9,
      asset: 'Hit', label: 'Hit 1', durationBars: 1,
    },
    {
      partIndex: 3, partId: 'outro', kind: 'stopLoop', bar: 2, songBar: 10,
      source: 'Guitar', loop: 'Guitar A', synthetic: true,
    },
  ]);
  // Maintainer, 2026-09-18: the Click row draws the runtime's windows — here the
  // lead-in bar and the first (only) take.
  assert.deepEqual(songMap.clickWindows, [{ startBar: 2, bars: 3 }]);
});

test('deriveSongMap carries a CLICK block and an always mode as click windows', () => {
  const forced = deriveSongMap({
    ...COMPILED_FIRST_LOOP,
    song: { ...COMPILED_FIRST_LOOP.song, captureMetronome: 'off' },
    parts: COMPILED_FIRST_LOOP.parts.map((part, index) => (index === 3 ? {
      ...part,
      events: [...part.events, { actionId: 'click', kind: 'metronome', partId: 'outro', bar: 1, songBar: 9, durationBars: 2 }],
    } : part)),
  });
  assert.deepEqual(forced.clickWindows, [{ startBar: 9, bars: 2 }]);
  const always = deriveSongMap({
    ...COMPILED_FIRST_LOOP,
    song: { ...COMPILED_FIRST_LOOP.song, captureMetronome: 'always' },
  });
  assert.deepEqual(always.clickWindows, [{ startBar: 1, bars: 10 }]);
});

test('deriveSongMap falls back to part ids without a plan song and rejects invalid input', () => {
  const songMap = deriveSongMap(COMPILED_FIRST_LOOP);
  assert.equal(songMap.parts[0].name, 'intro');
  assert.equal(deriveSongMap(null), null);
  assert.equal(deriveSongMap({ song: null, parts: [] }), null);
});

test('songMap events and hudState snapshots carry songMap through the reduction', () => {
  const songMap = deriveSongMap(COMPILED_FIRST_LOOP, FIRST_LOOP_PLAN_SONG);
  assert.equal(HUD_EVENT_TYPES.includes('songMap'), true);
  let view = createHudView();
  assert.equal(view.songMap, null);
  view = reduceHudEvent(view, { type: 'songMap', beat: 0, songMap });
  assert.deepEqual(view.songMap, songMap);
  view = reduceHudEvent(view, {
    type: 'position', beat: 12, partId: 'capture', partBar: 1, partBars: 4,
  });
  assert.deepEqual(view.songMap, songMap, 'unrelated events must preserve songMap');
  view = reduceHudEvent(view, {
    type: 'hudState',
    beat: 12,
    state: { performanceState: 'Running', songMap: null },
  });
  assert.equal(view.songMap, null, 'hudState may clear songMap explicitly');
});

test('production HUD vocabulary advances bar, Now, Next, and errors without test-only events', () => {
  for (const type of [
    'actionQueued', 'assetInventoryChanged', 'assetQueued', 'assetStopQueued',
    'captureComplete', 'captureMetronomeOff', 'captureMetronomeOn', 'captureMonitorOpen',
    'captureMonitorRestore', 'cue', 'error', 'focusFailed', 'hudState',
    'manualAsset', 'manualAssetStop', 'manualOverride', 'missingLoop', 'monitor.performer', 'panic',
    'position', 'preflight', 'recordingCancelled', 'recordingLaneArm',
    'rerecordFailed', 'rerecordQueued', 'rerecordSwapped', 'showState',
    'songReset', 'songTransition', 'state', 'takesCleared', 'transitionPrepared',
    'transitionTempo', 'variantsBuilt', 'variantsFailed', 'variantLate', 'variantRejoined',
    'variantMissed', 'warning',
  ]) {
    assert.equal(HUD_EVENT_TYPES.includes(type), true, type);
  }
  for (const type of ['snapshot', 'transport', 'voiceExhaustion']) {
    assert.equal(HUD_EVENT_TYPES.includes(type), false, type);
  }

  let view = createHudView();
  view = reduceHudEvent(view, {
    type: 'actionQueued',
    beat: 3.5,
    targetBeat: 4,
    kind: 'recordLoop',
    actionId: 'guitar-a',
    source: 'Guitar',
    loop: 'Guitar A',
    durationBars: 2,
  });
  assert.equal(view.next[0].label, 'Guitar A');
  assert.deepEqual(view.now, []);

  view = reduceHudEvent(view, {
    type: 'position',
    beat: 4,
    partId: 'verse',
    partName: 'Verse',
    partBar: 1,
    partBars: 8,
    nextPartName: 'Chorus',
    nextPartBars: 4,
  });
  assert.deepEqual(view.part, {
    name: 'Verse',
    bar: 1,
    bars: 8,
    nextName: 'Chorus',
    nextBars: 4,
  });
  assert.equal(view.now[0].status, 'Recording');
  assert.deepEqual(view.next, []);

  view = reduceHudEvent(view, {
    type: 'error',
    beat: 4,
    code: 'voice.exhausted',
    message: 'No loop voice available',
  });
  assert.equal(view.cue.tone, 'error');
  assert.equal(view.message.text, 'No loop voice available');
});

test('Panic stays terminal across late state, position, and heartbeat frames', () => {
  let view = reduceHudEvent(createHudView(), { type: 'panic', beat: 12 });
  assert.equal(view.performanceState, 'Panic');

  view = reduceHudEvent(view, { type: 'state', state: 'Running', beat: 12.1 });
  assert.equal(view.performanceState, 'Panic');
  view = reduceHudEvent(view, {
    type: 'position', beat: 12.2, partId: 'outro', partBar: 2, partBars: 2,
  });
  assert.equal(view.performanceState, 'Panic');
  view = reduceHudEvent(view, {
    type: 'hudState', beat: 12.3, state: { performanceState: 'Running' },
  });
  assert.equal(view.performanceState, 'Panic');

  view = reduceHudEvent(view, { type: 'showState', state: 'Complete', beat: 13 });
  assert.equal(view.performanceState, 'Complete');
});

test('Running clears an expired count-in cue but preserves an authored cue', () => {
  let view = reduceHudEvent(createHudView(), {
    type: 'state', state: 'CountIn', beat: 0, partId: 'intro', countInBars: 1,
  });
  assert.equal(view.cue.kicker, 'Count in');
  view = reduceHudEvent(view, { type: 'state', state: 'Running', beat: 4 });
  assert.equal(view.performanceState, 'Running');
  assert.equal(view.cue, null);

  view = reduceHudEvent(view, {
    type: 'cue', beat: 4, text: 'Verse begins', tone: 'playing',
  });
  view = reduceHudEvent(view, { type: 'state', state: 'Running', beat: 4.1 });
  assert.deepEqual(view.cue, {
    kicker: 'Now', text: 'Verse begins', tone: 'playing', barsUntil: 0,
  });
});

test('a passed recovery preflight clears the prior error message on Ready', () => {
  let view = reduceHudEvent(createHudView(), {
    type: 'error',
    beat: 0,
    code: 'source_preflight_stale',
    message: 'Prepared Sources are missing required input, instrument, or compatible track state',
    recoveryAction: 'reset',
  });
  assert.equal(view.message.text, 'Prepared Sources are missing required input, instrument, or compatible track state');
  assert.equal(view.recoveryAction, 'reset');

  view = reduceHudEvent(view, { type: 'preflight', beat: 0, status: 'passed' });
  assert.equal(view.performanceState, 'Ready');
  assert.equal(view.message, null);
  assert.equal(view.recoveryAction, null);
});

test('F7a capture-monitor events reduce to quiet state and never raise a cue', () => {
  let view = reduceHudEvent(createHudView(), { type: 'captureMonitorOpen', beat: 4, source: 'Guitar' });
  assert.deepEqual(view.captureMonitor, { open: true, openSources: ['Guitar'] });
  assert.equal(view.cue?.tone === 'failed', false);
  view = reduceHudEvent(view, { type: 'captureMonitorRestore', beat: 16, source: 'Guitar' });
  assert.deepEqual(view.captureMonitor, { open: false, openSources: [] });
});

test('an Up Next record cue is replaced when the action goes active', () => {
  let view = createHudView();
  view = reduceHudEvent(view, {
    type: 'actionQueued', beat: 3, targetBeat: 8, kind: 'recordLoop',
    actionId: 'rec', source: 'Guitar', loop: 'Guitar A', durationBars: 2,
  });
  view = reduceHudEvent(view, {
    type: 'warning', beat: 4, text: 'RECORD Guitar A', partId: 'capture',
    actionId: 'rec', warningBars: 2,
  });
  assert.equal(view.cue.kicker, 'Up next');
  view = reduceHudEvent(view, {
    type: 'position', beat: 8, partId: 'capture', partBar: 2, partBars: 6,
  });
  assert.notEqual(view.cue.kicker, 'Up next', 'stale Up next cue must clear at activation');
  assert.match(view.cue.text, /Guitar A/u);
  assert.equal(view.now[0].status, 'Recording');
});

test('overlapping capture-monitor windows track a set of open sources', () => {
  let view = reduceHudEvent(createHudView(), { type: 'captureMonitorOpen', beat: 4, source: 'A' });
  view = reduceHudEvent(view, { type: 'captureMonitorOpen', beat: 6, source: 'B' });
  view = reduceHudEvent(view, { type: 'captureMonitorRestore', beat: 8, source: 'A' });
  assert.equal(view.captureMonitor.open, true, 'B is still open after A restores');
  assert.deepEqual(view.captureMonitor.openSources, ['B']);
  view = reduceHudEvent(view, { type: 'captureMonitorRestore', beat: 12, source: 'B' });
  assert.equal(view.captureMonitor.open, false);
  assert.deepEqual(view.captureMonitor.openSources, []);
});

test('an Up next cue only follows its own action into Now, not an unrelated one', () => {
  let view = createHudView();
  view = reduceHudEvent(view, {
    type: 'actionQueued', beat: 3, targetBeat: 6, kind: 'monitorOn',
    actionId: 'mon', source: 'Keys',
  });
  view = reduceHudEvent(view, {
    type: 'actionQueued', beat: 3, targetBeat: 8, kind: 'recordLoop',
    actionId: 'rec', source: 'Guitar', loop: 'Guitar A', durationBars: 2,
  });
  view = reduceHudEvent(view, {
    type: 'warning', beat: 4, text: 'RECORD Guitar A', actionId: 'rec', warningBars: 1,
  });
  view = reduceHudEvent(view, { type: 'position', beat: 6, partId: 'p', partBar: 2, partBars: 4 });
  assert.equal(view.cue.kicker, 'Up next', 'unrelated activation must not consume the cue');
  view = reduceHudEvent(view, { type: 'position', beat: 8, partId: 'p', partBar: 3, partBars: 4 });
  assert.equal(view.cue.kicker, 'Now');
  assert.match(view.cue.text, /Guitar A/u);
});

// Live-smoke Finding A: a record whose loop keeps playing (onFinish 'play')
// must occupy the song lane visibly after the capture window — the compiler
// schedules no further event, so deriveSongMap synthesizes the play span.
function compiledSustainedCapture({ record = {}, recordPartEvents = [], listenPartEvents = [] } = {}) {
  return {
    song: {
      id: 'starter', name: 'Starter', bpm: 100,
      timeSig: { num: 4, den: 4 }, totalBars: 8,
    },
    parts: [
      {
        id: 'record',
        occurrence: 1,
        bars: 4,
        startBar: 1,
        events: [
          {
            actionId: 'take-a', kind: 'recordLoop', partId: 'record',
            bar: 2, songBar: 2, source: 'Loop 1', loop: 'Take A',
            durationBars: 2, onFinish: 'play',
            ...record,
          },
          ...recordPartEvents,
        ],
      },
      { id: 'listen', occurrence: 1, bars: 4, startBar: 5, events: listenPartEvents },
    ],
  };
}

test('deriveSongMap synthesizes a play span from capture end to song end across parts', () => {
  const songMap = deriveSongMap(compiledSustainedCapture());
  const synthetic = songMap.markers.filter((marker) => marker.synthetic);
  assert.deepEqual(synthetic, [{
    partIndex: 0, partId: 'record', kind: 'playLoop', bar: 4, songBar: 4,
    source: 'Loop 1', loop: 'Take A', durationBars: 5, synthetic: true,
  }]);
  assert.deepEqual(
    songMap.markers.map(({ kind, songBar }) => [kind, songBar]),
    [['recordLoop', 2], ['playLoop', 4]],
    'markers stay ordered by song bar',
  );
});

test('deriveSongMap draws no synthesized span under a DUB joined to its REC (maintainer, 2026-10-01)', () => {
  const songMap = deriveSongMap(compiledSustainedCapture({
    recordPartEvents: [{
      actionId: 'dub-a', kind: 'overdubLoop', partId: 'record',
      bar: 4, songBar: 4, source: 'Loop 1', loop: 'Take A', durationBars: 1,
    }],
  }));
  assert.deepEqual(songMap.markers.filter((marker) => marker.synthetic), []);
  assert.deepEqual(
    songMap.markers.map(({ kind, songBar }) => [kind, songBar]),
    [['recordLoop', 2], ['overdubLoop', 4]],
  );
});

test('deriveSongMap ends the synthesized play span at the loop\'s explicit stop marker', () => {
  const songMap = deriveSongMap(compiledSustainedCapture({
    listenPartEvents: [{
      actionId: 'stop-a', kind: 'stopLoop', partId: 'listen',
      bar: 3, songBar: 7, source: 'Loop 1', loop: 'Take A',
    }],
  }));
  const synthetic = songMap.markers.find((marker) => marker.synthetic && marker.kind === 'playLoop');
  assert.equal(synthetic.songBar, 4);
  assert.equal(synthetic.durationBars, 3, 'span runs to the stop marker, not the song end');
});

test('deriveSongMap synthesizes nothing for stored captures or explicit play hand-offs', () => {
  const stored = deriveSongMap(compiledSustainedCapture({ record: { onFinish: 'store' } }));
  assert.equal(stored.markers.some((marker) => marker.synthetic), false);

  const handOff = deriveSongMap(compiledSustainedCapture({
    recordPartEvents: [{
      actionId: 'play-a', kind: 'playLoop', partId: 'record',
      bar: 4, songBar: 4, source: 'Loop 1', loop: 'Take A',
    }],
  }));
  assert.equal(
    handOff.markers.some((marker) => marker.synthetic),
    false,
    'an explicit play at the capture end already draws the span',
  );
  assert.equal(handOff.markers.filter(({ kind }) => kind === 'playLoop').length, 1);
});

// Live-smoke Finding B: the red RECORDING pill must not outlive the capture
// window. The engine emits captureComplete at the window's physical end.
test('captureComplete flips a live Recording pill to Playing when the capture plays on', () => {
  let view = createHudView();
  view = reduceHudEvent(view, {
    type: 'actionQueued', beat: 7, targetBeat: 8, kind: 'recordLoop',
    actionId: 'take-a', source: 'Loop 1', loop: 'Take A', durationBars: 2,
  });
  view = reduceHudEvent(view, {
    type: 'warning', beat: 4, text: 'RECORD Take A', actionId: 'take-a', warningBars: 1,
  });
  view = reduceHudEvent(view, { type: 'position', beat: 8, partId: 'record', partBar: 2, partBars: 4 });
  assert.equal(view.now[0].status, 'Recording');
  assert.equal(view.now[0].tone, 'recording');
  assert.equal(view.cue.text, 'Recording · Take A');

  view = reduceHudEvent(view, {
    type: 'captureComplete', beat: 16, actionId: 'take-a',
    source: 'Loop 1', loop: 'Take A', onFinish: 'play',
  });
  assert.equal(view.now.length, 1);
  assert.equal(view.now[0].label, 'Take A');
  assert.equal(view.now[0].status, 'Playing');
  assert.equal(view.now[0].tone, 'playing');
  assert.equal(view.now.some((row) => row.tone === 'recording'), false);
  assert.equal(view.cue.text, 'Playing · Take A');
  assert.equal(view.cue.tone, 'playing');
});

test('captureComplete removes the pill when the capture is stored silently', () => {
  let view = createHudView();
  view = reduceHudEvent(view, {
    type: 'actionQueued', beat: 7, targetBeat: 8, kind: 'recordLoop',
    actionId: 'take-b', source: 'Loop 1', loop: 'Take B', durationBars: 2,
  });
  view = reduceHudEvent(view, { type: 'position', beat: 8, partId: 'record', partBar: 2, partBars: 4 });
  assert.equal(view.now[0].tone, 'recording');
  view = reduceHudEvent(view, {
    type: 'captureComplete', beat: 16, actionId: 'take-b',
    source: 'Loop 1', loop: 'Take B', onFinish: 'store',
  });
  assert.deepEqual(view.now, [], 'a stored take is not audible and leaves the board');
});

// V3: an empty Loop is a normal performance event, not a failure. Before this,
// `missingLoop` fell through to the generic error branch and rendered
// `event.message` — which the engine does not set on it, so the performer got
// `undefined`. And when the wording did come from an adapter it was engine
// language: "bulk slot launch requires an existing clip" tells a performer
// holding a guitar nothing at all.
test('an empty Loop reads as a warning naming the Loop, never as adapter wording', () => {
  const view = reduceHudEvent(createHudView(), {
    type: 'missingLoop',
    beat: 12,
    source: 'Guitar',
    loop: 'Guitar A',
  });
  assert.equal(view.message.tone, 'warning');
  assert.match(view.message.text, /Guitar A/u);
  assert.doesNotMatch(view.message.text, /undefined/u);
  assert.doesNotMatch(view.message.text, /slot|launch|clip/iu);
});

// B1 (2026-09-22): Start cleared the takes that were the only thing in its
// way. The performer is told once, by Song name, so a missing take is never a
// mystery.
test('takes Start cleared read as one warning naming the Songs and the count', () => {
  const one = reduceHudEvent(createHudView(), {
    type: 'takesCleared', beat: 0, songs: ['Song 1'], count: 1,
  });
  assert.equal(one.message.tone, 'warning');
  assert.equal(one.message.text, 'Cleared 1 recorded take on Song 1');
  const many = reduceHudEvent(createHudView(), {
    type: 'takesCleared', beat: 0, songs: ['Song 1', 'Song 3', 'Song 4'], count: 5,
  });
  assert.equal(many.message.text, 'Cleared 5 recorded takes on Song 1, Song 3 and Song 4');
});

// H8 (2026-09-08). At the rig, Push did not follow to the Keys Source and the
// pads stayed dim; the scheduler swallowed the failure, so the performer found
// out from the hardware. The message names where to look and what to do, and it
// is a MESSAGE rather than a cue - the "Up next" the performer is counting on
// must survive it - and a warning rather than an error, because the take can
// still happen once the track is selected by hand.
test('a failed capture focus tells the performer which track to select by hand', () => {
  let view = reduceHudEvent(createHudView(), {
    type: 'warning',
    beat: 8,
    text: 'Play — recording starts at bar 2',
    warningBars: 2,
  });
  const cueBefore = { ...view.cue };
  view = reduceHudEvent(view, {
    type: 'focusFailed',
    beat: 10,
    source: 'Keys',
    track: 'ARR-S1-MIDI',
    message: 'control surface reloading',
  });
  assert.equal(view.message.tone, 'warning');
  assert.match(view.message.text, /Keys/u);
  assert.match(view.message.text, /ARR-S1-MIDI/u);
  assert.match(view.message.text, /select the track by hand/u);
  assert.doesNotMatch(view.message.text, /undefined/u);
  assert.deepEqual(view.cue, cueBefore, 'the performer\'s Up next must survive a focus failure');
});

test('a failed capture focus with nothing named still says what to do', () => {
  const view = reduceHudEvent(createHudView(), { type: 'focusFailed', beat: 10 });
  assert.equal(view.message.tone, 'warning');
  assert.match(view.message.text, /select the Source track by hand/u);
  assert.doesNotMatch(view.message.text, /undefined/u);
});

// HP4 (traced 2026-09-17 answering the maintainer's "what happens when a source is
// renamed re monitor buttons and lane names?", proved here): there are two
// renames and they were suspected of disagreeing.
//
// Renaming the Song Source (`applyRenameSource`) sets `source.alias` and
// rewrites every action that referenced it, and the song map's `source` is the
// action's alias, so the HUD lane relabels. Renaming the BANK CARD sets the
// entry's `preparedState`, which is what `songSourceName` — the editor's one
// name for a Source (T6) — reads. It touches neither the alias nor
// `trackAlias`, so the suspicion was that the editor would say `Guitar` while
// the HUD lane still said `Loop 1`.
//
// This test exists to decide that, not to assume it. It compares the only two
// things a performer can actually read: the editor's name for the Source, and
// the label the HUD draws on that Source's lane.
// Exactly what device/src/runtime-main.mjs does at `currentSongMap()`, so the
// test proves the shipped path and not a convenience of its own.
const songMapFor = (plan) => {
  const [song] = plan.songs;
  const compiled = compileSong(song, { schemaVersion: plan.schemaVersion, rig: plan.rig });
  return deriveSongMap(
    compiled, song,
    shownSourceNames(song, plan.rig?.sourceBank),
    shownSourceTracks(song, plan.rig?.sourceBank),
  );
};

// What hud.js draws on a lane: `sourceName` where the map carries one, else
// the alias that identifies the lane.
const laneLabels = (plan) => {
  const markers = (songMapFor(plan).markers ?? [])
    .filter(({ kind }) => ['recordLoop', 'playLoop'].includes(kind));
  return [...new Set(markers.map(({ source, sourceName }) => sourceName ?? source))];
};

const editorName = (plan) => {
  const [song] = plan.songs;
  const source = song.sources[0];
  const entry = plan.rig.sourceBank.find(({ id }) => id === source.sourceBankId);
  return songSourceName(source, entry);
};

test('HP4: renaming a Bank card reaches the HUD lane, so the editor and the lane never disagree', () => {
  const before = templateStarterShow();
  // The starter Source is `Loop 1` bound to a Bank entry with no name of its
  // own, so both agree to start with — the baseline the rename has to keep.
  assert.equal(editorName(before), 'Loop 1');
  assert.deepEqual(laneLabels(before), ['Loop 1']);

  const renamed = applyPlanCommand(before, {
    type: 'updateSourceBank',
    sourceBankId: before.songs[0].sources[0].sourceBankId,
    patch: { preparedState: 'Guitar' },
  });

  // The editor follows the card, by T6's construction.
  assert.equal(editorName(renamed), 'Guitar');
  // And so must the lane. A performer reading `Guitar` in the editor and
  // `Loop 1` on the lane is T6's "one Source, three names" all over again.
  assert.deepEqual(laneLabels(renamed), ['Guitar']);

  // The alias stays the model's identity: the markers still SAY `Loop 1`, and
  // only the label differs. Lane allocation, the journal and every action
  // refer to the alias, so a rename that rewrote it would be the real bug.
  const markers = (songMapFor(renamed).markers ?? [])
    .filter(({ kind }) => ['recordLoop', 'playLoop'].includes(kind));
  assert.deepEqual([...new Set(markers.map(({ source }) => source))], ['Loop 1']);
  assert.deepEqual([...new Set(markers.map(({ sourceName }) => sourceName))], ['Guitar']);
});

// Maintainer, 2026-09-25: the lane names the track it plays on. The map carries the
// Bank entry's Live track by alias; the HUD shortens it the rail's way.
test('the song map names each Source lane\'s Bank track', () => {
  const plan = templateStarterShow();
  const [source] = plan.songs[0].sources;
  const entry = plan.rig.sourceBank.find(({ id }) => id === source.sourceBankId);
  assert.match(entry.trackAlias, /^ARR-S\d+-(?:Audio|MIDI)$/u);
  assert.deepEqual(songMapFor(plan).sourceTracks, { [source.alias]: entry.trackAlias });
});

// HP4: the other half of the same question the maintainer asked — "what happens when a
// source is renamed re monitor buttons and lane names?" The monitor rail is
// K11 (maintainer, 2026-09-15: "the track a Source plays on says so") and is fed
// `trackAlias`, so a Bank-card rename must NOT move it. The two halves are
// different on purpose, and this pins the difference so a later change cannot
// quietly unify them.
test('HP4: a Bank-card rename moves the lane label and leaves the Live track alone', () => {
  const plan = applyPlanCommand(templateStarterShow(), {
    type: 'updateSourceBank',
    sourceBankId: templateStarterShow().songs[0].sources[0].sourceBankId,
    patch: { preparedState: 'Guitar' },
  });
  const [song] = plan.songs;
  const entry = plan.rig.sourceBank.find(({ id }) => id === song.sources[0].sourceBankId);
  assert.equal(entry.preparedState, 'Guitar');
  // The rail's label is the Live track, untouched by the rename.
  assert.equal(entry.trackAlias, 'ARR-S1-Audio');
  assert.equal(songSourceName(song.sources[0], entry), 'Guitar');

  // A Source renamed ON PURPOSE keeps its own name and stops following the
  // card, which is T6's `renamed: true`. The lane follows that too.
  const deliberate = applyPlanCommand(plan, {
    type: 'renameSource',
    songId: song.id,
    source: song.sources[0].alias,
    alias: 'Rhythm',
  });
  assert.deepEqual(laneLabels(deliberate), ['Rhythm']);
});
