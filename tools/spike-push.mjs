import { execFileSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import process from 'node:process';
import {
  ACTION_PARAMETER_SPECS,
  PERFORMANCE_BANK,
  TRANSPORT_BANK,
} from '../device/src/controller-params.js';
import { TEST_SET } from '../harness/live/config.mjs';
import { getLivePreflight } from '../harness/live/preflight.mjs';

function collectNames(value, names = []) {
  if (Array.isArray(value)) {
    for (const item of value) collectNames(item, names);
  } else if (value && typeof value === 'object') {
    for (const [key, item] of Object.entries(value)) {
      if (['device_name', '_name', 'name'].includes(key) && typeof item === 'string') names.push(item);
      collectNames(item, names);
    }
  }
  return names;
}

function collectRegistryNames(value) {
  return [...value.matchAll(
    /"(?:USB Product Name|kUSBProductString)" = "([^"]+)"/gu,
  )].map((match) => match[1]);
}

const preflight = await getLivePreflight(TEST_SET);
if (!preflight.authorized) {
  process.stderr.write(`BLOCKED: ${preflight.reasons.join('; ')}\n`);
  process.exitCode = 2;
} else {
  const usb = JSON.parse(execFileSync('/usr/sbin/system_profiler', [
    'SPUSBDataType',
    '-json',
  ], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 }));
  const registry = execFileSync('/usr/sbin/ioreg', [
    '-p',
    'IOUSB',
    '-l',
    '-w',
    '0',
  ], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
  const names = [...new Set([...collectNames(usb), ...collectRegistryNames(registry)])];
  const pushNames = names.filter((name) => /ableton|push/i.test(name));
  const patch = await readFile(new URL('../device/Arranger.maxpat', import.meta.url), 'utf8');
  const result = {
    status: pushNames.length ? 'READY_FOR_G3' : 'BLOCKED',
    live: {
      setPath: preflight.expectedSetPath,
      versionAuthorized: true,
      observerBuild: preflight.heartbeatBuild,
    },
    hardware: {
      detectedUsbNames: pushNames,
      modelMustBeConfirmedByMaintainer: true,
    },
    selectedPath: 'standard-bank',
    bank: {
      name: TRANSPORT_BANK.name,
      secondaryBank: PERFORMANCE_BANK.name,
      controls: ACTION_PARAMETER_SPECS.map(({ name }) => name),
      frozenSourceContainsLiveBanks: patch.includes('live.banks'),
      accessStep: 'On Push 2, press the display button above the Arranger device name to enter its device bank.',
    },
    ownership: 'Confirm in Live Settings and on the Push display; this probe never claims MIDI or USB ports.',
    customPathEligible: false,
  };
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  if (!pushNames.length) {
    process.stderr.write('BLOCKED: connect the user-designated Push before Gate G3.\n');
    process.exitCode = 2;
  }
}
