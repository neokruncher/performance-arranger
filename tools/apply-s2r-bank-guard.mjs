// S2R walk fix 3 (2026-09-09): the Performance bank must exist before it can
// be edited.
//
// live.banks `edit` edits an existing bank; `new` creates one. The patcher's
// loadbang has always sent `edit 0 Transport …, edit 1 Performance …`, and
// every frozen container ever committed carries bank 0 alone, so on Push 3
// the second `edit` was a no-op and the maintainer saw one bank: Start, Pause, Restart
// Set, Previous, Next, Panic, Restart Song — no Open Editor, no Monitor
// encoder, no Sound Check (the VR G3 line was mis-signed on that). The guard:
//
//   thisdevice → delay 1500 → [t b b]
//     right: [getcount( → live.banks → [route count] → [if $i1 < 2 then bang]
//            → [new 1 Performance …( → live.banks
//     left:  [edit 0 …, edit 1 …( → live.banks            (as before)
//
// `t b b` fires right first, so the bank exists by the time the edit lands;
// a device whose saved state already holds two banks skips the `new`, so a
// refreeze after this never doubles the bank. tools/shell-contract.test.mjs
// pins the wiring and both messages; tools/amxd-patcher-sync.mjs's
// `frozenBankDrift` refuses a release whose frozen container lost a bank.
//
// Generated rather than hand-edited, in the shape of
// tools/apply-s2g-monitor-menu.mjs, and safe to run more than once.
import { readFile, writeFile } from 'node:fs/promises';
import process from 'node:process';
import {
  PERFORMANCE_BANK_EDIT_MESSAGE,
  PERFORMANCE_BANK_NEW_MESSAGE,
} from '../device/src/controller-params.js';

const FILE = new URL('../device/Arranger.maxpat', import.meta.url);

export const BANKS_ID = 'obj-banks';
export const DELAY_ID = 'obj-delay-banks';
export const EDIT_ID = 'obj-configure-banks';
export const TRIGGER_ID = 'obj-banks-trigger';
export const GETCOUNT_ID = 'obj-banks-getcount';
export const COUNT_ROUTE_ID = 'obj-banks-count';
export const NEEDS_BANK_ID = 'obj-banks-needs-performance';
export const NEW_ID = 'obj-create-performance-bank';

const box = (id, maxclass, text, rect, numinlets, numoutlets, outlettype) => ({
  box: {
    id,
    maxclass,
    numinlets,
    numoutlets,
    outlettype,
    patching_rect: rect,
    text,
  },
});

export function applyBankGuard(patcher) {
  for (const id of [BANKS_ID, DELAY_ID, EDIT_ID]) {
    if (!patcher.boxes.some((entry) => entry.box.id === id)) throw new Error(`S2R bank guard: ${id} not found`);
  }
  const existing = new Set(patcher.boxes.map((entry) => entry.box.id));
  const additions = [];
  if (!existing.has(TRIGGER_ID)) additions.push(box(TRIGGER_ID, 'newobj', 't b b', [590.0, 170.0, 40.0, 22.0], 1, 2, ['bang', 'bang']));
  if (!existing.has(GETCOUNT_ID)) additions.push(box(GETCOUNT_ID, 'message', 'getcount', [680.0, 190.0, 60.0, 22.0], 2, 1, ['']));
  if (!existing.has(COUNT_ROUTE_ID)) additions.push(box(COUNT_ROUTE_ID, 'newobj', 'route count', [680.0, 230.0, 80.0, 22.0], 1, 2, ['', '']));
  if (!existing.has(NEEDS_BANK_ID)) additions.push(box(NEEDS_BANK_ID, 'newobj', 'if $i1 < 2 then bang', [680.0, 260.0, 130.0, 22.0], 1, 1, ['']));
  if (!existing.has(NEW_ID)) additions.push(box(NEW_ID, 'message', PERFORMANCE_BANK_NEW_MESSAGE, [680.0, 290.0, 900.0, 22.0], 2, 1, ['']));
  patcher.boxes = patcher.boxes.concat(additions);

  // Both messages derive from controller-params, never typed here.
  for (const { box: entry } of patcher.boxes) {
    if (entry.id === EDIT_ID) entry.text = PERFORMANCE_BANK_EDIT_MESSAGE;
    if (entry.id === NEW_ID) entry.text = PERFORMANCE_BANK_NEW_MESSAGE;
  }

  const lines = patcher.lines ?? [];
  const same = (a, b) => a[0] === b[0] && a[1] === b[1];
  const has = (source, destination) => lines.some(({ patchline }) => (
    same(patchline.source, source) && same(patchline.destination, destination)
  ));
  const add = (source, destination) => {
    if (!has(source, destination)) lines.push({ patchline: { destination, source } });
  };
  // The delay used to feed the edit message directly; the trigger sits between.
  const direct = lines.findIndex(({ patchline }) => (
    same(patchline.source, [DELAY_ID, 0]) && same(patchline.destination, [EDIT_ID, 0])
  ));
  if (direct >= 0) lines.splice(direct, 1);
  add([DELAY_ID, 0], [TRIGGER_ID, 0]);
  add([TRIGGER_ID, 1], [GETCOUNT_ID, 0]);
  add([GETCOUNT_ID, 0], [BANKS_ID, 0]);
  add([BANKS_ID, 0], [COUNT_ROUTE_ID, 0]);
  add([COUNT_ROUTE_ID, 0], [NEEDS_BANK_ID, 0]);
  add([NEEDS_BANK_ID, 0], [NEW_ID, 0]);
  add([NEW_ID, 0], [BANKS_ID, 0]);
  add([TRIGGER_ID, 0], [EDIT_ID, 0]);
  patcher.lines = lines;
  return { added: additions.map((entry) => entry.box.id) };
}

if (process.argv[1] === new URL(import.meta.url).pathname) {
  const patch = JSON.parse(await readFile(FILE, 'utf8'));
  const result = applyBankGuard(patch.patcher);
  await writeFile(FILE, `${JSON.stringify(patch, null, '\t')}\n`);
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
}
