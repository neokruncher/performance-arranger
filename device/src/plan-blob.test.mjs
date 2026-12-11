import assert from 'node:assert/strict';
import test from 'node:test';
import { deflateRawSync } from 'node:zlib';
import { serializePlan } from '../../core/model/normalize.js';
import { migratePlan } from '../../core/model/sets.js';
import { createStarterShow } from '../../core/model/starter.js';
import { MAX_PLAN_BYTES, decodePlanBlob, encodePlanBlob } from './plan-blob.mjs';

function starterLibrary(showName) {
  return migratePlan(createStarterShow({ name: showName })).plan;
}

test('a plan under the cap round-trips through the blob', () => {
  const library = starterLibrary('Round trip');
  const bytes = encodePlanBlob(library);
  assert.equal(serializePlan(decodePlanBlob(bytes)), serializePlan(library));
});

test('a plan over the cap refuses to encode with plan_blob.too_large and a readable message', () => {
  // The loader inflates at most MAX_PLAN_BYTES; a plan whose serialized form
  // is larger would save, then decode to null on the next open. The saver
  // now refuses first.
  const library = starterLibrary('x'.repeat(MAX_PLAN_BYTES + 1));
  assert.throws(() => encodePlanBlob(library), (error) => {
    assert.equal(error.code, 'plan_blob.too_large');
    assert.ok(error.details.byteLength > MAX_PLAN_BYTES);
    assert.equal(error.details.maxBytes, MAX_PLAN_BYTES);
    assert.match(error.message, /the Set can hold 4\.0 MiB/u);
    assert.match(error.message, /Remove Songs or Clips before saving/u);
    return true;
  });
});

test('the encode cap is the decode cap: a blob the saver would refuse is one the loader returns null for', () => {
  // Built without the guard, as an older build would have saved it.
  const serialized = Buffer.from(serializePlan(starterLibrary('y'.repeat(MAX_PLAN_BYTES + 1))), 'utf8');
  const bytes = [0x41, 0x52, 0x52, 0x5a, 0x01, ...deflateRawSync(serialized, { level: 9 })];
  assert.equal(decodePlanBlob(bytes), null);
});
