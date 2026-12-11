// V7 (maintainer, 2026-09-07): "we don't need device buttons on the Max device except
// Open Editor, since the web page and Push do everything."
//
// This regenerates the control section of `device/Arranger.maxpat` from the
// specs in device/src/controller-params.js rather than editing the JSON by
// hand, so the patcher, the Push banks, the Max parameter registry and the code
// cannot disagree. tools/shell-contract.test.mjs pins the result.
//
// Safe to run more than once: it removes what the specs no longer name and adds
// what they do.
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
const patch = JSON.parse(await readFile(FILE, 'utf8'));
const patcher = patch.patcher;

const keptControls = new Set([
  ...ACTION_PARAMETER_SPECS.map(({ id }) => `obj-control-${id}`),
  ...UTILITY_PARAMETER_SPECS.map(({ id }) => `obj-control-${id}`),
  // S2g: the Monitor menu (tools/apply-s2g-monitor-menu.mjs) is a control too.
  ...MENU_PARAMETER_SPECS.map(({ id }) => `obj-control-${id}`),
  'obj-control-param-1',
  'obj-control-param-2',
]);
const keptMessages = new Set(ACTION_PARAMETER_SPECS.map(({ id }) => `obj-message-${id}`));

const drop = new Set();
for (const { box } of patcher.boxes) {
  const id = String(box.id ?? '');
  // Every panel button goes. Open Editor's textbutton has its own id and stays.
  if (id.startsWith('obj-panel-')) drop.add(id);
  if (id.startsWith('obj-control-') && !keptControls.has(id)) drop.add(id);
  if (id.startsWith('obj-message-') && !keptMessages.has(id)) drop.add(id);
}

const existing = new Set(patcher.boxes.map(({ box }) => box.id));
const nodeId = patcher.boxes
  .find(({ box }) => box.maxclass === 'newobj' && String(box.text).startsWith('node.script'))?.box.id;
const openEditorMessageId = patcher.boxes
  .find(({ box }) => box.maxclass === 'message' && box.text === 'open_editor')?.box.id;
if (!nodeId || !openEditorMessageId) throw new Error('V7: expected node.script and open_editor boxes');

const parameterButton = (id, name, x) => ({
  box: {
    id,
    maxclass: 'live.button',
    numinlets: 1,
    numoutlets: 1,
    outlettype: ['bang'],
    parameter_enable: 1,
    patching_rect: [x, 270.0, 20.0, 20.0],
    saved_attribute_attributes: {
      valueof: {
        parameter_button_mode: 'Trigger',
        parameter_enum: ['off', 'on'],
        parameter_initial: [0],
        parameter_longname: name,
        parameter_mmax: 1,
        parameter_modmode: 0,
        parameter_shortname: name,
        parameter_type: 2,
      },
    },
    varname: `arranger_${id}`,
  },
});

const additions = [];
const newLines = [];
let x = 460.0;
for (const spec of ACTION_PARAMETER_SPECS) {
  const controlId = `obj-control-${spec.id}`;
  const messageId = `obj-message-${spec.id}`;
  if (!existing.has(controlId)) {
    additions.push(parameterButton(controlId, spec.name, x));
    x += 30;
  }
  if (!existing.has(messageId)) {
    additions.push({
      box: {
        id: messageId,
        maxclass: 'message',
        numinlets: 2,
        numoutlets: 1,
        outlettype: [''],
        patching_rect: [x, 300.0, 160.0, 22.0],
        text: `controller ${spec.verb}`,
      },
    });
    newLines.push({ patchline: { destination: [messageId, 0], source: [controlId, 0] } });
    newLines.push({ patchline: { destination: [nodeId, 0], source: [messageId, 0] } });
  }
}
for (const spec of UTILITY_PARAMETER_SPECS) {
  const controlId = `obj-control-${spec.id}`;
  if (existing.has(controlId)) continue;
  additions.push(parameterButton(controlId, spec.name, x));
  x += 30;
  // Straight to the message the panel button already fires — one path, so the
  // two surfaces cannot open different URLs.
  newLines.push({ patchline: { destination: [openEditorMessageId, 0], source: [controlId, 0] } });
}

patcher.boxes = patcher.boxes.filter(({ box }) => !drop.has(box.id)).concat(additions);
patcher.lines = (patcher.lines ?? [])
  .filter(({ patchline }) => !drop.has(patchline.source[0]) && !drop.has(patchline.destination[0]))
  .concat(newLines);

for (const { box } of patcher.boxes) {
  if (box.id === 'obj-configure-banks') box.text = PERFORMANCE_BANK_EDIT_MESSAGE;
}

for (const id of drop) delete patcher.parameters[id];
for (const spec of [...ACTION_PARAMETER_SPECS, ...UTILITY_PARAMETER_SPECS]) {
  patcher.parameters[`obj-control-${spec.id}`] = [spec.name, spec.name, 0];
}
patcher.parameters.parameterbanks = {
  0: { index: 0, name: TRANSPORT_BANK.name, parameters: [...TRANSPORT_BANK.encoders], buttons: [...TRANSPORT_BANK.buttons] },
  1: { index: 1, name: PERFORMANCE_BANK.name, parameters: [...PERFORMANCE_BANK.encoders], buttons: [...PERFORMANCE_BANK.buttons] },
};

await writeFile(FILE, `${JSON.stringify(patch, null, '\t')}\n`);
console.log(`dropped ${drop.size} boxes, added ${additions.length}, wired ${newLines.length} lines`);
