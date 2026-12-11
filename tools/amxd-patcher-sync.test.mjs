// A frozen patcher is a snapshot nobody was comparing with anything.
//
// `cec74d2` (S10) rewired the transport tick through the v8 bridge so it
// carries a timestamp. `device/Arranger.maxpat` and the production container
// were updated; the harness test container was not, and still emitted the old
// single-argument `transport_tick` straight to node.script. The runtime drops
// a tick with no finite observedAtUnixMs, so every getTransport failed with
// `transport.tick_unavailable` and `npm run test:live:semantics` has been
// unrunnable ever since — silently, because nothing ever read a frozen
// patcher back.
import assert from 'node:assert/strict';
import test from 'node:test';
import { entryBytes, parseContainer, readPatcher } from './amxd-container.mjs';
import { buildContainer } from './amxd-writer.mjs';
import {
  VARIABLE_BOXES,
  frozenBankDrift,
  frozenPatcherBoxTexts,
  frozenPatcherEdges,
  frozenPatcherMenuEnums,
  patcherEdges,
  syncFrozenPatcher,
  unexplainedBoxDrift,
} from './amxd-patcher-sync.mjs';

const SERVER = 'arranger-s10-server-1.mjs';
const BRIDGE = 'arranger-s10-v8-bridge-1.js';
const DEPENDENCIES = [
  { name: SERVER, body: 'SERVER-PAYLOAD-BYTES\nsecond line\n' },
  { name: BRIDGE, body: 'BRIDGE-PAYLOAD-BYTES\n' },
];

function patcher({
  transport = 'prepend transport_clock',
  node = SERVER,
  status = 'ready',
  tickTo = 'obj-v8',
} = {}) {
  return {
    patcher: {
      lines: [
        // obj-route:2 fans out to three destinations, exactly as the real
        // patcher does. An earlier draft keyed connections by source outlet,
        // so these collapsed into one and the tool reported drift on a device
        // that matched perfectly.
        { patchline: { destination: ['obj-prepend', 0], source: ['obj-route', 2] } },
        { patchline: { destination: ['obj-probe', 0], source: ['obj-route', 2] } },
        { patchline: { destination: ['obj-plan-ready-bang', 0], source: ['obj-route', 2] } },
        { patchline: { destination: ['obj-transport-prepend', 0], source: ['obj-plugsync', 6] } },
        { patchline: { destination: [tickTo, 0], source: ['obj-transport-prepend', 0] } },
      ],
      boxes: [
        { box: { id: 'obj-v8', maxclass: 'v8', text: `v8 ${BRIDGE}` } },
        { box: { id: 'obj-node', maxclass: 'newobj', text: `node.script ${node} @autostart 1 @watch 0` } },
        { box: { id: 'obj-status', maxclass: 'comment', text: status } },
        { box: { id: 'obj-transport-prepend', maxclass: 'newobj', text: transport } },
        { box: { id: 'obj-plugsync', maxclass: 'newobj', text: 'plugsync~' } },
      ],
    },
  };
}

const container = (overrides) => buildContainer(JSON.stringify(patcher(overrides), null, 4), DEPENDENCIES);

test('a frozen patcher left behind by a rewiring is brought back into step', () => {
  // S10 exactly: the box text AND the connection moved, and repairing only the
  // text leaves a patcher that says transport_clock while still routing to
  // node.script — worse than one that is simply old.
  const stale = container({ transport: 'prepend transport_tick', tickTo: 'obj-node' });
  const source = patcher().patcher;

  assert.deepEqual(unexplainedBoxDrift(stale, source).map(({ id }) => id).sort(), [
    'obj-transport-prepend',
    'obj-transport-prepend:0->obj-node:0',
  ]);

  const { buffer, rewrites } = syncFrozenPatcher(stale, source);
  assert.equal(rewrites.length, 2);
  assert.deepEqual(unexplainedBoxDrift(buffer, source), []);
  assert.equal(frozenPatcherBoxTexts(buffer).get('obj-transport-prepend'), 'prepend transport_clock');
  assert.ok(frozenPatcherEdges(buffer).has('obj-transport-prepend:0->obj-v8:0'));
  assert.ok(!frozenPatcherEdges(buffer).has('obj-transport-prepend:0->obj-node:0'));
});

