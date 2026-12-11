import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { quarantineValue } from '../harness/live/quarantine-probe.mjs';

const probe = await readFile('harness/live/quarantine-probe.mjs', 'utf8');

test('the quarantine mark is the shape a Safari download writes', () => {
  assert.equal(quarantineValue(0x68c6b4a0), '0083;68c6b4a0;Safari;');
});

test('the probe marks the installed device, refuses one already marked, and always unmarks', () => {
  assert.match(probe, /the installed device is already quarantined/u);
  assert.match(probe, /run\('xattr', \['-w', QUARANTINE, quarantineValue\(\), device\]\)/u);
  assert.match(probe, /\} finally \{\n\s+await run\('xattr', \['-d', QUARANTINE, device\]\)/u);
  assert.match(probe, /artifact\.ok = Boolean\(artifact\.result\?\.ok && artifact\.unmarked\)/u);
  // Only extended attributes change: never a write of the device's bytes.
  assert.doesNotMatch(probe, /writeFile\(device|copyFile\([^)]*device/u);
});
