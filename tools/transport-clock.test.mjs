import assert from 'node:assert/strict';
import test from 'node:test';
import { TransportClock } from '../hud/transport-clock.js';

function controlledClock({ monotonicMs = 0, unixMs = 1_000 } = {}) {
  let monotonicNowMs = monotonicMs;
  let unixNowMs = unixMs;
  const clock = new TransportClock({
    monotonicNow: () => monotonicNowMs,
    unixNow: () => unixNowMs,
    maxSlewFraction: 0.25,
  });
  return {
    clock,
    advance(milliseconds) {
      monotonicNowMs += milliseconds;
      unixNowMs += milliseconds;
    },
  };
}

test('transport clock advances a source sample by receipt age', () => {
  const controlled = controlledClock();
  controlled.clock.setView({ performanceState: 'Running', bpm: 120 });
  assert.equal(controlled.clock.accept({ beat: 8, observedAtUnixMs: 900 }), true);
  assert.ok(Math.abs(controlled.clock.value() - 8.2) < 1e-9);
  controlled.advance(100);
  assert.ok(Math.abs(controlled.clock.value() - 8.4) < 1e-9);
});

test('transport clock ignores out-of-order samples and slews residual without moving backward', () => {
  const controlled = controlledClock();
  controlled.clock.setView({ performanceState: 'Running', bpm: 120 });
  controlled.clock.accept({ beat: 8, observedAtUnixMs: 1_000 });
  controlled.advance(100);
  const beforeCorrection = controlled.clock.value();

  assert.equal(controlled.clock.accept({ beat: 8, observedAtUnixMs: 1_100 }), true);
  assert.equal(controlled.clock.accept({ beat: 100, observedAtUnixMs: 1_099 }), false);
  controlled.advance(100);
  const afterCorrection = controlled.clock.value();
  assert.ok(afterCorrection >= beforeCorrection);
  assert.ok(afterCorrection < beforeCorrection + 0.2);

  for (let index = 0; index < 20; index += 1) controlled.advance(100);
  assert.ok(Math.abs(controlled.clock.diagnostics().residualBeats) < 1e-7);
});

test('transport clock freezes immediately outside moving states', () => {
  const controlled = controlledClock();
  controlled.clock.setView({ performanceState: 'CountIn', bpm: 120 });
  controlled.clock.accept({ beat: 4, observedAtUnixMs: 1_000 });
  controlled.advance(100);
  controlled.clock.setView({ performanceState: 'Holding', bpm: 120 });
  const frozen = controlled.clock.value();
  controlled.advance(1_000);
  assert.equal(controlled.clock.value(), frozen);
});

test('transport clock snaps backward only with a fresh explicit discontinuity', () => {
  const controlled = controlledClock();
  controlled.clock.setView({ performanceState: 'Running', bpm: 120 });
  controlled.clock.accept({ beat: 12, observedAtUnixMs: 1_000 });
  controlled.advance(100);
  const before = controlled.clock.value();
  controlled.clock.accept({ beat: 2, observedAtUnixMs: 1_100 });
  assert.ok(controlled.clock.value() >= before);
  controlled.clock.accept({
    beat: 0,
    observedAtUnixMs: 1_101,
    discontinuity: 'reset',
  });
  assert.equal(controlled.clock.value(), 0);
});

test('a BPM change waits for a fresh sample before snapping its new clock', () => {
  const controlled = controlledClock();
  controlled.clock.setView({ performanceState: 'Running', bpm: 120 });
  controlled.clock.accept({ beat: 8, observedAtUnixMs: 1_000 });
  controlled.advance(100);
  controlled.clock.setView({ performanceState: 'Running', bpm: 60 });
  const beforeSample = controlled.clock.value();
  assert.ok(beforeSample >= 8.2);
  controlled.clock.accept({ beat: 9, observedAtUnixMs: 1_100 });
  assert.equal(controlled.clock.value(), 9);
});
