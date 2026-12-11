// PF7: gate the transport feed until the runtime is ready, and carry PF4's
// Sound Check and PF6's names into the Push banks.
//
// On 2026-09-08 the Max console flooded with "node.script: not ready" lines at
// every Set open: plugsync~ starts on device load and its five transport
// prepends (bar, beat, fraction, signature, flags) reach node.script before the
// script can take a message. This puts one [gate] between those prepends and
// node.script, opened by the runtime's own `runtime_ready 1` and closed by its
// `runtime_ready 0`, through a [route runtime_ready] fed from node.script's
// message outlet. The sixth prepend, transport_clock, feeds the v8 bridge,
// which holds its ticks until the runtime has probed it (spike-v8.js).
//
// Generated rather than hand-edited, in the shape of tools/apply-v7-panel.mjs,
// and safe to run more than once. tools/pf7-gate-contract.test.mjs pins the
// wiring; tools/shell-contract.test.mjs pins the banks.
import { readFile, writeFile } from 'node:fs/promises';
import {
  ACTION_PARAMETER_SPECS,
  UTILITY_PARAMETER_SPECS,
} from '../device/src/controller-params.js';

const FILE = new URL('../device/Arranger.maxpat', import.meta.url);
export const GATE_ID = 'obj-pf7-transport-gate';
export const ROUTE_ID = 'obj-pf7-runtime-ready';
export const NODE_ID = 'obj-node';

/** The prepend boxes whose transport messages go to node.script. */
export function nodeBoundTransportPrepends(patcher) {
  const prependIds = new Set(patcher.boxes
    .filter(({ box }) => String(box.text ?? '').startsWith('prepend transport_'))
    .map(({ box }) => box.id));
  const destinations = new Map();
  for (const { patchline } of patcher.lines ?? []) {
    if (!prependIds.has(patchline.source[0])) continue;
    destinations.set(patchline.source[0], patchline.destination[0]);
  }
  return [...prependIds].filter((id) => [NODE_ID, GATE_ID].includes(destinations.get(id)));
}

export function applyTransportGate(patcher) {
  const prepends = nodeBoundTransportPrepends(patcher);
  if (!prepends.length) throw new Error('PF7: no node-bound transport prepends found');
  const existing = new Set(patcher.boxes.map(({ box }) => box.id));
  if (!existing.has(GATE_ID)) {
    patcher.boxes.push({
      box: {
        id: GATE_ID,
        maxclass: 'newobj',
        numinlets: 2,
        numoutlets: 1,
        outlettype: [''],
        patching_rect: [750, 170, 60, 22],
        text: 'gate',
      },
    });
  }
  if (!existing.has(ROUTE_ID)) {
    patcher.boxes.push({
      box: {
        id: ROUTE_ID,
        maxclass: 'newobj',
        numinlets: 1,
        numoutlets: 2,
        outlettype: ['', ''],
        patching_rect: [750, 300, 130, 22],
        text: 'route runtime_ready',
      },
    });
  }
  const lines = (patcher.lines ?? []).filter(({ patchline }) => !(
    // The old direct lines from the prepends to node.script.
    prepends.includes(patchline.source[0]) && patchline.destination[0] === NODE_ID
  ));
  const has = (source, destination) => lines.some(({ patchline }) => (
    patchline.source[0] === source[0] && patchline.source[1] === source[1]
    && patchline.destination[0] === destination[0] && patchline.destination[1] === destination[1]
  ));
  const add = (source, destination) => {
    if (!has(source, destination)) lines.push({ patchline: { destination, source } });
  };
  for (const id of prepends) add([id, 0], [GATE_ID, 1]);
  add([GATE_ID, 0], [NODE_ID, 0]);
  add([NODE_ID, 0], [ROUTE_ID, 0]);
  add([ROUTE_ID, 0], [GATE_ID, 0]);
  patcher.lines = lines;
  return { prepends, gate: GATE_ID, route: ROUTE_ID };
}

/** PF6 names on existing parameter boxes: the panel generator adds boxes but never renames one. */
export function applyParameterNames(patcher) {
  const renamed = [];
  for (const spec of [...ACTION_PARAMETER_SPECS, ...UTILITY_PARAMETER_SPECS]) {
    const box = patcher.boxes.find((entry) => entry.box.id === `obj-control-${spec.id}`)?.box;
    const valueof = box?.saved_attribute_attributes?.valueof;
    if (!valueof) continue;
    if (valueof.parameter_longname !== spec.name || valueof.parameter_shortname !== spec.name) {
      renamed.push(`${box.id}: ${valueof.parameter_longname} -> ${spec.name}`);
      valueof.parameter_longname = spec.name;
      valueof.parameter_shortname = spec.name;
    }
  }
  return renamed;
}

if (process.argv[1] === new URL(import.meta.url).pathname) {
  const patch = JSON.parse(await readFile(FILE, 'utf8'));
  const gate = applyTransportGate(patch.patcher);
  const renamed = applyParameterNames(patch.patcher);
  await writeFile(FILE, `${JSON.stringify(patch, null, '\t')}\n`);
  // The banks, the missing Sound Check parameter and its message box.
  await import('./apply-v7-panel.mjs');
  process.stdout.write(`${JSON.stringify({ gate, renamed }, null, 2)}\n`);
}
