import { STANDARD_RIG_PROFILE } from '../../core/setup/rig-profile.js';

// V7 (maintainer, 2026-09-07): "we don't need device buttons on the Max device except
// Open Editor, since the web page and Push do everything." The panel keeps only
// Open Editor; every action below is reachable from the HUD and from Push, and
// from nowhere else. Panel compaction (maintainer, 2026-10-02): the two Param dials —
// Push encoder targets bound to the plan's first two automation targets, never
// used from the rig — are gone with their `controller_param` path; the `param`
// verb stays a path in core/controllers.
//
// That is safe because a panel button and a Push parameter were always separate
// objects feeding one message — `obj-panel-<id>` (textbutton) and
// `obj-control-<id>` (live.button). Dropping the panel half leaves Push whole.
export const PRIMARY_ACTION_PARAMETER_SPECS = Object.freeze([
  Object.freeze({ id: 'start', name: 'Start', verb: 'start' }),
  Object.freeze({ id: 'toggle', name: 'Pause / Resume', verb: 'toggle' }),
  // PF6 vocabulary: Reset is "Restart Set" on every surface; the verb stays.
  Object.freeze({ id: 'reset', name: 'Restart Set', verb: 'reset' }),
  Object.freeze({ id: 'previous', name: 'Previous Song', verb: 'previous' }),
  Object.freeze({ id: 'next', name: 'Next Song', verb: 'next' }),
  // V2/V7: the control that replaced Re-record. It sits on the Transport bank
  // because that bank is already the maintainer's recovery set — Start, Pause/Resume,
  // Reset, Previous, Next — and this was the one piece missing from it.
  Object.freeze({ id: 'restartsong', name: 'Restart Song', verb: 'restartsong' }),
]);

// Cancel and Re-record are gone from here: V2 removed them from the HUD and V7
// removes their parameters and panel buttons. Their engine paths remain
// reachable, which is why `cancel` and `rerecord` are still in VERB_METHODS —
// a verb is a path, not a button.
export const SECONDARY_ACTION_PARAMETER_SPECS = Object.freeze([
  // PF6: named for the Section they act on.
  Object.freeze({ id: 'hold', name: 'Hold Section', verb: 'hold' }),
  Object.freeze({ id: 'continue', name: 'Continue', verb: 'continue' }),
  Object.freeze({ id: 'skip', name: 'Skip Section', verb: 'skip' }),
  Object.freeze({ id: 'panic', name: 'Panic', verb: 'panic' }),
  // PF4: the Ready-only sound check; from Push it toggles (runtime-main.mjs).
  Object.freeze({ id: 'soundcheck', name: 'Sound Check', verb: 'soundcheck' }),
]);

// Open Editor is not a controller verb — it does not go through `controller X`
// to the runtime, it fires the `open_editor` message. It had no parameter at
// all until now, which is why Push could never reach it: it was a bare
// textbutton, invisible to a controller by construction.
export const UTILITY_PARAMETER_SPECS = Object.freeze([
  Object.freeze({ id: 'openeditor', name: 'Open Editor', message: 'open_editor' }),
]);

export const ACTION_PARAMETER_SPECS = Object.freeze([
  ...PRIMARY_ACTION_PARAMETER_SPECS,
  ...SECONDARY_ACTION_PARAMETER_SPECS,
]);

// S2g: the Push Monitor encoder — a live.menu with Off and one item per MIDI
// Source of the profile, in profile order, on the Performance bank's encoder
// slot 2 (the first free one). It carries the `monitor` verb with `midi` only;
// audio stays a HUD control. The count comes from the profile so a Source
// Bank change cannot leave the menu short.
const MIDI_SOURCE_COUNT = STANDARD_RIG_PROFILE.sourceBank.filter(({ type }) => type === 'midi').length;
export const MENU_PARAMETER_SPECS = Object.freeze([
  Object.freeze({
    id: 'monitor',
    name: 'Monitor',
    verb: 'monitor',
    slot: 2,
    items: Object.freeze(['Off', ...Array.from({ length: MIDI_SOURCE_COUNT }, (_, index) => `MIDI ${index + 1}`)]),
  }),
]);

