import assert from 'node:assert/strict';
import test from 'node:test';
import { judgeStarts, parseWaits } from '../harness/live/start-idle-probe.mjs';

// PFR (2026-09-08): the probe that reproduces the rig's failed Starts. Its
// verdict must separate "a Start after a long idle fails while a prompt one
// plays" from "Starts fail regardless", because only the first is the rig's
// pattern.
test('parseWaits reads a comma list of seconds and refuses nonsense', () => {
  assert.deepEqual(parseWaits([]), [1, 40, 40]);
  assert.deepEqual(parseWaits(['--waits', '2,30']), [2, 30]);
  assert.deepEqual(parseWaits(['--waits=0,5']), [0, 5]);
  assert.throws(() => parseWaits(['--waits', 'soon']), /non-negative seconds/u);
  assert.throws(() => parseWaits(['--waits', '-1']), /non-negative seconds/u);
});

test('judgeStarts names the idle pattern only when prompt Starts played', () => {
  const played = (waitSeconds) => ({ label: 'start', waitSeconds, outcome: 'played', error: null });
  const failed = (waitSeconds) => ({
    label: 'start', waitSeconds, outcome: 'failed',
    error: { code: 'transition.failed', cause: { code: 'transport.play_readback' } },
  });
  assert.equal(judgeStarts([played(0), played(1), played(40)]).verdict, 'played');
  assert.equal(judgeStarts([played(0), played(1), failed(40), failed(40)]).verdict, 'idle-start-fails');
  assert.equal(judgeStarts([played(0), failed(1), failed(40)]).verdict, 'start-fails');
  assert.match(judgeStarts([played(0), failed(40)]).summary, /transport\.play_readback/u);
});
