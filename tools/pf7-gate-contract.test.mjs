// PF7: the transport feed into node.script is gated until the runtime says it
// is ready. Pinned against the source patcher, which the frozen containers are
// synced to by release:refresh step 3c.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import {
  GATE_ID,
  NODE_ID,
  ROUTE_ID,
  applyTransportGate,
  nodeBoundTransportPrepends,
} from './apply-pf7-gate.mjs';

const patch = JSON.parse(await readFile('device/Arranger.maxpat', 'utf8'));
const { patcher } = patch;
const lines = (patcher.lines ?? []).map(({ patchline }) => patchline);
const box = (id) => patcher.boxes.find((entry) => entry.box.id === id)?.box;
const wired = (source, destination) => lines.some((line) => (
  line.source[0] === source[0] && line.source[1] === source[1]
  && line.destination[0] === destination[0] && line.destination[1] === destination[1]
));

test('every node-bound transport prepend feeds the gate, and only the gate feeds node.script with them', () => {
  const prepends = nodeBoundTransportPrepends(patcher);
  assert.deepEqual(prepends.sort(), [
    'obj-transport-bar-prepend',
    'obj-transport-beat-prepend',
    'obj-transport-flags-prepend',
    'obj-transport-fraction-prepend',
    'obj-transport-signature-prepend',
  ]);
  assert.equal(box(GATE_ID)?.text, 'gate');
  for (const id of prepends) {
    assert.ok(wired([id, 0], [GATE_ID, 1]), `${id} -> gate data inlet`);
    assert.equal(wired([id, 0], [NODE_ID, 0]), false, `${id} no longer reaches node.script directly`);
  }
  assert.ok(wired([GATE_ID, 0], [NODE_ID, 0]), 'gate -> node.script');
});

test('the gate opens and closes on the runtime\'s own runtime_ready message', () => {
  assert.equal(box(ROUTE_ID)?.text, 'route runtime_ready');
  assert.ok(wired([NODE_ID, 0], [ROUTE_ID, 0]), 'node.script messages -> route');
  assert.ok(wired([ROUTE_ID, 0], [GATE_ID, 0]), 'route runtime_ready -> gate control inlet');
});

test('the transport_clock prepend still feeds the v8 bridge, which holds its own ticks', () => {
  assert.ok(wired(['obj-transport-prepend', 0], ['obj-v8', 0]));
  assert.equal(nodeBoundTransportPrepends(patcher).includes('obj-transport-prepend'), false);
});

test('applying the gate twice is a no-op', () => {
  const copy = structuredClone(patcher);
  applyTransportGate(copy);
  const once = JSON.stringify(copy);
  applyTransportGate(copy);
  assert.equal(JSON.stringify(copy), once);
});