test('an outlet that fans out is not mistaken for drift', () => {
  const source = patcher().patcher;
  const identical = container();
  assert.equal(patcherEdges(source).size, 5, 'three of these share one source outlet');
  assert.deepEqual(unexplainedBoxDrift(identical, source), []);
  const { rewrites, buffer } = syncFrozenPatcher(identical, source);
  assert.deepEqual(rewrites, []);
  assert.ok(buffer.equals(identical), 'a matching container is never rewritten');
});

test('the per-build boxes are left alone, and so is every payload', () => {
  // The harness container names a different payload and shows a different
  // status; neither is drift. Rewriting them would break the very container
  // whose wiring we are repairing.
  const harness = container({
    transport: 'prepend transport_tick',
    tickTo: 'obj-node',
    node: 'arranger-c5-server-1-test.mjs',
    status: 'c10-v8-bridge-3 lom.invalid_path',
  });
  const before = parseContainer(harness);
  const { buffer } = syncFrozenPatcher(harness, patcher().patcher);
  const after = parseContainer(buffer);
  const texts = frozenPatcherBoxTexts(buffer);

  assert.deepEqual(VARIABLE_BOXES, ['obj-v8', 'obj-node', 'obj-status']);
  assert.match(texts.get('obj-node'), /arranger-c5-server-1-test\.mjs/u);
  assert.equal(texts.get('obj-status'), 'c10-v8-bridge-3 lom.invalid_path');

  for (const [index, entry] of before.entries.entries()) {
    if (index === 0) continue;
    assert.equal(after.entries[index].name, entry.name);
    assert.deepEqual(entryBytes(buffer, after, after.entries[index]), entryBytes(harness, before, entry));
  }
});

// 2026-09-19: the Source Bank grew from six MIDI to eight. The Monitor
// live.menu's items live in saved parameter attributes, not box text, so the
// text-and-edges sync carried nothing and the frozen device still offered six
// picks while the patcher said eight. Max serialises the array on one line.
function menuPatcher(items) {
  const source = patcher();
  source.patcher.boxes.push({
    box: {
      id: 'obj-control-monitor',
      maxclass: 'live.menu',
      parameter_enable: 1,
      saved_attribute_attributes: {
        valueof: {
          parameter_enum: [...items],
          parameter_initial: [0],
          parameter_longname: 'Monitor',
          parameter_mmax: items.length - 1,
          parameter_modmode: 0,
          parameter_shortname: 'Monitor',
          parameter_type: 2,
        },
      },
    },
  });
  // A second parameter with the same max, as the real patcher's dials carry:
  // the rewrite must stay inside the menu's own box.
  source.patcher.boxes.push({
    box: {
      id: 'obj-dial-1',
      maxclass: 'live.dial',
      saved_attribute_attributes: { valueof: { parameter_mmax: 6, parameter_type: 0 } },
    },
  });
  return source;
}

const menuContainer = (items) => {
  const compact = JSON.stringify(menuPatcher(items), null, 4)
    .replace(/"parameter_enum": \[[^\]]*\]/u, (whole) => `"parameter_enum": [ ${JSON.parse(whole.slice(whole.indexOf('['))).map((item) => JSON.stringify(item)).join(', ')} ]`);
  return buildContainer(compact, DEPENDENCIES);
};

