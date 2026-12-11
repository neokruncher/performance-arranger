import assert from 'node:assert/strict';
import test from 'node:test';
import { assessHeartbeat } from '../harness/live/shared-resource.mjs';

const expected = {
  expectedBuild: 'm0a-observer-10',
  expectedSetPath: '/tmp/test-show.als',
  nowMs: 10_000,
  maxAgeMs: 2_000,
};

function heartbeat(overrides = {}) {
  return {
    schemaVersion: 1,
    build: 'm0a-observer-10',
    liveVersion: '12.4.3',
    setPath: '/tmp/test-show.als',
    observedAtUnixMs: 9_000,
    authority: 'exact-set',
    operations: ['dump', 'platform_probe'],
    ...overrides,
  };
}

test('fresh exact observer heartbeat authorizes shared Live reuse', () => {
  assert.deepEqual(assessHeartbeat({ heartbeat: heartbeat(), ...expected }), {
    authorized: true,
    reasons: [],
    ageMs: 1_000,
  });
});

for (const [name, change, reason] of [
  ['stale heartbeat', { observedAtUnixMs: 7_999 }, 'observer heartbeat is stale'],
  ['wrong Set', { setPath: '/tmp/user.als' }, 'open Set path does not match'],
  ['wrong build', { build: 'old' }, 'observer build does not match'],
  ['wrong Live version', { liveVersion: '11.3.11' }, 'Live version is not an approved 12.4.x build'],
]) {
  test(`${name} denies shared Live reuse`, () => {
    const result = assessHeartbeat({ heartbeat: heartbeat(change), ...expected });
    assert.equal(result.authorized, false);
    assert.ok(result.reasons.includes(reason));
  });
}

test('a missing heartbeat denies shared Live reuse', () => {
  assert.deepEqual(assessHeartbeat({ heartbeat: undefined, ...expected }), {
    authorized: false,
    reasons: ['observer heartbeat is missing'],
  });
});

test('the read-only bootstrap heartbeat remains valid for its final verified restart', () => {
  const legacy = heartbeat({ authority: undefined, operations: undefined, readOnly: true });
  assert.equal(assessHeartbeat({ heartbeat: legacy, ...expected }).authorized, true);
});
