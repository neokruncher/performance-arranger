import { planRigFromProfile } from '../model/migrate.js';
import { normalizePlan } from '../model/normalize.js';
import { STANDARD_RIG_PROFILE, STANDARD_RIG_TRACK_ALIASES } from '../setup/rig-profile.js';

export const TEMPLATE_DEMO_SHOW_NAME = 'Demo Show';

/** The one prerecorded clip the Demo Set ships (fired in both songs). */
export const DEMO_ASSET_ALIAS = 'Groove';
export const DEMO_ASSET_LABEL = 'Demo Groove';
export const DEMO_ASSET_LANE_ID = 'asset-audio-1';
export const DEMO_ASSET_SLOT = 0;
export const DEMO_ASSET_TRACK = STANDARD_RIG_TRACK_ALIASES[DEMO_ASSET_LANE_ID];
export const DEMO_ASSET_SAMPLE = 'arranger-demo-groove.wav';

/** The Drift-equipped first MIDI Source Bank entry the demo captures on. */
export const DEMO_MIDI_SOURCE_ID = 'source-midi-1';
export const DEMO_MIDI_SOURCE_TRACK = STANDARD_RIG_TRACK_ALIASES[DEMO_MIDI_SOURCE_ID];
export const DEMO_INSTRUMENT_NAME = 'Drift';

/** The Demo's band (maintainer, 2026-12-11): keys and bass on Drift, drums on a Drum Rack, guitar on audio 1. */
export const DEMO_BASS_SOURCE_ID = 'source-midi-2';
export const DEMO_BASS_SOURCE_TRACK = STANDARD_RIG_TRACK_ALIASES[DEMO_BASS_SOURCE_ID];
export const DEMO_DRUMS_SOURCE_ID = 'source-midi-3';
export const DEMO_DRUMS_SOURCE_TRACK = STANDARD_RIG_TRACK_ALIASES[DEMO_DRUMS_SOURCE_ID];
export const DEMO_DRUMS_INSTRUMENT_NAME = 'Drum Rack';
export const DEMO_GUITAR_SOURCE_ID = 'source-audio-1';

/**
 * The factory sound on each of the Demo's MIDI Sources: where Live's browser
 * keeps it (`root` and the `trail` of names under it) and the element the
 * saved Set holds for it. All three ship in Live's Core Library.
 */
export const DEMO_INSTRUMENTS = Object.freeze([
  Object.freeze({
    role: 'Keys', track: DEMO_MIDI_SOURCE_TRACK, root: 'instruments',
    trail: Object.freeze(['Drift', 'Piano & Keys', 'Synth Piano']), element: 'Drift',
  }),
  Object.freeze({
    role: 'Bass', track: DEMO_BASS_SOURCE_TRACK, root: 'instruments',
    trail: Object.freeze(['Drift', 'Bass', 'Deep Bass']), element: 'Drift',
  }),
  Object.freeze({
    role: 'Drums', track: DEMO_DRUMS_SOURCE_TRACK, root: 'drums',
    trail: Object.freeze(['Gen Purpose Kit']), element: 'DrumGroupDevice',
  }),
]);

const play = (id, source, loop, bar, durationBars, semitones = 0) => ({
  id, type: 'playLoop', bar, durationBars, source, loop,
  ...(semitones ? { transpose: { unit: 'semitones', amount: semitones } } : {}),
});
const rec = (id, source, loop, bar, durationBars) => ({
  id, type: 'recordLoop', bar, durationBars, source, loop,
});
const cue = (id, bar, text) => ({ id, type: 'cue', bar, text });

function demoBand({ guitarLoops = [], lead = false } = {}) {
  return [
    // `renamed`: the lanes read Drums, Bass and Keys, not the names of the
    // sounds loaded on their Inputs (core/model/source-name.js).
    { alias: 'Drums', type: 'midi', sourceBankId: DEMO_DRUMS_SOURCE_ID, loops: ['Drums A'], renamed: true },
    { alias: 'Bass', type: 'midi', sourceBankId: DEMO_BASS_SOURCE_ID, loops: ['Bass A'], renamed: true },
    { alias: 'Keys', type: 'midi', sourceBankId: DEMO_MIDI_SOURCE_ID, loops: ['Keys A'], renamed: true },
    { alias: 'Guitar', type: 'audio', sourceBankId: DEMO_GUITAR_SOURCE_ID, loops: guitarLoops },
    ...(lead ? [{ alias: 'Guitar Solo', type: 'audio', sourceBankId: DEMO_GUITAR_SOURCE_ID, loops: [] }] : []),
  ];
}

