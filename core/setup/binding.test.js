import assert from 'node:assert/strict';
import test from 'node:test';
import { AdapterError } from '../adapter/adapter.js';
import {
  BINDING_STATUS,
  confirmRepair,
  createBinding,
  resolveBinding,
} from './binding.js';

const binding = createBinding({
  alias: 'Guitar:voice:1',
  expectedName: 'ARR-northern-lights-Guitar-V1',
  lastIndex: 2,
  type: 'audio',
});

test('exact unique names bind automatically and update the remembered index', () => {
  const resolution = resolveBinding(binding, [
    { name: 'Other', type: 'midi' },
    { name: binding.expectedName, type: 'audio' },
  ]);
  assert.equal(resolution.status, BINDING_STATUS.bound);
  assert.equal(resolution.binding.lastIndex, 1);
  assert.equal(resolution.track.name, binding.expectedName);
});

test('same type at the remembered index is only a RepairCandidate until confirmed', () => {
  const resolution = resolveBinding(binding, [
    { name: 'One', type: 'audio' },
    { name: 'Two', type: 'midi' },
    { name: 'ARR-northern-lights-Guitar-Renamed', type: 'audio' },
  ]);
  assert.equal(resolution.status, BINDING_STATUS.repairCandidate);
  assert.equal(binding.expectedName, 'ARR-northern-lights-Guitar-V1');
  assert.deepEqual(confirmRepair(resolution), {
    ...binding,
    expectedName: 'ARR-northern-lights-Guitar-Renamed',
  });
});

test('binding resolution reports missing, ambiguous, and wrong-type cases without guessing', () => {
  assert.equal(resolveBinding(binding, []).status, BINDING_STATUS.missing);
  assert.equal(resolveBinding(binding, [
    { name: binding.expectedName, type: 'audio' },
    { name: binding.expectedName, type: 'audio' },
  ]).status, BINDING_STATUS.ambiguous);
  assert.equal(resolveBinding(binding, [
    { name: binding.expectedName, type: 'midi' },
  ]).status, BINDING_STATUS.typeMismatch);
  assert.throws(
    () => confirmRepair({ status: BINDING_STATUS.bound, binding }),
    (error) => error instanceof AdapterError && error.code === 'binding.repair',
  );
});
