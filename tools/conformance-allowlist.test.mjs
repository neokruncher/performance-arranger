import assert from 'node:assert/strict';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  CONFORMANCE_SKIP_ALLOWLIST,
  validateSkipAllowlist,
} from '../core/adapter/conformance.js';
import { recordCheckOutcome } from '../harness/live/live-gate-outcome.mjs';

// T2 (2026-09-10): a skip is not evidence. An allowlist entry is a debt with
// a due date: it names the evidence key, says why, and says until when.
test('the conformance skip allowlist refuses an entry without a key, a reason or an expiry', () => {
  assert.throws(() => validateSkipAllowlist([{ reason: 'why', expires: '2026-12-31' }]), /no key/u);
  assert.throws(() => validateSkipAllowlist([{ key: 'a.b', expires: '2026-12-31' }]), /no reason/u);
  assert.throws(() => validateSkipAllowlist([{ key: 'a.b', reason: 'why' }]), /no expiry date/u);
  assert.throws(() => validateSkipAllowlist([{ key: 'a.b', reason: 'why', expires: 'soon' }]), /no expiry date/u);
  assert.throws(() => validateSkipAllowlist([{ key: 'a.b', reason: 'why', expires: '2026-13-45' }]), /no expiry date/u);
  const good = [{ key: 'a.b', reason: 'why', expires: '2026-12-31' }];
  assert.equal(validateSkipAllowlist(good), good);
  assert.deepEqual(validateSkipAllowlist(CONFORMANCE_SKIP_ALLOWLIST), []);
});

// T2: the stop test's mid-wait check can land within tolerance of the
// boundary and assert nothing. That landing is counted, and three in a row
// fail the gate; any conclusive landing resets the run.
test('recordCheckOutcome counts outcomes and exhausts after three inconclusives in a row', async () => {
  const file = path.join(await mkdtemp(path.join(tmpdir(), 'arranger-check-outcomes-')), 'check-outcomes.json');
  assert.equal((await recordCheckOutcome('stop.midWait', 'inconclusive', { file })).exhausted, false);
  assert.equal((await recordCheckOutcome('stop.midWait', 'inconclusive', { file })).exhausted, false);
  const reset = await recordCheckOutcome('stop.midWait', 'before-boundary', { file });
  assert.equal(reset.consecutiveInconclusive, 0);
  await recordCheckOutcome('stop.midWait', 'inconclusive', { file });
  await recordCheckOutcome('stop.midWait', 'inconclusive', { file });
  const third = await recordCheckOutcome('stop.midWait', 'inconclusive', { file });
  assert.equal(third.exhausted, true);
  assert.deepEqual(third.counts, { inconclusive: 5, 'before-boundary': 1 });
  const stored = JSON.parse(await readFile(file, 'utf8'));
  assert.equal(stored['stop.midWait'].consecutiveInconclusive, 3);
});
