import { planRigFromProfile } from '../model/migrate.js';
import { normalizePlan } from '../model/normalize.js';
import { STANDARD_RIG_PROFILE } from '../setup/rig-profile.js';

/**
 * The Demo's former Song 2 ("Add Keys"), kept as a test fixture when the Demo
 * became vamp + blues (2026-12-11): an audio capture followed immediately by
 * a MIDI capture, the source-to-source handoff H8 pinned (2026-09-08).
 */
export function sourceHandoffShow() {
  const rig = planRigFromProfile(STANDARD_RIG_PROFILE);
  Object.assign(rig.sourceBank.find(({ id }) => id === 'source-audio-1'), {
    captureInputRouting: 'Ext. In',
    captureInputSubRouting: '1',
  });
  Object.assign(rig.sourceBank.find(({ id }) => id === 'source-midi-1'), {
    captureInputRouting: 'All Ins',
  });
  return normalizePlan({
    schemaVersion: 2,
    name: 'Source Handoff Show',
    rig,
    songs: [
      {
        // The maintainer 2026-09-01: Song 2 is a TWO-capture song — audio loop record
        // followed immediately by a keys record — exercising the
        // source-to-source handoff (HUD Up Next notice between consecutive
        // record windows of different types; Push focus later).
        id: 'add-keys',
        name: 'Add Keys',
        bpm: 110,
        timeSig: { num: 4, den: 4 },
        captureMetronome: 'firstRecord',
        sources: [
          {
            alias: 'Guitar',
            type: 'audio',
            sourceBankId: 'source-audio-1',
            loops: ['Guitar A'],
          },
          {
            alias: 'Keys',
            type: 'midi',
            sourceBankId: 'source-midi-1',
            loops: ['Keys A'],
          },
        ],
        assets: [],
        parts: [
          {
            id: 'guitar-record',
            name: 'Guitar Record',
            bars: 4,
            actions: [
              { id: 'cue-guitar', type: 'cue', bar: 1, text: 'Play — recording starts at bar 2' },
              {
                id: 'guitar-a',
                type: 'recordLoop',
                bar: 2,
                durationBars: 2,
                source: 'Guitar',
                loop: 'Guitar A',
              },
              {
                id: 'guitar-a-play', type: 'playLoop', bar: 4, durationBars: 1, source: 'Guitar', loop: 'Guitar A',
              },
            ],
          },
          {
            id: 'keys-record',
            name: 'Keys Record',
            bars: 4,
            actions: [
              {
                id: 'cue-keys',
                type: 'cue',
                bar: 1,
                text: 'Switch to keys — recording starts at bar 2',
              },
              {
                id: 'keys-a',
                type: 'recordLoop',
                bar: 2,
                durationBars: 2,
                source: 'Keys',
                loop: 'Keys A',
              },
              {
                id: 'guitar-a-under-keys', type: 'playLoop', bar: 1, durationBars: 4, source: 'Guitar', loop: 'Guitar A',
              },
              {
                id: 'keys-a-play', type: 'playLoop', bar: 4, durationBars: 1, source: 'Keys', loop: 'Keys A',
              },
            ],
          },
          {
            id: 'together',
            name: 'Together',
            bars: 4,
            actions: [
              {
                id: 'cue-together',
                type: 'cue',
                bar: 1,
                text: 'Guitar and keys together — the show ends by itself',
              },
              {
                id: 'guitar-a-together', type: 'playLoop', bar: 1, durationBars: 4, source: 'Guitar', loop: 'Guitar A',
              },
              {
                id: 'keys-a-together', type: 'playLoop', bar: 1, durationBars: 4, source: 'Keys', loop: 'Keys A',
              },
            ],
          },
        ],
        arrangement: ['guitar-record', 'keys-record', 'together'],
        transition: { mode: 'auto' },
      },
    ],
  });
}
