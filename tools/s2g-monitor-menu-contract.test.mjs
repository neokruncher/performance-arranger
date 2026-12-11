// S2g: a Monitor encoder on the Performance bank. One `live.menu` parameter
// (Off, MIDI 1 … MIDI 6) on encoder slot 2, wired through the existing
// controller path as the `monitor` verb with `midi` only, and reflected back
// from the runtime with `set` so the Push display agrees with the rail.
// Pinned against the source patcher, which the frozen containers are synced
// to by release:refresh step 3c.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import {
  MENU_PARAMETER_SPECS,
  PERFORMANCE_BANK,
  PERFORMANCE_BANK_EDIT_MESSAGE,
  TRANSPORT_BANK,
  controllerMonitorCommand,
  monitorMenuIndex,
} from '../device/src/controller-params.js';
import { STANDARD_RIG_PROFILE } from '../core/setup/rig-profile.js';
import { createStarterShow } from '../core/model/starter.js';
import {
  MENU_ID,
  NODE_ID,
  PREPEND_ID,
  ROUTE_ID,
  SET_ID,
  applyMonitorMenu,
} from './apply-s2g-monitor-menu.mjs';

const patch = JSON.parse(await readFile('device/Arranger.maxpat', 'utf8'));
const { patcher } = patch;
const lines = (patcher.lines ?? []).map(({ patchline }) => patchline);
const box = (id) => patcher.boxes.find((entry) => entry.box.id === id)?.box;
const wired = (source, destination) => lines.some((line) => (
  line.source[0] === source[0] && line.source[1] === source[1]
  && line.destination[0] === destination[0] && line.destination[1] === destination[1]
));
const midiSourceIds = STANDARD_RIG_PROFILE.sourceBank
  .filter(({ type }) => type === 'midi')
  .map(({ id }) => id);

test('the Monitor menu spec names Off and one item per MIDI Source of the profile, in order', () => {
  assert.equal(MENU_PARAMETER_SPECS.length, 1);
  const [spec] = MENU_PARAMETER_SPECS;
  assert.equal(spec.id, 'monitor');
  assert.equal(spec.name, 'Monitor');
  assert.equal(spec.verb, 'monitor');
  assert.equal(spec.slot, 2);
  assert.deepEqual([...spec.items], ['Off', ...midiSourceIds.map((_, index) => `MIDI ${index + 1}`)]);
  assert.equal(spec.items.length, midiSourceIds.length + 1);
});

test('the Monitor menu sits on the Performance bank encoder slot 2 and nowhere on Transport', () => {
  assert.equal(PERFORMANCE_BANK.encoders[2], 'Monitor');
  // Panel compaction (2026-10-02): the Param dials are gone; slots 0–1 are free.
  assert.deepEqual([...PERFORMANCE_BANK.encoders], ['-', '-', 'Monitor', '-', '-', '-', '-', '-']);
  assert.deepEqual([...TRANSPORT_BANK.encoders], ['-', '-', '-', '-', '-', '-', '-', '-']);
  assert.match(PERFORMANCE_BANK_EDIT_MESSAGE, /edit 1 Performance 0 - 1 - 2 Monitor 3 - /u);
  assert.match(PERFORMANCE_BANK_EDIT_MESSAGE, /edit 0 Transport 0 - 1 - 2 - /u);
});

