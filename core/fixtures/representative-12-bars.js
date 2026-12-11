import { planRigFromProfile } from '../model/migrate.js';
import { normalizePlan } from '../model/normalize.js';
import { STANDARD_RIG_PROFILE } from '../setup/rig-profile.js';

function representativeRig() {
  const rig = planRigFromProfile(STANDARD_RIG_PROFILE);
  rig.sourceBank = rig.sourceBank.map((entry) => ({
    ...entry,
    captureInputRouting: entry.type === 'audio' ? 'Ext. In' : 'All Ins',
    captureInputSubRouting: entry.type === 'audio' ? '1' : 'All Channels',
  }));
  return rig;
}

/** The finite 12-bar song used by compiler, runtime, and Live acceptance. */
export function representativeFixedPoolShow({
  bpm = 120,
} = {}) {
  return normalizePlan({
    schemaVersion: 2,
    name: 'Representative Fixed-Pool Show',
    rig: representativeRig(),
    songs: [{
      id: 'twelve-bars',
      name: 'Twelve Bars',
      bpm,
      timeSig: { num: 4, den: 4 },
      captureMetronome: 'allRecords',
      sources: [
        {
          alias: 'Bass',
          type: 'midi',
          sourceBankId: 'source-midi-1',
          loops: ['Bass A'],
        },
        {
          alias: 'Guitar',
          type: 'audio',
          sourceBankId: 'source-audio-1',
          loops: ['Guitar A', 'Guitar B'],
        },
        {
          alias: 'Synth',
          type: 'midi',
          sourceBankId: 'source-midi-2',
          loops: ['Synth A'],
        },
      ],
      assets: [{
        alias: 'Drums',
        kind: 'clip',
        quantization: 'bar',
        laneId: 'asset-audio-1',
        slot: 0,
        preparedId: 'asset-audio-1:0',
        label: 'Drums',
      }],
      // S3b: blocks only. A take sounds where a PLAY block is placed; a block
      // touching the next of the same thing joins (REC then PLAY hands off).
      parts: [
        {
          id: 'build',
          name: 'Build',
          bars: 4,
          actions: [
            { id: 'drums', type: 'launchClip', bar: 1, durationBars: 4, asset: 'Drums' },
            { id: 'bass-a', type: 'recordLoop', bar: 2, durationBars: 1, source: 'Bass', loop: 'Bass A' },
            { id: 'bass-a-play', type: 'playLoop', bar: 3, durationBars: 2, source: 'Bass', loop: 'Bass A' },
            { id: 'guitar-a', type: 'recordLoop', bar: 3, durationBars: 1, source: 'Guitar', loop: 'Guitar A' },
            { id: 'guitar-a-play', type: 'playLoop', bar: 4, durationBars: 1, source: 'Guitar', loop: 'Guitar A' },
            { id: 'synth-a', type: 'recordLoop', bar: 4, durationBars: 1, source: 'Synth', loop: 'Synth A' },
          ],
        },
        {
          id: 'open-space',
          name: 'Open Space',
          bars: 4,
          actions: [
            { id: 'drums-open', type: 'launchClip', bar: 1, durationBars: 4, asset: 'Drums' },
            { id: 'synth-a-play', type: 'playLoop', bar: 1, durationBars: 4, source: 'Synth', loop: 'Synth A' },
            { id: 'guitar-a-carry', type: 'playLoop', bar: 1, durationBars: 1, source: 'Guitar', loop: 'Guitar A' },
            { id: 'guitar-monitor', type: 'monitorOn', bar: 1, durationBars: 3, source: 'Guitar' },
            { id: 'guitar-b', type: 'recordLoop', bar: 2, durationBars: 2, source: 'Guitar', loop: 'Guitar B' },
          ],
        },
        {
          id: 'return',
          name: 'Return',
          bars: 4,
          actions: [
            { id: 'drums-return', type: 'launchClip', bar: 1, durationBars: 4, asset: 'Drums' },
            { id: 'synth-a-return', type: 'playLoop', bar: 1, durationBars: 4, source: 'Synth', loop: 'Synth A' },
            { id: 'guitar-a-return', type: 'playLoop', bar: 1, durationBars: 4, source: 'Guitar', loop: 'Guitar A' },
            { id: 'bass-return', type: 'playLoop', bar: 1, durationBars: 4, source: 'Bass', loop: 'Bass A' },
            {
              id: 'fade', type: 'rampParam', bar: 3, durationBars: 2, target: 'Song Volume', from: 1, to: 0, row: 0,
            },
          ],
        },
      ],
      arrangement: ['build', 'open-space', 'return'],
      transition: { mode: 'wait' },
    }],
  });
}

