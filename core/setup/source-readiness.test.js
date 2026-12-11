import assert from 'node:assert/strict';
import test from 'node:test';
import { panelReadinessText, readinessOf, refusedSourcesText } from './source-readiness.js';

// E6 (maintainer at the rig, 2026-09-15): the HUD printed one generic sentence for a
// refusal whose payload already named every Source and its reason.
test('a refusal names each Source and what it needs, in the name its card shows', () => {
  assert.equal(
    refusedSourcesText([
      { name: 'Test Label', trackAlias: 'ARR-A2', status: 'needs_input' },
      { name: 'Selector Kit Warm', trackAlias: 'ARR-M1', status: 'needs_instrument' },
    ]),
    'Test Label has no input to record from · choose one in Inputs'
    + ' · Selector Kit Warm needs an instrument · load one on its track in Live',
  );
});

test('a payload made before the runtime carried a name falls back to the track alias', () => {
  assert.equal(
    refusedSourcesText([{ trackAlias: 'ARR-A2', status: 'needs_input' }]),
    'ARR-A2 has no input to record from · choose one in Inputs',
  );
});

test('both runtime shapes of an issue are read, and anything else is skipped', () => {
  const nested = { details: { name: 'Bass', trackAlias: 'ARR-M1', status: 'needs_instrument' } };
  assert.deepEqual(readinessOf(nested), nested.details);
  assert.equal(readinessOf({ message: 'something else' }), null);
  assert.equal(refusedSourcesText([{ message: 'something else' }]), '');
  assert.equal(refusedSourcesText(undefined), '');
});

test('a ready Source reads as ready, with its route', () => {
  assert.equal(
    panelReadinessText({
      status: 'ready', captureInputRouting: 'Ext. In', captureInputSubRouting: '1/2',
    }, 'Guitar'),
    'Guitar is ready · Ext. In / 1/2',
  );
});
