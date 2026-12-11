import assert from 'node:assert/strict';
import test from 'node:test';
import {
  faderDbToPosition,
  faderPositionToDb,
  interpolateFaderDb,
  midiFaderValueToDb,
} from './fader.js';

for (const [value, expectedDb] of [
  [64, -13.840],
  [96, -3.762],
  [127, 6.000],
  [108, 0.017],
]) {
  test(`measured mixer taper maps MIDI ${value} to ${expectedDb.toFixed(3)} dB`, () => {
    assert.ok(Math.abs(midiFaderValueToDb(value) - expectedDb) <= 0.001);
  });
}

test('fader taper preserves silence, unity, inverse values, and dB-linear ramps', () => {
  assert.equal(faderPositionToDb(0), Number.NEGATIVE_INFINITY);
  assert.equal(faderDbToPosition(Number.NEGATIVE_INFINITY), 0);
  assert.ok(Math.abs(faderDbToPosition(0) - 0.85) < 0.0002);
  for (const position of [0.1, 0.3, 0.40510, 0.6, 0.85, 1]) {
    assert.ok(Math.abs(faderDbToPosition(faderPositionToDb(position)) - position) < 1e-9);
  }
  const halfway = interpolateFaderDb(-12, 0, 0.5);
  assert.ok(Math.abs(faderPositionToDb(halfway) - (-6)) < 1e-9);
});