// Series OD (2026-09-30): one Song with an OVERDUB on a MIDI loop beside a
// second MIDI loop that only plays, for the engine's window tests and the
// editor's chip tests. Bass: REC bars 1–2, PLAY 3–4, OVERDUB 5–6, PLAY 7–8.
// Keys: REC bar 3, PLAY 5–8 (never overdubbed, so its lane must stay clean
// through the Bass window; a REC keeps a bar clear of an OVERDUB either side).
// Click mode leadIn: the OVERDUB's lead-in bar shows on the Click row.
// `joined`: the OVERDUB starts on the bar the REC ends (legal since
// 2026-10-01, overdub-join-probe); the Keys REC moves clear of the window.
// `stacked`: The maintainer's layout of 2026-10-01 night — a one-bar REC and three
// DUBs back to back, then PLAY (the Keys REC sits after the window).
export function overdubShow({ bpm = 120, joined = false, stacked = false } = {}) {
  return normalizePlan({
    schemaVersion: 2,
    name: 'Overdub Show',
    rig: representativeRig(),
    songs: [{
      id: 'overdub-song',
      name: 'Overdub Song',
      bpm,
      timeSig: { num: 4, den: 4 },
      captureMetronome: 'leadIn',
      sources: [
        { alias: 'Bass', type: 'midi', sourceBankId: 'source-midi-1', loops: ['Bass A'] },
        { alias: 'Keys', type: 'midi', sourceBankId: 'source-midi-2', loops: ['Keys A'] },
      ],
      assets: [],
      parts: [{
        id: 'jam',
        name: 'Jam',
        bars: 8,
        actions: stacked ? [
          { id: 'bass-a', type: 'recordLoop', bar: 1, durationBars: 1, source: 'Bass', loop: 'Bass A' },
          { id: 'bass-a-overdub', type: 'overdubLoop', bar: 2, durationBars: 1, source: 'Bass', loop: 'Bass A' },
          { id: 'bass-a-overdub-2', type: 'overdubLoop', bar: 3, durationBars: 1, source: 'Bass', loop: 'Bass A' },
          { id: 'bass-a-overdub-3', type: 'overdubLoop', bar: 4, durationBars: 1, source: 'Bass', loop: 'Bass A' },
          { id: 'bass-a-play', type: 'playLoop', bar: 5, durationBars: 4, source: 'Bass', loop: 'Bass A' },
          { id: 'keys-a', type: 'recordLoop', bar: 6, durationBars: 1, source: 'Keys', loop: 'Keys A' },
          { id: 'keys-a-play', type: 'playLoop', bar: 7, durationBars: 2, source: 'Keys', loop: 'Keys A' },
        ] : joined ? [
          { id: 'bass-a', type: 'recordLoop', bar: 1, durationBars: 2, source: 'Bass', loop: 'Bass A' },
          { id: 'bass-a-overdub', type: 'overdubLoop', bar: 3, durationBars: 2, source: 'Bass', loop: 'Bass A' },
          { id: 'bass-a-play', type: 'playLoop', bar: 5, durationBars: 4, source: 'Bass', loop: 'Bass A' },
          { id: 'keys-a', type: 'recordLoop', bar: 6, durationBars: 1, source: 'Keys', loop: 'Keys A' },
          { id: 'keys-a-play', type: 'playLoop', bar: 7, durationBars: 2, source: 'Keys', loop: 'Keys A' },
        ] : [
          { id: 'bass-a', type: 'recordLoop', bar: 1, durationBars: 2, source: 'Bass', loop: 'Bass A' },
          { id: 'bass-a-play', type: 'playLoop', bar: 3, durationBars: 2, source: 'Bass', loop: 'Bass A' },
          { id: 'bass-a-overdub', type: 'overdubLoop', bar: 5, durationBars: 2, source: 'Bass', loop: 'Bass A' },
          { id: 'bass-a-play-2', type: 'playLoop', bar: 7, durationBars: 2, source: 'Bass', loop: 'Bass A' },
          { id: 'keys-a', type: 'recordLoop', bar: 3, durationBars: 1, source: 'Keys', loop: 'Keys A' },
          { id: 'keys-a-play', type: 'playLoop', bar: 5, durationBars: 4, source: 'Keys', loop: 'Keys A' },
        ],
      }],
      arrangement: ['jam'],
      transition: { mode: 'wait' },
    }],
  });
}
