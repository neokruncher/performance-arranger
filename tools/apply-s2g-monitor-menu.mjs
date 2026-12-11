// S2g: a Monitor encoder on the Performance bank.
//
// One `live.menu` parameter, Monitor (Off, MIDI 1 … MIDI 6), on encoder slot
// 2 of the Performance bank. Its index outlet feeds node.script as
// `controller_monitor <index>` through a [prepend], exactly as the two dials
// reach it as `controller_param`; the runtime maps the index onto the
// `monitor` verb with `midi` only. The reflection path runs the other way:
// the runtime's `monitor_menu <index>` leaves node.script's message outlet,
// [route monitor_menu] strips the selector, [prepend set] turns it into
// `set <index>`, which moves a live.menu without output — so the Push display
// follows the rail, the Push button and every clear, and never re-triggers
// the selection it is showing.
//
// Generated rather than hand-edited, in the shape of tools/apply-pf7-gate.mjs,
// and safe to run more than once. tools/s2g-monitor-menu-contract.test.mjs
// pins the wiring; tools/shell-contract.test.mjs pins the banks.
import { readFile, writeFile } from 'node:fs/promises';
import {
  ACTION_PARAMETER_SPECS,
  MENU_PARAMETER_SPECS,
  PERFORMANCE_BANK,
  PERFORMANCE_BANK_EDIT_MESSAGE,
  TRANSPORT_BANK,
  UTILITY_PARAMETER_SPECS,
} from '../device/src/controller-params.js';

const FILE = new URL('../device/Arranger.maxpat', import.meta.url);
const [MONITOR_SPEC] = MENU_PARAMETER_SPECS;
export const MENU_ID = `obj-control-${MONITOR_SPEC.id}`;
export const PREPEND_ID = `obj-prepend-${MONITOR_SPEC.id}`;
export const ROUTE_ID = 'obj-s2g-monitor-menu-route';
export const SET_ID = 'obj-s2g-monitor-menu-set';
export const NODE_ID = 'obj-node';

// The box shapes copy the M4L live.menu snippet shipped with Live's Max
// (numoutlets 3: index, symbol, raw value) and the V7 parameter attributes
// the other obj-control-* boxes carry (initial 0, mmax = items - 1, modmode 0).
const menuBox = (spec) => ({
  box: {
    id: MENU_ID,
    maxclass: 'live.menu',
    numinlets: 1,
    numoutlets: 3,
    outlettype: ['', '', 'float'],
    parameter_enable: 1,
    patching_rect: [640.0, 270.0, 100.0, 15.0],
    saved_attribute_attributes: {
      valueof: {
        parameter_enum: [...spec.items],
        parameter_initial: [0],
        parameter_longname: spec.name,
        parameter_mmax: spec.items.length - 1,
        parameter_modmode: 0,
        parameter_shortname: spec.name,
        parameter_type: 2,
      },
    },
    varname: `arranger_${MENU_ID}`,
  },
});

const newobj = (id, text, rect, numinlets, numoutlets) => ({
  box: {
    id,
    maxclass: 'newobj',
    numinlets,
    numoutlets,
    outlettype: Array(numoutlets).fill(''),
    patching_rect: rect,
    text,
  },
});

export function applyMonitorMenu(patcher) {
  const spec = MONITOR_SPEC;
  if (!patcher.boxes.some(({ box }) => box.id === NODE_ID)) throw new Error(`S2g: ${NODE_ID} not found`);
  const existing = new Set(patcher.boxes.map(({ box }) => box.id));
  const additions = [];
  if (!existing.has(MENU_ID)) additions.push(menuBox(spec));
  if (!existing.has(PREPEND_ID)) {
    additions.push(newobj(PREPEND_ID, `prepend controller_${spec.verb}`, [640.0, 300.0, 166.0, 22.0], 1, 1));
  }
  if (!existing.has(ROUTE_ID)) {
    additions.push(newobj(ROUTE_ID, 'route monitor_menu', [900.0, 300.0, 120.0, 22.0], 1, 2));
  }
  if (!existing.has(SET_ID)) {
    additions.push(newobj(SET_ID, 'prepend set', [900.0, 330.0, 80.0, 22.0], 1, 1));
  }
  patcher.boxes = patcher.boxes.concat(additions);

  // The committed menu box keeps its items and name in step with the spec.
  const menu = patcher.boxes.find(({ box }) => box.id === MENU_ID).box;
  const valueof = menu.saved_attribute_attributes.valueof;
  valueof.parameter_enum = [...spec.items];
  valueof.parameter_mmax = spec.items.length - 1;
  valueof.parameter_longname = spec.name;
  valueof.parameter_shortname = spec.name;

  const lines = patcher.lines ?? [];
  const has = (source, destination) => lines.some(({ patchline }) => (
    patchline.source[0] === source[0] && patchline.source[1] === source[1]
    && patchline.destination[0] === destination[0] && patchline.destination[1] === destination[1]
  ));
  const add = (source, destination) => {
    if (!has(source, destination)) lines.push({ patchline: { destination, source } });
  };
  add([MENU_ID, 0], [PREPEND_ID, 0]);
  add([PREPEND_ID, 0], [NODE_ID, 0]);
  add([NODE_ID, 0], [ROUTE_ID, 0]);
  add([ROUTE_ID, 0], [SET_ID, 0]);
  add([SET_ID, 0], [MENU_ID, 0]);
  patcher.lines = lines;

  for (const { box } of patcher.boxes) {
    if (box.id === 'obj-configure-banks') box.text = PERFORMANCE_BANK_EDIT_MESSAGE;
  }
  for (const entry of [...ACTION_PARAMETER_SPECS, ...UTILITY_PARAMETER_SPECS, ...MENU_PARAMETER_SPECS]) {
    patcher.parameters[`obj-control-${entry.id}`] = [entry.name, entry.name, 0];
  }
  patcher.parameters.parameterbanks = {
    0: { index: 0, name: TRANSPORT_BANK.name, parameters: [...TRANSPORT_BANK.encoders], buttons: [...TRANSPORT_BANK.buttons] },
    1: { index: 1, name: PERFORMANCE_BANK.name, parameters: [...PERFORMANCE_BANK.encoders], buttons: [...PERFORMANCE_BANK.buttons] },
  };
  return { added: additions.map(({ box }) => box.id), menu: MENU_ID, prepend: PREPEND_ID, route: ROUTE_ID, set: SET_ID };
}

if (process.argv[1] === new URL(import.meta.url).pathname) {
  const patch = JSON.parse(await readFile(FILE, 'utf8'));
  const result = applyMonitorMenu(patch.patcher);
  await writeFile(FILE, `${JSON.stringify(patch, null, '\t')}\n`);
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
}
