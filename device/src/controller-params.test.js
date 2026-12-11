import assert from 'node:assert/strict';
import test from 'node:test';
import {
  ACTION_PARAMETER_SPECS,
  MENU_PARAMETER_SPECS,
  PERFORMANCE_BANK,
  PERFORMANCE_BANK_EDIT_MESSAGE,
  TRANSPORT_BANK,
  UTILITY_PARAMETER_SPECS,
} from './controller-params.js';

test('the standard Push bank has stable names and preserves its reserved exit button', () => {
  // V7 (maintainer, 2026-09-07): Cancel and Re-record are gone as controls; Restart
  // Song replaces them, and Open Editor becomes a parameter so Push can reach
  // it at all — it was a bare textbutton before, invisible to a controller.
  // PF6 / PF7 (maintainer, 2026-09-08): Restart Set, Hold Section, Skip Section;
  // PF4's Sound Check joins the Performance bank's free slot.
  // S2g: the Monitor menu takes the Performance bank's encoder slot 2 — Off
  // and one item per MIDI Source of the profile; the Transport bank is unchanged.
  assert.deepEqual(ACTION_PARAMETER_SPECS.map(({ name }) => name), [
    'Start', 'Pause / Resume', 'Restart Set', 'Previous Song', 'Next Song', 'Restart Song',
    'Hold Section', 'Continue', 'Skip Section', 'Panic', 'Sound Check',
  ]);
  assert.deepEqual(UTILITY_PARAMETER_SPECS.map(({ name }) => name), ['Open Editor']);
  assert.deepEqual(MENU_PARAMETER_SPECS.map(({ id, name, verb, slot, items }) => ({ id, name, verb, slot, items: [...items] })), [{
    id: 'monitor',
    name: 'Monitor',
    verb: 'monitor',
    slot: 2,
    items: ['Off', 'MIDI 1', 'MIDI 2', 'MIDI 3', 'MIDI 4', 'MIDI 5', 'MIDI 6', 'MIDI 7', 'MIDI 8'],
  }]);
  assert.deepEqual(PERFORMANCE_BANK, {
    name: 'Performance',
    encoders: ['-', '-', 'Monitor', '-', '-', '-', '-', '-'],
    // T7 (maintainer, 2026-09-10): Skip Section and Sound Check off the bank.
    buttons: ['-', 'Hold Section', 'Continue', 'Restart Song', 'Open Editor', 'Panic', '-', '-'],
  });
  // Restart Song sits on both banks on purpose: it is what a performer reaches
  // for mid-Song, and having to change bank to find it is the hunt V2 ended.
  assert.deepEqual(TRANSPORT_BANK, {
    name: 'Transport',
    encoders: ['-', '-', '-', '-', '-', '-', '-', '-'],
    buttons: [
      '-', 'Start', 'Pause / Resume', 'Restart Set', 'Previous Song', 'Next Song', 'Panic', 'Restart Song',
    ],
  });
  // Derived from the banks above rather than typed twice, so the two cannot
  // disagree — but still pinned here, because this string is what the device
  // actually sends to live.banks.
  assert.equal(
    PERFORMANCE_BANK_EDIT_MESSAGE,
    'edit 0 Transport 0 - 1 - 2 - 3 - 4 - 5 - 6 - 7 - '
      + '@buttons 0 - 1 Start 2 "Pause / Resume" 3 "Restart Set" 4 "Previous Song" 5 "Next Song" '
      + '6 Panic 7 "Restart Song", '
      + 'edit 1 Performance 0 - 1 - 2 Monitor 3 - 4 - 5 - 6 - 7 - '
      + '@buttons 0 - 1 "Hold Section" 2 Continue 3 "Restart Song" 4 "Open Editor" 5 Panic 6 - 7 -',
  );
});

