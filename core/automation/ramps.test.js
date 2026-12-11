import assert from 'node:assert/strict';
import test from 'node:test';
import { createRamp, rampComplete, rampProgress, sampleRamp } from './ramps.js';

test('linear ramp clamps outside its beat interval and samples parameter value space', () => {
  const ramp = createRamp({ target: 'Filter Macro', from: 0.2, to: 0.8, startBeat: 4, endBeat: 8 });
  assert.equal(sampleRamp(ramp, 3), 0.2);
  assert.equal(sampleRamp(ramp, 4), 0.2);
  assert.equal(sampleRamp(ramp, 6), 0.5);
  assert.equal(sampleRamp(ramp, 8), 0.8);
  assert.equal(sampleRamp(ramp, 9), 0.8);
  assert.equal(rampProgress(ramp, 6), 0.5);
  assert.equal(rampComplete(ramp, 7.99), false);
  assert.equal(rampComplete(ramp, 8), true);
});

test('30 ms transport sampling stays within one tick at ramp start and end', () => {
  const ramp = createRamp({ target: 'Macro', from: 0, to: 1, startBeat: 4, endBeat: 8 });
  const beatsPerTickAt120Bpm = 0.06;
  const oneTickValue = beatsPerTickAt120Bpm / (ramp.endBeat - ramp.startBeat);
  assert.ok(Math.abs(sampleRamp(ramp, 4.03) - ramp.from) <= oneTickValue);
  assert.ok(Math.abs(sampleRamp(ramp, 7.97) - ramp.to) <= oneTickValue);
  assert.equal(sampleRamp(ramp, 8.03), ramp.to);
});

test('ramp construction rejects non-finite values and reversed intervals', () => {
  assert.throws(
    () => createRamp({ target: 'Macro', from: 0, to: 1, startBeat: 4, endBeat: 4 }),
    /after startBeat/u,
  );
  assert.throws(
    () => createRamp({ target: 'Macro', from: Number.NaN, to: 1, startBeat: 4, endBeat: 8 }),
    /finite/u,
  );
});

