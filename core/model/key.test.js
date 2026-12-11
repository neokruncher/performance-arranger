import assert from 'node:assert/strict';
import test from 'node:test';
import {
  LIVE_SCALE_NAMES,
  PITCH_CLASSES,
  isLiveScaleName,
  keyLabel,
  pitchClassName,
  rootNoteIndex,
  scaleIntervals,
  validateKey,
} from './key.js';

// S2d: a key is `Root Scale` as Live's control bar shows it. The twelve pitch
// classes are named the way Live names them (sharps), in Live's root_note
// order (0 = C), and the scale names are Live 12's list. One module: the
// schema, the compiler, FakeLive, the adapter and the editor all read it.
test('the twelve pitch classes are Live root_note order, named with sharps', () => {
  assert.deepEqual(
    PITCH_CLASSES,
    ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'],
  );
  assert.equal(rootNoteIndex('C'), 0);
  assert.equal(rootNoteIndex('A'), 9);
  assert.equal(rootNoteIndex('B'), 11);
  assert.equal(rootNoteIndex('Db'), -1);
  assert.equal(rootNoteIndex('a'), -1);
  assert.equal(pitchClassName(9), 'A');
  assert.equal(pitchClassName(12), null);
  assert.equal(pitchClassName(-1), null);
});

test('the scale list is Live 12 as its control bar names them', () => {
  assert.equal(LIVE_SCALE_NAMES[0], 'Major');
  assert.equal(LIVE_SCALE_NAMES[1], 'Minor');
  assert.ok(LIVE_SCALE_NAMES.includes('Minor Pentatonic'));
  assert.ok(LIVE_SCALE_NAMES.includes('Messiaen 7'));
  assert.equal(new Set(LIVE_SCALE_NAMES).size, LIVE_SCALE_NAMES.length);
  assert.equal(Object.isFrozen(LIVE_SCALE_NAMES), true);
  assert.equal(isLiveScaleName('Minor Pentatonic'), true);
  assert.equal(isLiveScaleName('minor pentatonic'), false);
  assert.equal(isLiveScaleName('Nope'), false);
});

test('validateKey names what is wrong with a key, and a good key is silent', () => {
  assert.deepEqual(validateKey({ root: 'A', scale: 'Minor Pentatonic' }), []);
  assert.deepEqual(validateKey(null), [{ field: 'key', code: 'key.object' }]);
  assert.deepEqual(validateKey('A Minor'), [{ field: 'key', code: 'key.object' }]);
  assert.deepEqual(validateKey({ root: 'H', scale: 'Major' }), [{ field: 'root', code: 'key.root' }]);
  assert.deepEqual(validateKey({ root: 'A', scale: 'Blues' }), [{ field: 'scale', code: 'key.scale' }]);
  assert.deepEqual(
    validateKey({ root: 9, scale: 7 }),
    [{ field: 'root', code: 'key.root' }, { field: 'scale', code: 'key.scale' }],
  );
  assert.deepEqual(
    validateKey({ root: 'A', scale: 'Major', mode: true }),
    [{ field: 'mode', code: 'key.unknown_field' }],
  );
});

test('keyLabel is Root Scale, as the control bar shows it', () => {
  assert.equal(keyLabel({ root: 'A', scale: 'Minor Pentatonic' }), 'A Minor Pentatonic');
  assert.equal(keyLabel(undefined), '');
});

// Series TV: every scale Live names has its twelve-tone pattern here, so a
// PLAY in degrees can be built for any key the editor can choose.
test('every Live scale name has a semitone pattern starting on the root', () => {
  for (const name of LIVE_SCALE_NAMES) {
    const intervals = scaleIntervals(name);
    assert.ok(Array.isArray(intervals) && intervals.length >= 5, name);
    assert.equal(intervals[0], 0, name);
    assert.deepEqual(intervals, [...new Set(intervals)].sort((a, b) => a - b), name);
    assert.ok(intervals.every((step) => Number.isInteger(step) && step >= 0 && step < 12), name);
  }
  assert.deepEqual(scaleIntervals('Major'), [0, 2, 4, 5, 7, 9, 11]);
  assert.deepEqual(scaleIntervals('Minor'), [0, 2, 3, 5, 7, 8, 10]);
  assert.deepEqual(scaleIntervals('Minor Pentatonic'), [0, 3, 5, 7, 10]);
  assert.deepEqual(scaleIntervals('Whole Tone'), [0, 2, 4, 6, 8, 10]);
  assert.equal(scaleIntervals('Blues'), undefined);
});
