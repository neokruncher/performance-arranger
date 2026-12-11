// Series TV (maintainer, 2026-09-19): a transposed PLAY plays a copy of the take,
// built once after the capture, shifted by semitones or by scale degrees in
// the key in force. This is the one place the arithmetic lives — the engine
// runs it over the base clip's notes and hands the result to the adapter;
// the bridge never transposes. Notes are the shape the bridge reads:
// `{ pitch, start, duration, velocity, mute }`; only `pitch` changes.
import { keyLabel, rootNoteIndex, scaleIntervals } from './key.js';
import { TRANSPOSE_RANGE, TRANSPOSE_UNITS } from './types.js';

const TRANSPOSE_FIELDS = new Set(['unit', 'amount']);
const MIDI_PITCH_MIN = 0;
const MIDI_PITCH_MAX = 127;

/**
 * What is wrong with a transpose, as `{ field, code }` entries; empty when
 * nothing. Decision 3: an integer in −12..12, never 0.
 * @param {unknown} transpose
 */
export function validateTranspose(transpose) {
  if (!transpose || typeof transpose !== 'object' || Array.isArray(transpose)) {
    return [{ field: 'transpose', code: 'transpose.object' }];
  }
  const issues = [];
  if (!TRANSPOSE_UNITS.includes(transpose.unit)) issues.push({ field: 'unit', code: 'transpose.unit' });
  const { amount } = transpose;
  if (!Number.isInteger(amount) || amount === 0 || Math.abs(amount) > TRANSPOSE_RANGE) {
    issues.push({ field: 'amount', code: 'transpose.amount' });
  }
  for (const field of Object.keys(transpose)) {
    if (!TRANSPOSE_FIELDS.has(field)) issues.push({ field, code: 'transpose.field' });
  }
  return issues;
}

function signed(amount) {
  return `${amount > 0 ? '+' : ''}${amount}`;
}

/** `+7` or `+4°`; '' for no transpose. The chip and the clip name carry it. */
export function transposeLabel(transpose) {
  if (!transpose) return '';
  return `${signed(transpose.amount)}${transpose.unit === 'degrees' ? '°' : ''}`;
}

/**
 * Decision 5: one variant per distinct (unit, amount, effective key). Semitones
 * ignore the key; degrees are a different variant in a different key.
 */
export function variantKey(transpose, key) {
  const base = `${transpose.unit}${signed(transpose.amount)}`;
  return transpose.unit === 'degrees' ? `${base}@${keyLabel(key)}` : base;
}

/** Decision 7: `Bass A +7`, `Bass A +4°`. */
export function variantName(loop, transpose) {
  return `${loop} ${transposeLabel(transpose)}`;
}

function degreeShift(intervals, root, amount) {
  const count = intervals.length;
  return (pitch) => {
    const relative = (((pitch - root) % 12) + 12) % 12;
    // Decision 9: the nearest scale note at or below the pitch; its offset from
    // that note is kept. Interval 0 is in every scale, so one always exists.
    let index = 0;
    for (let candidate = 0; candidate < count; candidate += 1) {
      if (intervals[candidate] <= relative) index = candidate;
    }
    const offset = relative - intervals[index];
    const target = index + amount;
    const octaves = Math.floor(target / count);
    const targetIndex = ((target % count) + count) % count;
    return pitch + octaves * 12 + (intervals[targetIndex] - intervals[index]);
  };
}

/**
 * The take's notes shifted for one variant. Notes that leave 0..127 are
 * dropped and counted (decision 3).
 * @param {Array<{pitch:number}>} notes
 * @param {{unit:'semitones'|'degrees', amount:number}} transpose
 * @param {{root:string, scale:string}} [key] required for degrees
 * @returns {{ notes: object[], dropped: number }}
 */
export function transposeNotes(notes, transpose, key) {
  const faults = validateTranspose(transpose);
  if (faults.length) throw new Error(`transpose ${faults[0].field} is invalid (${faults[0].code})`);
  let shift;
  if (transpose.unit === 'semitones') {
    shift = (pitch) => pitch + transpose.amount;
  } else {
    const root = rootNoteIndex(key?.root);
    if (root < 0) throw new Error('a transpose in degrees needs a key in force');
    const intervals = scaleIntervals(key.scale);
    if (!intervals) throw new Error(`no scale pattern for ${key.scale}`);
    shift = degreeShift(intervals, root, transpose.amount);
  }
  const kept = [];
  let dropped = 0;
  for (const note of notes) {
    const pitch = shift(note.pitch);
    if (pitch < MIDI_PITCH_MIN || pitch > MIDI_PITCH_MAX) {
      dropped += 1;
      continue;
    }
    kept.push({ ...note, pitch });
  }
  return { notes: kept, dropped };
}
