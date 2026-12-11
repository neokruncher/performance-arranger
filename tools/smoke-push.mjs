import {
  PERFORMANCE_BANK,
  PRIMARY_ACTION_PARAMETER_SPECS,
  SECONDARY_ACTION_PARAMETER_SPECS,
  TRANSPORT_BANK,
} from '../device/src/controller-params.js';

const primary = PRIMARY_ACTION_PARAMETER_SPECS.map(({ name }) => name).concat('Panic').join(', ');
const secondary = SECONDARY_ACTION_PARAMETER_SPECS.map(({ name }) => name).join(', ');
process.stdout.write(`Gate G3 — standard Push device-bank acceptance\n\n`);
process.stdout.write(`1. Confirm the connected model (Push 2 or Push 3) and that Live owns it in Settings.\n`);
process.stdout.write(`2. Select ARR-Control → Arranger in Push Device mode; first bank: ${TRANSPORT_BANK.name}.\n`);
process.stdout.write(`3. Confirm these primary controls: ${primary}.\n`);
process.stdout.write(`4. Change to ${PERFORMANCE_BANK.name} and confirm: ${secondary}.\n`);
process.stdout.write('5. Press each once and confirm the Arranger controller event names the same verb.\n');
process.stdout.write('6. Turn Param 1 and Param 2; confirm they address the first two plan parameter aliases and create manual overrides.\n');
process.stdout.write('7. Confirm browser HUD remains authoritative; no custom Push screen, MIDI-port claim, USB claim, or Preferences edit occurred.\n');
process.stdout.write('8. Report model, deployment target, display scope, and acceptance notes in the commit or merge message the walk covers.\n');
