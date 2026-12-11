// The rig-walk checklist: what the maintainer checks by ear and eye on the rig, and the
// device it applies to. Since 2026-12-09 the walk is the human gate; its
// result goes in the commit or merge message it covers, with the hash below,
// so a later reader can tell which build was walked.
//
// The acceptance checks a meter can answer are measured by
// `npm run test:live:acceptance`; this list keeps only those a meter cannot.
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import {
  HUMAN_JUDGED_CHECKS,
  MACHINE_JUDGED_CHECKS,
} from './acceptance-checks.mjs';

const deviceSha256 = createHash('sha256')
  .update(await readFile(new URL('../device/Arranger.amxd', import.meta.url)))
  .digest('hex');

const checklist = [
  'Rig walk checklist',
  '1. Open only the canonical Performance Arranger harness Set in Live 12.4.x.',
  '2. Replace the generated ARR-Tone source with the real audio-interface input.',
  '3. Confirm each audio and MIDI loop starts exactly on its planned bar.',
  '4. Confirm Monitor Off silences live input and Monitor On restores it audibly.',
  '5. Trigger Hold, then Continue; confirm the current Part finishes and the next starts on a later bar.',
  '6. Trigger Panic; confirm loops stop immediately while live input remains audible.',
  '',
  'Checks only you can judge:',
  ...HUMAN_JUDGED_CHECKS.map(({ id, asks }) => `  ${id}: ${asks}`),
  '',
  'Checks `npm run test:live:acceptance` measures (not yours to judge):',
  ...MACHINE_JUDGED_CHECKS.map(({ id, proves }) => `  ${id}: ${proves}`),
  '',
  'This walk covers exactly this device:',
  `  device/Arranger.amxd sha256: ${deviceSha256}`,
  'Put that hash and the result in the commit or merge message the walk covers.',
];

console.log(checklist.join('\n'));
