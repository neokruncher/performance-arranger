import assert from 'node:assert/strict';
import test from 'node:test';
import { sourceDeclaration } from './source-declaration.js';

// E6 (maintainer at the rig, 2026-09-15): Start refused with "Prepared Sources are
// missing required input, instrument, or compatible track state", and the
// whole offence was a typed name on an Audio Source card nothing used.
test('naming a Source no Song uses does not declare it, and so cannot refuse Start', () => {
  const { declared, advisory } = sourceDeclaration({ preparedState: 'Test Label' });
  assert.equal(declared, false);
  assert.match(advisory, /^Named, but no Song uses it/u);
});

// 2026-09-20 (maintainer at the rig): one signal declares, and it is use.
//
// A capture route used to declare too — "routing a track in Live is an act on
// the rig". It is not, when the Arranger itself made the track. This morning's
// scene fix let provisioning create ARR-S5..S8-MIDI; Live gives a new MIDI
// track "All Ins" by default; a Source refresh adopted that into the plan; and
// ARR-S6-MIDI, which no Song mentions, refused Start with "MIDI Source 6 needs
// an instrument". The maintainer: "i dont see the track being used". He was right — the
// route declared it, not a Song.
test('only use declares a Source: a capture route alone does not', () => {
  assert.deepEqual(sourceDeclaration({ usedByASong: true }), { declared: true, advisory: null });
  const routedButUnused = sourceDeclaration({ captureInputRouting: 'Ext. In' });
  assert.equal(routedButUnused.declared, false);
  assert.match(routedButUnused.advisory, /No Song uses it/u);
  // A Song using it with an instrument and no route is a REAL fault, and the
  // declaration is what lets preflight say so.
  assert.equal(sourceDeclaration({ usedByASong: true, deviceCount: 1 }).declared, true);
});

// The case that started it: a track the Arranger created, carrying Live's
// default route, with no instrument and no Song using it. Silent.
test('a freshly provisioned Source carrying Live default routing blocks nothing', () => {
  const fresh = sourceDeclaration({
    captureInputRouting: 'All Ins',
    observedActiveRoute: true,
    observedInputRouting: 'All Ins',
    deviceCount: 0,
  });
  assert.equal(fresh.declared, false);
  assert.match(fresh.advisory, /No Song uses it, so Start does not check it\./u);
});

test('what Live happens to show is an observation, reported and never blocking', () => {
  // A route the refresh will NOT adopt — Push's, while Live owns it — resolves
  // to nothing, so it declares nothing. Under the old order this refused Start
  // for a spare track no Song went anywhere near.
  const routed = sourceDeclaration({
    observedActiveRoute: true, observedInputRouting: 'Push2 Input', captureInputRouting: null,
  });
  assert.equal(routed.declared, false);
  assert.equal(
    routed.advisory,
    'Live shows an input on this track (Push2 Input). No Song uses it, so Start does not check it.',
  );

  const spare = sourceDeclaration({ deviceCount: 3 });
  assert.equal(spare.declared, false);
  assert.match(spare.advisory, /^A device is loaded on this track/u);

  // A route the refresh IS adopting is still only an observation now: it says
  // what the track carries, and Start does not check a Source nothing uses.
  const adopted = sourceDeclaration({
    observedActiveRoute: true, observedInputRouting: 'Ext. In', captureInputRouting: 'Ext. In',
  });
  assert.equal(adopted.declared, false);
  assert.equal(
    adopted.advisory,
    'Live shows an input on this track (Ext. In). No Song uses it, so Start does not check it.',
  );
});

test('an entry carrying nothing at all is simply empty, with nothing to say', () => {
  assert.deepEqual(sourceDeclaration(), { declared: false, advisory: null });
  assert.deepEqual(sourceDeclaration({ deviceCount: 0, preparedState: '' }), {
    declared: false, advisory: null,
  });
});

test('a declared entry never carries an advisory, however much Live reports', () => {
  const declared = sourceDeclaration({
    usedByASong: true,
    preparedState: 'Kit',
    observedActiveRoute: true,
    observedInputRouting: 'Ext. In 1/2',
    deviceCount: 2,
  });
  assert.deepEqual(declared, { declared: true, advisory: null });
});
