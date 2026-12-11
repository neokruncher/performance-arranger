import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import {
  UNIT_TEST_ROOTS,
  collectUnitTestFiles,
} from './unit-test-discovery.mjs';

test('normal unit discovery includes core, tools, and device controller contracts', async () => {
  assert.deepEqual(UNIT_TEST_ROOTS, ['core', 'device/src', 'tools']);
  const files = await collectUnitTestFiles();
  assert.equal(files.includes(path.resolve('device/src/controller-params.test.js')), true);
  assert.equal(files.includes(path.resolve('device/src/hud-state.test.js')), true);
});