const BANK_ENCODER_COUNT = 8;
const encoderSlots = (specs) => {
  const slots = Array(BANK_ENCODER_COUNT).fill('-');
  specs.forEach(({ name, slot }) => { slots[slot] = name; });
  return Object.freeze(slots);
};

// Push reserves its first display button as the bank-exit control, and each
// bank holds eight. Both banks carry Restart Song deliberately: it is the
// control a performer reaches for mid-Song, and changing bank to find it is
// exactly the hunt V2 was written to end.
//
// T7 (maintainer, 2026-09-10: "remove both"): Skip Section (PFR: "hide it for
// now") and Sound Check (superseded by the Monitor encoder) leave the bank.
// Their parameters stay on the device; the bank no longer lists them.
export const PERFORMANCE_BANK = Object.freeze({
  name: 'Performance',
  encoders: encoderSlots(MENU_PARAMETER_SPECS),
  buttons: Object.freeze([
    '-', 'Hold Section', 'Continue', 'Restart Song', 'Open Editor', 'Panic', '-', '-',
  ]),
});

export const TRANSPORT_BANK = Object.freeze({
  name: 'Transport',
  encoders: encoderSlots([]),
  buttons: Object.freeze([
    '-', 'Start', 'Pause / Resume', 'Restart Set', 'Previous Song', 'Next Song', 'Panic', 'Restart Song',
  ]),
});

const quoted = (name) => (name.includes(' ') ? `"${name}"` : name);
const bankEdit = (index, bank) => [
  `edit ${index} ${bank.name}`,
  ...bank.encoders.map((name, slot) => `${slot} ${quoted(name)}`),
  '@buttons',
  ...bank.buttons.map((name, slot) => `${slot} ${quoted(name)}`),
].join(' ');

// Derived rather than typed out, so the string and the bank definitions above
// cannot say different things. tools/shell-contract.test.mjs pins the patcher's
// own copy against this, which is what stops the device and the code drifting.
export const PERFORMANCE_BANK_EDIT_MESSAGE = (
  `${bankEdit(0, TRANSPORT_BANK)}, ${bankEdit(1, PERFORMANCE_BANK)}`
);

// S2R walk fix 3 (2026-09-09): `edit` edits an EXISTING bank, and the frozen
// device has only ever carried bank 0 (every committed container since U9),
// so `edit 1 Performance …` was a no-op on every load and Push 3 showed one
// bank — no Open Editor, no Monitor encoder, no Sound Check. `new` creates
// the bank, positional slots 0–7 then `@buttons` 0–7; the patcher sends it
// only when live.banks reports fewer than two banks, so a device that has
// since saved bank 1 is edited, never given a duplicate.
const bankNew = (index, bank) => [
  `new ${index} ${bank.name}`,
  ...bank.encoders.map(quoted),
  '@buttons',
  ...bank.buttons.map(quoted),
].join(' ');
export const PERFORMANCE_BANK_NEW_MESSAGE = bankNew(1, PERFORMANCE_BANK);

// S2g: the Push Monitor menu speaks in indexes — 0 is Off, k the k-th MIDI
// Source of the Set's Source Bank in profile order — while the `monitor` verb
// speaks in Source ids. These two are the whole translation, in both
// directions, so the handler and the reflection cannot count differently.
const planMidiSourceIds = (plan) => (plan?.rig?.sourceBank ?? [])
  .filter(({ type }) => type === 'midi')
  .map(({ id }) => id);

export function controllerMonitorCommand(plan, index, audio = []) {
  const numericIndex = Number(index);
  if (index === null || index === undefined || index === '' || !Number.isInteger(numericIndex) || numericIndex < 0) {
    return null;
  }
  if (numericIndex === 0) return { verb: 'monitor', midi: null, audio: [...audio] };
  const midi = planMidiSourceIds(plan)[numericIndex - 1];
  if (!midi) return null;
  return { verb: 'monitor', midi, audio: [...audio] };
}

export function monitorMenuIndex(plan, midi) {
  if (typeof midi !== 'string') return 0;
  return planMidiSourceIds(plan).indexOf(midi) + 1;
}