/**
 * Song 2 (maintainer, 2026-12-11): a ii-V vamp in C, Dm7 | G7. The drums record
 * straight after the count-in (his rule: the first loop needs no gap, later
 * ones need at least a bar to pick up the next instrument); bass and keys each
 * record two bars at bar 3 of their Part. Guitar solos live at the end.
 */
function twoFiveVamp() {
  const layer = (suffix, bars) => [
    play(`vamp-drums-${suffix}`, 'Drums', 'Drums A', 1, bars),
  ];
  return {
    id: 'two-five-vamp',
    name: 'Two-Five Vamp',
    bpm: 96,
    timeSig: { num: 4, den: 4 },
    key: { root: 'C', scale: 'Major' },
    captureMetronome: 'firstRecord',
    sources: demoBand(),
    assets: [],
    parts: [
      {
        id: 'vamp-drums',
        name: 'Drums',
        bars: 2,
        actions: [
          cue('vamp-cue-drums', 1, 'Drums — two bars, recording now'),
          rec('vamp-drums-a', 'Drums', 'Drums A', 1, 2),
        ],
      },
      {
        id: 'vamp-bass',
        name: 'Bass',
        bars: 4,
        actions: [
          cue('vamp-cue-bass', 1, 'Bass — Dm7 then G7, recording starts at bar 3'),
          ...layer('bass', 4),
          rec('vamp-bass-a', 'Bass', 'Bass A', 3, 2),
        ],
      },
      {
        id: 'vamp-keys',
        name: 'Keys',
        bars: 4,
        actions: [
          cue('vamp-cue-keys', 1, 'Keys — Dm7 then G7, recording starts at bar 3'),
          ...layer('keys', 4),
          play('vamp-bass-keys', 'Bass', 'Bass A', 1, 4),
          rec('vamp-keys-a', 'Keys', 'Keys A', 3, 2),
        ],
      },
      {
        id: 'vamp-solo',
        name: 'Solo',
        bars: 8,
        actions: [
          cue('vamp-cue-solo', 1, 'Guitar solo — your input is live'),
          ...layer('solo', 8),
          play('vamp-bass-solo', 'Bass', 'Bass A', 1, 8),
          play('vamp-keys-solo', 'Keys', 'Keys A', 1, 8),
          { id: 'vamp-guitar-live', type: 'monitorOn', bar: 1, durationBars: 8, source: 'Guitar' },
        ],
      },
    ],
    arrangement: ['vamp-drums', 'vamp-bass', 'vamp-keys', 'vamp-solo'],
    transition: { mode: 'wait' },
  };
}

/** The twelve bars as [first bar, bars, semitones above the I chord]. */
export const BLUES_FORM = Object.freeze([
  [1, 4, 0], [5, 2, 5], [7, 2, 0], [9, 1, 7], [10, 1, 5], [11, 2, 0],
]);
const BLUES_GUITAR_TAKE = Object.freeze({ 0: 'Guitar A', 5: 'Guitar D', 7: 'Guitar E' });

/**
 * Song 3 (maintainer, 2026-12-11): a twelve-bar blues in A. Drums, bass and keys are
 * one-bar takes recorded on the A chord; the bass and keys PLAYs are transposed
 * through the form (+5 for D, +7 for E), which is the point of the Song. An
 * audio take cannot be transposed, so the guitar records one bar on each chord
 * as the first chorus reaches it, and the solo is a second lane, live, over
 * the later choruses ("recorded for each section so can do chords and the solo
 * is additional").
 */
