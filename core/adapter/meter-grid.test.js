import assert from 'node:assert/strict';
import test from 'node:test';
import { meterGridAtBeat, nextBarBeat } from './meter-grid.js';

test('meter grid matches the Live 12.4.5 absolute 7/8 capability proof', () => {
  assert.deepEqual(meterGridAtBeat(10.25, 7, 8), {
    bar: 3,
    beatInBar: 3.25,
  });
  assert.equal(nextBarBeat({
    beats: 10.25,
    beatInBar: 3.25,
    sigNum: 7,
    sigDen: 8,
  }), 10.5);
});

test('next-bar scheduling trusts the adapter grid and distinguishes current boundary', () => {
  const boundary = { beats: 10.5, beatInBar: 0, sigNum: 7, sigDen: 8 };
  assert.equal(nextBarBeat(boundary, { includeCurrent: true }), 10.5);
  assert.equal(nextBarBeat(boundary), 14);
  assert.equal(nextBarBeat({
    beats: 101.25,
    beatInBar: 0.25,
    sigNum: 7,
    sigDen: 8,
  }), 104.5);
});
