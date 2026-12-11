import assert from 'node:assert/strict';
import test from 'node:test';
import { finitePlayGeometry } from './song-geometry.js';

function songWith({ captureBars = 4, playBars = 4, playBar = 1, playRepeats = 1, tailBars = 0 } = {}) {
  const parts = [{
    id: 'capture', name: 'Capture', bars: 4,
    actions: [{
      id: 'record', type: 'recordLoop', bar: 1, durationBars: captureBars,
      source: 'Guitar', loop: 'Guitar A',
    }],
  }, {
    id: 'play', name: 'Play', bars: 4,
    actions: [{
      id: 'play', type: 'playLoop', bar: playBar, durationBars: playBars,
      source: 'Guitar', loop: 'Guitar A',
    }],
  }];
  const arrangement = [
    { partId: 'capture', repeats: 1 },
    { partId: 'play', repeats: playRepeats },
  ];
  if (tailBars > 0) {
    parts.push({ id: 'tail', name: 'Tail', bars: tailBars, actions: [] });
    arrangement.push({ partId: 'tail', repeats: 1 });
  }
  return { parts, arrangement };
}

// S3b: everything is limited to its Part; a repeat or a later Part does not
// lengthen a Play, and the Song's end is no longer the bound.
test('finite Play geometry is bounded by its own Part, not its repeats or the Song end', () => {
  const song = songWith({ playBars: 4, playRepeats: 2, tailBars: 4 });
  const result = finitePlayGeometry(song, 'play', song.parts[1].actions[0]);
  assert.deepEqual(result, {
    status: 'ok',
    source: 'Guitar',
    loop: 'Guitar A',
    cycleBars: 4,
    partId: 'play',
    partBars: 4,
    maxDurationBars: 4,
  });
});

test('finite Play geometry allows any whole bar count up to the Part end', () => {
  const song = songWith({ playBars: 2, tailBars: 4 });
  song.parts[1].bars = 2;
  const result = finitePlayGeometry(song, 'play', song.parts[1].actions[0]);
  assert.equal(result.status, 'ok');
  assert.equal(result.cycleBars, 4);
  assert.equal(result.maxDurationBars, 2);
});

test('finite Play geometry types unavailable and conflicting capture lengths', () => {
  const missing = songWith();
  missing.parts[0].actions = [];
  assert.deepEqual(finitePlayGeometry(missing, 'play', missing.parts[1].actions[0]), {
    status: 'unavailable', source: 'Guitar', loop: 'Guitar A',
  });

  const conflict = songWith();
  conflict.parts[0].actions.push({
    id: 'record-again', type: 'recordLoop', bar: 3, durationBars: 2,
    source: 'Guitar', loop: 'Guitar A',
  });
  assert.deepEqual(finitePlayGeometry(conflict, 'play', conflict.parts[1].actions[0]), {
    status: 'conflict', source: 'Guitar', loop: 'Guitar A', lengths: [2, 4],
    actionIds: ['record', 'record-again'],
  });
});
