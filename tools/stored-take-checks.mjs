// KR fix (2026-09-15): the pure half of harness/live/stored-take-probe.mjs —
// the one-Song plan whose REC has no touching PLAY, the stand-in player's
// notes, and the judge that reads printed Main and the polled take slot.
//
// The maintainer at the rig: REC in bar 1, PLAY in bar 3, and the take played on through
// bar 2. The compiler now stops a stored take at its end. Two things only Live
// can answer: a stop queued while the clip still records lets the take finish
// its whole bar (its last beat is kept), and the slot does not play in bar 2.
import assert from 'node:assert/strict';
import { normalizePlan } from '../core/model/normalize.js';
import { validatePlan } from '../core/model/schema.js';
import { createStarterShow } from '../core/model/starter.js';

export const TAKE_SOURCE_BANK_ID = 'source-midi-1';
export const TAKE_SOURCE_TRACK = 'ARR-S1-MIDI';
export const TAKE_SOURCE = 'Keys';
export const TAKE_LOOP = 'Keys Loop 1';
export const TAKE_SONG_ID = 'stored-take';
// One hit on every beat, so each beat window of a print says whether the take
// sounded there, and the take's last beat is its own window.
export const BEAT_NOTES = Object.freeze([0, 1, 2, 3].map((beat) => Object.freeze({
  pitch: 60, startTime: beat, duration: 0.25, velocity: 100,
})));

// The take sits at bar 3 so the stand-in player, launched bar-quantized once
// the Song runs, is already playing when the take begins.
export const TAKE_BAR = 3;

/** REC bar 3, nothing in bar 4, PLAY bar 5, nothing in bar 6. */
export function storedTakePlan() {
  const plan = createStarterShow();
  const template = plan.songs[0];
  plan.songs = [{
    ...structuredClone(template),
    id: TAKE_SONG_ID,
    name: 'Stored take',
    bpm: 120,
    timeSig: { num: 4, den: 4 },
    captureMetronome: 'off',
    sources: [{ alias: TAKE_SOURCE, type: 'midi', sourceBankId: TAKE_SOURCE_BANK_ID, loops: [TAKE_LOOP] }],
    assets: [],
    parts: [{
      id: 'take', name: 'Take', bars: 6, actions: [
        { id: 'rec', type: 'recordLoop', bar: TAKE_BAR, durationBars: 1, source: TAKE_SOURCE, loop: TAKE_LOOP },
        { id: 'play', type: 'playLoop', bar: TAKE_BAR + 2, durationBars: 1, source: TAKE_SOURCE, loop: TAKE_LOOP },
      ],
    }],
    arrangement: [{ partId: 'take', repeats: 1 }],
    transition: { mode: 'wait' },
  }];
  for (const entry of plan.rig.sourceBank) {
    Object.assign(entry, entry.type === 'midi'
      ? { captureInputRouting: 'All Ins', captureInputSubRouting: 'All Channels' }
      : { captureInputRouting: 'Ext. In', captureInputSubRouting: '1' });
  }
  delete plan.rig.showPrint;
  const normalized = normalizePlan(plan);
  const validation = validatePlan(normalized);
  assert.equal(validation.ok, true, JSON.stringify(validation.errors));
  return normalized;
}

/**
 * @param {{ lengthBeats: number, beatPeaks: number[], polls: { beat: number, isPlaying: boolean, isRecording: boolean }[], takeEndBeat: number }} observed
 *   beatPeaks: printed Main from the take's end, one peak per beat (the three bars after the take)
 * @param {{ floor: number }} limits
 */
export function judgeStoredTake({ lengthBeats, beatPeaks, polls, takeEndBeat }, { floor }) {
  const failures = [];
  if (lengthBeats !== 4) failures.push(`the take is ${lengthBeats} beats, not one bar`);
  if (beatPeaks.length < 12) failures.push(`the print holds ${beatPeaks.length} beats, not 12`);
  // The bar after the take is `bar2` here (the maintainer's bar 2); its first beat
  // carries the capture input's half-beat close clearance.
  const bar2 = beatPeaks.slice(1, 4);
  const bar3 = beatPeaks.slice(4, 8);
  const bar4 = beatPeaks.slice(9, 12);
  if (bar2.some((peak) => peak > floor)) failures.push(`bar 2 sounds after its first beat: ${bar2.join(', ')}`);
  if (bar3.some((peak) => !(peak > floor))) failures.push(`bar 3 misses a beat of the take: ${bar3.join(', ')}`);
  if (bar4.some((peak) => peak > floor)) failures.push(`bar 4 sounds after its first beat: ${bar4.join(', ')}`);
  const playedInBar2 = polls.filter(({ beat, isPlaying }) => (
    isPlaying && beat > takeEndBeat + 0.25 && beat < takeEndBeat + 3.75
  ));
  if (playedInBar2.length) failures.push(`the take slot played in bar 2 at beats ${playedInBar2.map(({ beat }) => beat.toFixed(2)).join(', ')}`);
  return { ok: failures.length === 0, failures, bars: { bar2, bar3, bar4 } };
}
