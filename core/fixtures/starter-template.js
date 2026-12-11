import { planRigFromProfile } from '../model/migrate.js';
import { normalizePlan } from '../model/normalize.js';
import { STANDARD_RIG_PROFILE } from '../setup/rig-profile.js';

export const TEMPLATE_STARTER_SHOW_NAME = 'Starter Show';

/**
 * The show armed and persisted inside the blank starter template (F8c).
 * Open the template, press Start, and it plays: one song, a cue, one audio
 * capture window with a lead-in bar (so the countdown appears), the loop
 * returning, and a wait hold to finish. Audio only — the blank template
 * ships no instrument, so the MIDI Source Bank entries stay unprepared.
 */
export function templateStarterShow() {
  const rig = planRigFromProfile(STANDARD_RIG_PROFILE);
  Object.assign(rig.sourceBank.find(({ id }) => id === 'source-audio-1'), {
    captureInputRouting: 'Ext. In',
    captureInputSubRouting: '1',
  });
  return normalizePlan({
    schemaVersion: 2,
    name: TEMPLATE_STARTER_SHOW_NAME,
    rig,
    songs: [{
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
      assets: [],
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
              // 1 bar: forgiving for a first take — a 1-bar loop cannot
              // trail recorded silence (maintainer, 2026-09-01 smoke).
              durationBars: 1,
              source: 'Loop 1',
              loop: 'Take A',
            },
            // S3b: the take sounds where a PLAY block is placed; touching the
            // REC, it rolls straight into playback.
            {
              id: 'take-a-play', type: 'playLoop', bar: 3, durationBars: 2, source: 'Loop 1', loop: 'Take A',
            },
          ],
        },
        {
          id: 'listen',
          name: 'Listen',
          bars: 4,
          actions: [
            { id: 'cue-listen', type: 'cue', bar: 1, text: 'Your loop is playing — tap to continue' },
            {
              id: 'take-a-listen', type: 'playLoop', bar: 1, durationBars: 4, source: 'Loop 1', loop: 'Take A',
            },
          ],
        },
      ],
      arrangement: ['record', 'listen'],
      transition: { mode: 'wait' },
    }],
  });
}