function twelveBarBlues() {
  const form = (suffix, source, loop) => BLUES_FORM.map(([bar, bars, semitones]) => (
    play(`blues-${source.toLowerCase()}-${suffix}-${bar}`, source, loop, bar, bars, semitones)
  ));
  const rhythm = (suffix) => [
    play(`blues-drums-${suffix}`, 'Drums', 'Drums A', 1, 12),
    ...form(suffix, 'Bass', 'Bass A'),
    ...form(suffix, 'Keys', 'Keys A'),
  ];
  return {
    id: 'twelve-bar-blues',
    name: 'Twelve-Bar Blues',
    bpm: 110,
    timeSig: { num: 4, den: 4 },
    key: { root: 'A', scale: 'Mixolydian' },
    captureMetronome: 'firstRecord',
    sources: demoBand({ guitarLoops: ['Guitar A', 'Guitar D', 'Guitar E'], lead: true }),
    assets: [],
    parts: [
      {
        id: 'blues-build',
        name: 'Build',
        bars: 8,
        actions: [
          cue('blues-cue-drums', 1, 'Drums — one bar, recording now'),
          rec('blues-drums-a', 'Drums', 'Drums A', 1, 1),
          play('blues-drums-build', 'Drums', 'Drums A', 2, 7),
          cue('blues-cue-bass', 2, 'Bass — one bar on A, recording at bar 4'),
          rec('blues-bass-a', 'Bass', 'Bass A', 4, 1),
          play('blues-bass-build', 'Bass', 'Bass A', 5, 4),
          cue('blues-cue-keys', 5, 'Keys — one bar on A, recording at bar 7'),
          rec('blues-keys-a', 'Keys', 'Keys A', 7, 1),
          play('blues-keys-build', 'Keys', 'Keys A', 8, 1),
        ],
      },
      {
        id: 'blues-chorus-1',
        name: 'Chorus 1',
        bars: 12,
        actions: [
          ...rhythm('c1'),
          cue('blues-cue-guitar-a', 1, 'Guitar — A chord, recording at bar 2'),
          rec('blues-guitar-a', 'Guitar', 'Guitar A', 2, 1),
          play('blues-guitar-c1-3', 'Guitar', 'Guitar A', 3, 2),
          cue('blues-cue-guitar-d', 3, 'Guitar — D chord, recording at bar 5'),
          rec('blues-guitar-d', 'Guitar', 'Guitar D', 5, 1),
          play('blues-guitar-c1-6', 'Guitar', 'Guitar D', 6, 1),
          play('blues-guitar-c1-7', 'Guitar', 'Guitar A', 7, 2),
          cue('blues-cue-guitar-e', 7, 'Guitar — E chord, recording at bar 9'),
          rec('blues-guitar-e', 'Guitar', 'Guitar E', 9, 1),
          play('blues-guitar-c1-10', 'Guitar', 'Guitar D', 10, 1),
          play('blues-guitar-c1-11', 'Guitar', 'Guitar A', 11, 2),
        ],
      },
      {
        id: 'blues-chorus',
        name: 'Chorus',
        bars: 12,
        actions: [
          ...rhythm('c'),
          ...BLUES_FORM.map(([bar, bars, semitones]) => (
            play(`blues-guitar-c-${bar}`, 'Guitar', BLUES_GUITAR_TAKE[semitones], bar, bars)
          )),
          cue('blues-cue-solo', 1, 'Guitar solo — your chords keep playing'),
          { id: 'blues-guitar-live', type: 'monitorOn', bar: 1, durationBars: 12, source: 'Guitar Solo' },
        ],
      },
      {
        id: 'blues-ending',
        name: 'Ending',
        bars: 2,
        actions: [
          cue('blues-cue-end', 1, 'Last two bars on A'),
          play('blues-drums-end', 'Drums', 'Drums A', 1, 2),
          play('blues-bass-end', 'Bass', 'Bass A', 1, 2),
          play('blues-keys-end', 'Keys', 'Keys A', 1, 2),
          play('blues-guitar-end', 'Guitar', 'Guitar A', 1, 2),
        ],
      },
    ],
    arrangement: [
      'blues-build', 'blues-chorus-1', { partId: 'blues-chorus', repeats: 2 }, 'blues-ending',
    ],
    transition: { mode: 'auto' },
  };
}

