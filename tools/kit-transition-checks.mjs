// K6 (2026-09-15): the pure half of harness/live/kit-transition-probe.mjs — the
// two-Song plan whose transition recalls a kit, the stand-in drummer's notes,
// and the judge that reads printed Main.
//
// A kit change is heard when two prints taken inside the same Song look alike
// and prints taken across the transition do not. Peak alone cannot say it (two
// kits can peak the same), so each print is reduced to a loudness envelope
// (window peaks), and the judge compares envelope distances: within Song A,
// within Song B, and across.
import assert from 'node:assert/strict';
import { normalizePlan } from '../core/model/normalize.js';
import { validatePlan } from '../core/model/schema.js';
import { createStarterShow } from '../core/model/starter.js';

export const KIT_SOURCE_BANK_ID = 'source-midi-1';
export const KIT_TRACK = 'ARR-S1-MIDI';
export const KIT_SONGS = Object.freeze([
  Object.freeze({ id: 'kit-909', name: 'Kit 909', variation: 0 }),
  Object.freeze({ id: 'kit-808', name: 'Kit 808', variation: 1 }),
]);
// The negative control: the same two Songs, both on 909. Across the Continue
// must then print as alike as within a Song, or the transition itself (not the
// kit) is what the judge hears.
export const CONTROL_VARIATIONS = Object.freeze([0, 0]);
// The Selector Kit's sixteen pads receive notes 36–51 (the .adg stores 128 − note).
export const PAD_NOTES = Object.freeze(Array.from({ length: 16 }, (_, index) => ({
  // Boot 7 printed every take at full scale (1.0) at velocity 110.
  pitch: 36 + index, startTime: index * 0.25, duration: 0.2, velocity: 40,
})));
export const ENVELOPE_WINDOW_SECONDS = 0.01;

/** Two Songs on the kit's MIDI Source, each recalling its variation; wait between them. */
export function kitTransitionPlan({ variations = KIT_SONGS.map(({ variation }) => variation) } = {}) {
  const plan = createStarterShow();
  const template = plan.songs[0];
  plan.songs = KIT_SONGS.map(({ id, name }, index) => ({
    ...structuredClone(template),
    id,
    name,
    sources: [{ alias: 'Drums', type: 'midi', sourceBankId: KIT_SOURCE_BANK_ID, loops: [], variation: variations[index] }],
    parts: [{ id: `${id}-part`, name: 'Groove', bars: 4, actions: [] }],
    arrangement: [{ partId: `${id}-part`, repeats: 1 }],
    transition: { mode: 'wait' },
  }));
  // The runtime's prepare refuses a MIDI Source with an instrument and no
  // input, and the monitor rail offers only routed Sources (Series 2 ear).
  for (const entry of plan.rig.sourceBank) {
    Object.assign(entry, entry.type === 'midi'
      ? { captureInputRouting: 'All Ins', captureInputSubRouting: 'All Channels' }
      : { captureInputRouting: 'Ext. In', captureInputSubRouting: '1' });
  }
  // The harness prints Main itself (Series 2 ear, boot 9).
  delete plan.rig.showPrint;
  const normalized = normalizePlan(plan);
  const validation = validatePlan(normalized);
  assert.equal(validation.ok, true, JSON.stringify(validation.errors));
  return normalized;
}

/** Mean absolute difference of two envelopes over their common length, relative to their mean level. */
export function envelopeDistance(left, right) {
  const length = Math.min(left.length, right.length);
  if (length === 0) return Number.POSITIVE_INFINITY;
  let difference = 0;
  let level = 0;
  for (let index = 0; index < length; index += 1) {
    difference += Math.abs(left[index] - right[index]);
    level += (left[index] + right[index]) / 2;
  }
  return level === 0 ? 0 : difference / level;
}

/**
 * @param {{ a: { peak: number, envelope: number[] }[], b: { peak: number, envelope: number[] }[] }} prints
 *   two prints inside Song A (909) and two inside Song B (808)
 * @param {{ floor: number, separation?: number, minimumCross?: number }} limits
 */
export function judgeKitTransition(prints, { floor, separation = 2, minimumCross = 0.15 }) {
  const failures = [];
  const all = [...prints.a, ...prints.b];
  if (prints.a.length < 2 || prints.b.length < 2) failures.push('each Song needs two prints');
  const quiet = all.filter(({ peak }) => !(peak > floor));
  if (quiet.length) failures.push(`a print is at or below the floor ${floor}: ${quiet.map(({ peak }) => peak).join(', ')}`);
  const withinA = envelopeDistance(prints.a[0]?.envelope ?? [], prints.a[1]?.envelope ?? []);
  const withinB = envelopeDistance(prints.b[0]?.envelope ?? [], prints.b[1]?.envelope ?? []);
  const across = Math.min(
    envelopeDistance(prints.a[1]?.envelope ?? [], prints.b[0]?.envelope ?? []),
    envelopeDistance(prints.a[0]?.envelope ?? [], prints.b[1]?.envelope ?? []),
  );
  const within = Math.max(withinA, withinB);
  if (!(across > minimumCross)) failures.push(`the kits print alike across the transition (${across.toFixed(3)} ≤ ${minimumCross})`);
  if (!(across > separation * within)) {
    failures.push(`across (${across.toFixed(3)}) is not ${separation}× the within-Song distance (${within.toFixed(3)})`);
  }
  return { ok: failures.length === 0, failures, distances: { withinA, withinB, across } };
}