test('a menu index maps to the k-th MIDI Source of the Set in profile order, and back', () => {
  const plan = createStarterShow();
  assert.deepEqual(controllerMonitorCommand(plan, 0), { verb: 'monitor', midi: null, audio: [] });
  midiSourceIds.forEach((id, position) => {
    assert.deepEqual(controllerMonitorCommand(plan, position + 1), { verb: 'monitor', midi: id, audio: [] });
    assert.equal(monitorMenuIndex(plan, id), position + 1);
  });
  // Max sends numbers, sometimes as strings or floats; the audio column rides along.
  assert.deepEqual(controllerMonitorCommand(plan, '3', ['source-audio-1']), {
    verb: 'monitor', midi: 'source-midi-3', audio: ['source-audio-1'],
  });
  assert.deepEqual(controllerMonitorCommand(plan, 2.0), { verb: 'monitor', midi: 'source-midi-2', audio: [] });
  assert.equal(monitorMenuIndex(plan, null), 0);
  // An id that is not a MIDI Source of this Set shows as Off rather than lying.
  assert.equal(monitorMenuIndex(plan, 'source-audio-1'), 0);
  assert.equal(monitorMenuIndex(plan, 'source-midi-9'), 0);
  for (const bad of [-1, midiSourceIds.length + 1, 1.5, 'x', undefined, null]) {
    assert.equal(controllerMonitorCommand(plan, bad), null, `index ${bad}`);
  }
  assert.deepEqual(controllerMonitorCommand(null, 0), { verb: 'monitor', midi: null, audio: [] });
  assert.equal(controllerMonitorCommand(null, 1), null, 'no Set, no MIDI Source');
});

test('the patcher carries the Monitor live.menu parameter with the spec\'s items', () => {
  const [spec] = MENU_PARAMETER_SPECS;
  const menu = box(MENU_ID);
  assert.ok(menu, `${MENU_ID} exists`);
  assert.equal(menu.maxclass, 'live.menu');
  assert.equal(menu.parameter_enable, 1);
  assert.equal(menu.numoutlets, 3);
  assert.deepEqual(menu.outlettype, ['', '', 'float']);
  assert.equal(menu.varname, `arranger_${MENU_ID}`);
  const valueof = menu.saved_attribute_attributes.valueof;
  assert.equal(valueof.parameter_longname, spec.name);
  assert.equal(valueof.parameter_shortname, spec.name);
  assert.equal(valueof.parameter_type, 2);
  assert.deepEqual(valueof.parameter_enum, [...spec.items]);
  assert.equal(valueof.parameter_mmax, spec.items.length - 1);
  assert.deepEqual(valueof.parameter_initial, [0]);
  assert.deepEqual(patcher.parameters[MENU_ID], [spec.name, spec.name, 0]);
});

test('the menu index reaches node.script as controller_monitor, as the dials reach it as controller_param', () => {
  assert.equal(box(PREPEND_ID)?.text, 'prepend controller_monitor');
  assert.ok(wired([MENU_ID, 0], [PREPEND_ID, 0]), 'menu index outlet -> prepend');
  assert.ok(wired([PREPEND_ID, 0], [NODE_ID, 0]), 'prepend -> node.script');
  assert.equal(lines.filter((line) => line.source[0] === MENU_ID).length, 1, 'only the index outlet is wired');
});

test('the runtime moves the menu with set, through route monitor_menu, without re-triggering it', () => {
  assert.equal(box(ROUTE_ID)?.text, 'route monitor_menu');
  assert.equal(box(SET_ID)?.text, 'prepend set');
  assert.ok(wired([NODE_ID, 0], [ROUTE_ID, 0]), 'node.script messages -> route monitor_menu');
  assert.ok(wired([ROUTE_ID, 0], [SET_ID, 0]), 'route monitor_menu -> prepend set');
  assert.ok(wired([SET_ID, 0], [MENU_ID, 0]), 'prepend set -> menu');
});

test('the patcher\'s banks and bank-edit message carry the Monitor encoder', () => {
  assert.equal(box('obj-configure-banks')?.text, PERFORMANCE_BANK_EDIT_MESSAGE);
  assert.deepEqual(patcher.parameters.parameterbanks['1'].parameters, [...PERFORMANCE_BANK.encoders]);
  assert.deepEqual(patcher.parameters.parameterbanks['0'].parameters, [...TRANSPORT_BANK.encoders]);
});

test('applying the menu twice is a no-op', () => {
  const copy = structuredClone(patcher);
  applyMonitorMenu(copy);
  const once = JSON.stringify(copy);
  applyMonitorMenu(copy);
  assert.equal(JSON.stringify(copy), once);
  assert.equal(once, JSON.stringify(patcher), 'the committed patcher already carries the result');
});
