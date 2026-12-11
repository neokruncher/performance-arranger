import assert from 'node:assert/strict';
import test from 'node:test';
import { ManualOverrideRegistry } from './override.js';

test('manual overrides retain read-back values until their target is explicitly cleared', () => {
  const overrides = new ManualOverrideRegistry();
  assert.equal(overrides.mark('Filter Macro', 0.6), 0.6);
  assert.equal(overrides.has('Filter Macro'), true);
  assert.equal(overrides.get('Filter Macro'), 0.6);
  assert.equal(overrides.mark('Delay Mix', 0.4), 0.4);
  assert.equal(overrides.size, 2);
  assert.equal(overrides.clear('Filter Macro'), true);
  assert.equal(overrides.has('Filter Macro'), false);
  assert.deepEqual([...overrides.entries()], [['Delay Mix', 0.4]]);
  overrides.clearAll();
  assert.equal(overrides.size, 0);
});

