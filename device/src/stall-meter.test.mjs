import assert from 'node:assert/strict';
import test from 'node:test';
import { createStallMeter } from './stall-meter.mjs';

test('a bridge call at or over the threshold is journaled with its method, beat and duration', () => {
  const lines = [];
  const meter = createStallMeter({ record: (event) => lines.push(event), slowCallMs: 250 });
  assert.equal(meter.call({ method: 'getSlot', startedAtMs: 1000, endedAtMs: 1249, beat: 12 }), false);
  assert.equal(meter.call({ method: 'setClipName', startedAtMs: 1000, endedAtMs: 3164, beat: 12.01 }), true);
  assert.equal(meter.call({ method: 'getTransport', startedAtMs: 1000, endedAtMs: 11000, beat: 13, ok: false }), true);
  assert.deepEqual(lines, [
    { type: 'adapterSlowCall', beat: 12.01, method: 'setClipName', ms: 2164, ok: true },
    { type: 'adapterSlowCall', beat: 13, method: 'getTransport', ms: 10000, ok: false },
  ]);
});

test('a gap between transport ticks at or over the threshold is journaled from the tick that ends it', () => {
  const lines = [];
  const meter = createStallMeter({ record: (event) => lines.push(event), tickGapMs: 400 });
  assert.equal(meter.tick({ beat: 11.9, atMs: 1000 }), false, 'the first tick has no gap');
  assert.equal(meter.tick({ beat: 12.0, atMs: 1150 }), false);
  assert.equal(meter.tick({ beat: 16.3, atMs: 3314 }), true);
  assert.equal(meter.tick({ beat: 16.4, atMs: 3400 }), false);
  assert.deepEqual(lines, [{ type: 'transportTickGap', beat: 16.3, fromBeat: 12.0, ms: 2164 }]);
  meter.reset();
  assert.equal(meter.tick({ beat: 0, atMs: 9000 }), false, 'a reset forgets the last tick');
});

test('the meter refuses to run without somewhere to write', () => {
  assert.throws(() => createStallMeter({}), TypeError);
});