test('a frozen menu that still offers six MIDI picks takes the patcher\'s eight, and only its own max moves', () => {
  const six = ['Off', 'MIDI 1', 'MIDI 2', 'MIDI 3', 'MIDI 4', 'MIDI 5', 'MIDI 6'];
  const eight = [...six, 'MIDI 7', 'MIDI 8'];
  const stale = menuContainer(six);
  const source = menuPatcher(eight).patcher;
  assert.deepEqual(unexplainedBoxDrift(stale, source).map(({ id }) => id), ['obj-control-monitor menu']);

  const { buffer, rewrites } = syncFrozenPatcher(stale, source);
  assert.deepEqual(rewrites, [{
    id: 'obj-control-monitor menu',
    from: `${six.join(' | ')} (mmax 6)`,
    to: `${eight.join(' | ')} (mmax 8)`,
  }]);
  const after = frozenPatcherMenuEnums(buffer);
  assert.deepEqual(after.get('obj-control-monitor'), { items: eight, mmax: 8 });
  assert.equal(JSON.parse(JSON.stringify([...after])).length, 1, 'the dial carries no enum');
  const json = JSON.parse(readPatcher(buffer, parseContainer(buffer)).json.toString('utf8'));
  assert.equal(json.patcher.boxes.find(({ box }) => box.id === 'obj-dial-1').box.saved_attribute_attributes.valueof.parameter_mmax, 6, 'the dial\'s max is untouched');
  assert.deepEqual(unexplainedBoxDrift(buffer, source), []);
  const again = syncFrozenPatcher(buffer, source);
  assert.deepEqual(again.rewrites, []);
  assert.ok(again.buffer.equals(buffer), 'idempotent');
});

test('a container already in step is byte-identical, twice over', () => {
  const source = patcher().patcher;
  const current = container();
  const first = syncFrozenPatcher(current, source);
  assert.deepEqual(first.rewrites, []);
  assert.ok(first.buffer.equals(current));

  const repaired = syncFrozenPatcher(
    container({ transport: 'prepend transport_tick', tickTo: 'obj-node' }),
    source,
  ).buffer;
  const again = syncFrozenPatcher(repaired, source);
  assert.deepEqual(again.rewrites, []);
  assert.ok(again.buffer.equals(repaired), 'idempotent');
});

test('an ambiguous rewrite is refused rather than guessed at', () => {
  // Two boxes carrying identical text: a substitution could land on either, so
  // the tool must refuse instead of silently rewriting the wrong one.
  const ambiguous = buildContainer(JSON.stringify({
    patcher: {
      lines: [],
      boxes: [
        { box: { id: 'obj-transport-prepend', maxclass: 'newobj', text: 'prepend transport_tick' } },
        { box: { id: 'obj-decoy', maxclass: 'newobj', text: 'prepend transport_tick' } },
      ],
    },
  }, null, 4), DEPENDENCIES);
  assert.throws(
    () => syncFrozenPatcher(ambiguous, patcher().patcher),
    (error) => /appears 2 times/u.test(error.message) && /refusing an ambiguous rewrite/u.test(error.message),
  );
});

// S2R walk fix 3: every committed container carried one saved bank while the
// source declared two, and the wiring sync (texts and edges) never looked.
test('a frozen container that lost a parameter bank is drift a release refuses on', () => {
  const banks = {
    0: { index: 0, name: 'Transport', parameters: ['Param 1', '-'], buttons: ['-', 'Start'] },
    1: { index: 1, name: 'Performance', parameters: ['Param 1', 'Monitor'], buttons: ['-', 'Open Editor'] },
  };
  const withBanks = (parameterbanks) => {
    const source = patcher();
    source.patcher.parameters = { parameterbanks };
    return source;
  };
  const source = withBanks(banks).patcher;
  const complete = buildContainer(JSON.stringify(withBanks(banks), null, 4), DEPENDENCIES);
  assert.deepEqual(frozenBankDrift(complete, source), []);
  const transportOnly = buildContainer(JSON.stringify(withBanks({ 0: banks[0] }), null, 4), DEPENDENCIES);
  assert.deepEqual(frozenBankDrift(transportOnly, source).map(({ id, frozen }) => ({ id, frozen })), [
    { id: 'bank 1 (Performance)', frozen: '(absent)' },
  ]);
  const renamed = buildContainer(JSON.stringify(withBanks({
    ...banks, 1: { ...banks[1], buttons: ['-', '-'] },
  }), null, 4), DEPENDENCIES);
  assert.deepEqual(frozenBankDrift(renamed, source).map(({ id }) => id), ['bank 1 (Performance)']);
  // Box-and-edge drift stays what it was: a bank is not a box.
  assert.deepEqual(unexplainedBoxDrift(transportOnly, source), []);
});

