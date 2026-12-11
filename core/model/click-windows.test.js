import assert from 'node:assert/strict';
import test from 'node:test';
import { clickWindows } from './click-windows.js';

// Bars: a REC at bar 3 for 2 bars, another at bar 9 for 1 bar, in a 12-bar Song.
const records = [{ start: 3, end: 5 }, { start: 9, end: 10 }];
const song = { start: 1, end: 13 };

test('off opens nothing; a CLICK block still does, exactly where it sits', () => {
  assert.deepEqual(clickWindows({ mode: 'off', records, song }), []);
  assert.deepEqual(
    clickWindows({ mode: 'off', records, song, forced: [{ start: 6, end: 8 }] }),
    [{ start: 6, end: 8 }],
  );
});

test('leadIn opens the bar before each passage and none of the take', () => {
  assert.deepEqual(clickWindows({ mode: 'leadIn', records, song }), [
    { start: 2, end: 3 }, { start: 8, end: 9 },
  ]);
});

test('firstRecord opens the lead-in and the first passage only', () => {
  assert.deepEqual(clickWindows({ mode: 'firstRecord', records, song }), [{ start: 2, end: 5 }]);
});

test('allRecords opens the lead-in and every passage', () => {
  assert.deepEqual(clickWindows({ mode: 'allRecords', records, song }), [
    { start: 2, end: 5 }, { start: 8, end: 10 },
  ]);
});

test('always opens the whole Song', () => {
  assert.deepEqual(clickWindows({ mode: 'always', records, song }), [{ start: 1, end: 13 }]);
  assert.deepEqual(clickWindows({ mode: 'always', records: [] }), []);
});

test('touching RECs are one passage; a lead-in touching a take joins it', () => {
  const touching = [{ start: 3, end: 5 }, { start: 5, end: 6 }, { start: 7, end: 8 }];
  assert.deepEqual(clickWindows({ mode: 'leadIn', records: touching }), [
    { start: 2, end: 3 }, { start: 6, end: 7 },
  ]);
  // allRecords: [2,6) then [6,8) touch, so one window.
  assert.deepEqual(clickWindows({ mode: 'allRecords', records: touching }), [{ start: 2, end: 8 }]);
});

test('a stored first take keeps its place as the first passage and opens nothing', () => {
  const stored = [{ start: 3, end: 5, active: false }, { start: 9, end: 10 }];
  assert.deepEqual(clickWindows({ mode: 'firstRecord', records: stored }), []);
  assert.deepEqual(clickWindows({ mode: 'allRecords', records: stored }), [{ start: 8, end: 10 }]);
  assert.deepEqual(clickWindows({ mode: 'leadIn', records: stored }), [{ start: 8, end: 9 }]);
});

test('a CLICK block unions with the mode windows', () => {
  assert.deepEqual(
    clickWindows({ mode: 'firstRecord', records, song, forced: [{ start: 4, end: 7 }, { start: 11, end: 12 }] }),
    [{ start: 2, end: 7 }, { start: 11, end: 12 }],
  );
});

test('beats with an epsilon: touching within it merges', () => {
  const beats = [{ start: 12, end: 20 }, { start: 24.0000001, end: 28 }];
  assert.deepEqual(clickWindows({ mode: 'allRecords', records: beats, leadIn: 4, epsilon: 1e-6 }), [
    { start: 8, end: 28 },
  ]);
});