function demoAsset() {
  // No fileIdentity: the Demo Set travels between machines, so the binding
  // pins lane/slot/label only and preflight verifies clip presence, keeping
  // the reference portable (an absolute authoring path would go stale).
  return {
    alias: DEMO_ASSET_ALIAS,
    kind: 'clip',
    quantization: 'bar',
    preparedId: `${DEMO_ASSET_LANE_ID}:${DEMO_ASSET_SLOT}`,
    laneId: DEMO_ASSET_LANE_ID,
    slot: DEMO_ASSET_SLOT,
    label: DEMO_ASSET_LABEL,
  };
}

/**
 * The show armed and persisted inside the Demo template (F8d), built on the
 * blank starter template with Drift inserted on the first MIDI source and one
 * prepared groove clip on the first Asset lane. Two short 4/4 songs at modest
 * tempos demo every control in about three minutes:
 *
 * - Song 1 "First Loop": audio-only — one capture window on Ext. In (with a
 *   lead-in bar so the countdown appears), one Clip start, then a wait hold.
 * - Song 2 "Two-Five Vamp" and Song 3 "Twelve-Bar Blues" (maintainer, 2026-12-11):
 *   drums, bass and keys recorded as MIDI loops and guitar on the audio input;
 *   see `twoFiveVamp` and `twelveBarBlues`. The former Song 2 ("Add Keys") is
 *   `core/fixtures/source-handoff.js`, kept for the handoff test.
 */
export function templateDemoShow() {
  const rig = planRigFromProfile(STANDARD_RIG_PROFILE);
  Object.assign(rig.sourceBank.find(({ id }) => id === 'source-audio-1'), {
    captureInputRouting: 'Ext. In',
    captureInputSubRouting: '1',
  });
  // `deviceName` is what the runtime's bank read writes for the sound it finds
  // on the track (runtime-main, KR walk); the Demo Set ships with these loaded.
  for (const { track, trail } of DEMO_INSTRUMENTS) {
    Object.assign(rig.sourceBank.find((entry) => entry.trackAlias === track), {
      captureInputRouting: 'All Ins',
      deviceName: trail.at(-1),
    });
  }
  return normalizePlan({
    schemaVersion: 2,
    name: TEMPLATE_DEMO_SHOW_NAME,
    rig,
    songs: [
      {
        id: 'first-loop',
        name: 'First Loop',
        bpm: 100,
        timeSig: { num: 4, den: 4 },
        captureMetronome: 'firstRecord',
        sources: [{
          alias: 'Loop 1',
          type: 'audio',
          sourceBankId: 'source-audio-1',
          loops: ['Take A'],
        }],
        assets: [demoAsset()],
        parts: [
          {
            id: 'record',
            name: 'Record',
            bars: 4,
            actions: [
              { id: 'cue-play', type: 'cue', bar: 1, text: 'Play — recording starts at bar 2' },
              {
                id: 'take-a',
                type: 'recordLoop',
                bar: 2,
                durationBars: 2,
                source: 'Loop 1',
                loop: 'Take A',
              },
              // S3b: the take sounds where a PLAY block is placed; touching
              // the REC, it rolls straight into playback.
              {
                id: 'take-a-play', type: 'playLoop', bar: 4, durationBars: 1, source: 'Loop 1', loop: 'Take A',
              },
            ],
          },
          {
            id: 'groove',
            name: 'Groove',
            bars: 4,
            actions: [
              { id: 'cue-groove', type: 'cue', bar: 1, text: 'Clip start — the groove joins your loop' },
              { id: 'fire-groove', type: 'launchClip', bar: 1, durationBars: 4, asset: DEMO_ASSET_ALIAS },
              {
                id: 'take-a-groove', type: 'playLoop', bar: 1, durationBars: 4, source: 'Loop 1', loop: 'Take A',
              },
            ],
          },
        ],
        arrangement: ['record', 'groove'],
        transition: { mode: 'wait' },
      },
      twoFiveVamp(),
      twelveBarBlues(),
    ],
  });
}
