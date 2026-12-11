import assert from 'node:assert/strict';
import test from 'node:test';
import { transposeLabel, transposeNotes, variantKey, variantName, validateTranspose } from './transpose.js';

const note = (pitch, start = 0) => ({ pitch, start, duration: 1, velocity: 100, mute: false });
const pitches = (result) => result.notes.map(({ pitch }) => pitch);

// Series TV, decision 2 and 3: semitones shift every note by `amount`; notes
// that would leave 0..127 are dropped and counted.
test('semitones shift every note up or down and keep every other field', () => {
  const up = transposeNotes([note(60), note(64, 1), note(67, 2)], { unit: 'semitones', amount: 7 });
  assert.deepEqual(pitches(up), [67, 71, 74]);
  assert.deepEqual(up.notes[1], { pitch: 71, start: 1, duration: 1, velocity: 100, mute: false });
  assert.equal(up.dropped, 0);
  const down = transposeNotes([note(60), note(64)], { unit: 'semitones', amount: -12 });
  assert.deepEqual(pitches(down), [48, 52]);
});

test('notes pushed past either edge of MIDI pitch are dropped and counted', () => {
  const top = transposeNotes([note(120), note(127), note(60)], { unit: 'semitones', amount: 12 });
  assert.deepEqual(pitches(top), [72]);
  assert.equal(top.dropped, 2);
  const bottom = transposeNotes([note(0), note(5), note(12)], { unit: 'semitones', amount: -6 });
  assert.deepEqual(pitches(bottom), [6]);
  assert.equal(bottom.dropped, 2);
  const nothing = transposeNotes([], { unit: 'semitones', amount: 3 });
  assert.deepEqual(nothing, { notes: [], dropped: 0 });
});

// Decision 2: degrees shift by scale steps in the key in force.
test('degrees in C major: a fifth up is four steps, wrapping the octave', () => {
  const key = { root: 'C', scale: 'Major' };
  const result = transposeNotes([note(60), note(62), note(64), note(65), note(67), note(69), note(71), note(72)], { unit: 'degrees', amount: 4 }, key);
  assert.deepEqual(pitches(result), [67, 69, 71, 72, 74, 76, 77, 79]);
  const down = transposeNotes([note(60), note(64)], { unit: 'degrees', amount: -1 }, key);
  assert.deepEqual(pitches(down), [59, 62]);
});

test('degrees in A minor pentatonic step through the five notes and wrap by octave', () => {
  const key = { root: 'A', scale: 'Minor Pentatonic' };
  // A C D E G A
  const result = transposeNotes([note(57), note(60), note(62), note(64), note(67)], { unit: 'degrees', amount: 2 }, key);
  assert.deepEqual(pitches(result), [62, 64, 67, 69, 72]);
  const octave = transposeNotes([note(57)], { unit: 'degrees', amount: 5 }, key);
  assert.deepEqual(pitches(octave), [69]);
  const back = transposeNotes([note(69)], { unit: 'degrees', amount: -5 }, key);
  assert.deepEqual(pitches(back), [57]);
});

// Decision 9: a note outside the scale moves as the nearest scale note below
// it moves, keeping its offset from that note.
test('a chromatic passing note keeps its offset from the scale note below it', () => {
  const key = { root: 'C', scale: 'Major' };
  // F# sits one above F; F moves a third up to A, so F# lands on A#.
  const passing = transposeNotes([note(66)], { unit: 'degrees', amount: 2 }, key);
  assert.deepEqual(pitches(passing), [70]);
  // C# sits one above C; C one step up is D, so C# lands on D#.
  const leading = transposeNotes([note(61)], { unit: 'degrees', amount: 1 }, key);
  assert.deepEqual(pitches(leading), [63]);
  // Below the root in the octave below: B is in the scale (degree 7).
  const below = transposeNotes([note(59)], { unit: 'degrees', amount: 1 }, key);
  assert.deepEqual(pitches(below), [60]);
});

test('degrees drop notes that leave the pitch range and need a key with a known scale', () => {
  const key = { root: 'C', scale: 'Major' };
  const result = transposeNotes([note(126), note(60)], { unit: 'degrees', amount: 3 }, key);
  assert.deepEqual(pitches(result), [65]);
  assert.equal(result.dropped, 1);
  assert.throws(() => transposeNotes([note(60)], { unit: 'degrees', amount: 3 }), /key/u);
  assert.throws(() => transposeNotes([note(60)], { unit: 'degrees', amount: 3 }, { root: 'C', scale: 'Nope' }), /scale/u);
  assert.throws(() => transposeNotes([note(60)], { unit: 'semitones', amount: 0 }), /amount/u);
});

// Decision 5 and 7: one variant per (unit, amount, effective key); the clip
// is named `<loop> <sign><amount><mark>`.
test('the variant key, name and label read the shift and, for degrees, the key', () => {
  assert.equal(variantKey({ unit: 'semitones', amount: 7 }), 'semitones+7');
  assert.equal(variantKey({ unit: 'semitones', amount: -3 }, { root: 'D', scale: 'Dorian' }), 'semitones-3');
  assert.equal(variantKey({ unit: 'degrees', amount: 4 }, { root: 'D', scale: 'Dorian' }), 'degrees+4@D Dorian');
  assert.equal(variantName('Bass A', { unit: 'semitones', amount: 7 }), 'Bass A +7');
  assert.equal(variantName('Bass A', { unit: 'degrees', amount: -4 }), 'Bass A -4°');
  assert.equal(transposeLabel({ unit: 'semitones', amount: 12 }), '+12');
  assert.equal(transposeLabel({ unit: 'degrees', amount: 2 }), '+2°');
  assert.equal(transposeLabel(undefined), '');
});

test('validateTranspose names the shape, unit and range faults', () => {
  assert.deepEqual(validateTranspose({ unit: 'semitones', amount: 7 }), []);
  assert.deepEqual(validateTranspose({ unit: 'degrees', amount: -12 }), []);
  assert.deepEqual(validateTranspose(null), [{ field: 'transpose', code: 'transpose.object' }]);
  assert.deepEqual(validateTranspose({ unit: 'steps', amount: 1 }), [{ field: 'unit', code: 'transpose.unit' }]);
  assert.deepEqual(validateTranspose({ unit: 'semitones', amount: 0 }), [{ field: 'amount', code: 'transpose.amount' }]);
  assert.deepEqual(validateTranspose({ unit: 'semitones', amount: 13 }), [{ field: 'amount', code: 'transpose.amount' }]);
  assert.deepEqual(validateTranspose({ unit: 'semitones', amount: 2.5 }), [{ field: 'amount', code: 'transpose.amount' }]);
  assert.deepEqual(
    validateTranspose({ unit: 'semitones', amount: 2, key: 'C' }),
    [{ field: 'key', code: 'transpose.field' }],
  );
});
