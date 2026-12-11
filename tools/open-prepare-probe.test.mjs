import assert from 'node:assert/strict';
import test from 'node:test';
import { judgeOpen } from '../harness/live/open-prepare-probe.mjs';

// T1 (2026-09-10): the probe's verdict. "Ready" must mean the whole claim —
// one open prepare, one terminating `prepared`, no toast, nothing played, and
// a HUD that says Ready over a bound rail — never just "no error seen".
const line = (wallMs, type, payload = {}) => ({ wallMs, type, beat: 0, payload });
const opened = [
  line(1_000, 'setupMetric', { operation: 'open', phase: 'total', status: 'started' }),
  line(1_400, 'setupMetric', { operation: 'open', phase: 'showProvision', status: 'completed' }),
  line(2_600, 'preflight', { status: 'prepared' }),
];
const ready = { hud: { performanceState: 'Ready', monitor: { bound: true } } };

test('judgeOpen calls a prepared, bound, silent open ready and times it', () => {
  const verdict = judgeOpen({ journal: opened, state: ready });
  assert.equal(verdict.verdict, 'ready', verdict.reasons.join('; '));
  assert.equal(verdict.prepareMs, 1_600);
  assert.deepEqual(verdict.events.map(({ type, status }) => [type, status]), [
    ['setupMetric', 'started'], ['setupMetric', 'completed'], ['preflight', 'prepared'],
  ]);
});

test('judgeOpen refuses every way an open can fall short', () => {
  const cases = {
    'no open prepare started': { journal: opened.slice(2), state: ready },
    'terminating events ["not_run"]': {
      journal: [...opened.slice(0, 2), line(2_600, 'preflight', { status: 'not_run' })], state: ready,
    },
    'error event': { journal: [...opened, line(2_700, 'error', { code: 'preflight.song' })], state: ready },
    'the Set moved: Running': { journal: [...opened, line(2_800, 'state', { state: 'Running' })], state: ready },
    'HUD is Idle': { journal: opened, state: { hud: { performanceState: 'Idle', monitor: { bound: true } } } },
    'the rail is not bound': { journal: opened, state: { hud: { performanceState: 'Ready', monitor: { bound: false } } } },
  };
  for (const [reason, input] of Object.entries(cases)) {
    const verdict = judgeOpen(input);
    assert.equal(verdict.verdict, 'not-ready', reason);
    assert.ok(verdict.reasons.some((entry) => entry.includes(reason)), `${reason}: ${verdict.reasons.join('; ')}`);
  }
  // hudState frames are not events: a Ready snapshot is not a terminating event.
  const snapshotOnly = judgeOpen({
    journal: [opened[0], line(2_000, 'hudState', { state: { performanceState: 'Ready' } })],
    state: ready,
  });
  assert.equal(snapshotOnly.verdict, 'not-ready');
});
