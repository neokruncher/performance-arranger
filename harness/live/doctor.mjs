// Which Arranger build will actually load?
//
// On 2026-09-02 that question took most of an afternoon to answer, because
// every cheap diagnostic lied. Live reports the device's BUILD constant
// (`f7-v8-bridge-1`), which is identical in a fixed and a broken bridge. The
// harness stages into whichever library ARRANGER_USER_LIBRARY names, which for
// eleven days was not the library Live loads. And a DEVELOPMENT_TEST staging
// that dies before its restore leaves the TEST device installed, reporting the
// same build id as production.
//
// So: one command that shows every copy of the bridge and device on this
// machine, hashed, and says which of them agree with the repo working tree.
// Nothing here touches Live; it is pure file inspection and safe at any time.
//
// usage: node harness/live/doctor.mjs [--json]
import { gateInFlight } from './gate-in-flight.mjs';

export const DOCTOR_INDETERMINATE_EXIT_CODE = 3;
import { readFile, readlink, lstat } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { REPO_ROOT } from './config.mjs';
import { arrangerStagingPaths, resolveUserLibrary, USER_LIBRARY_ENV } from './user-library.mjs';

const ARRANGER_MARKERS = ['Max for Live Devices/Arranger/Arranger.amxd', 'Remote Scripts/ArrangerObserver'];

async function digest(file) {
  try {
    return createHash('sha256').update(await readFile(file)).digest('hex');
  } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return undefined;
    throw error;
  }
}

function short(hash) {
  return hash ? hash.slice(0, 16) : '-'.repeat(16);
}

/** Every plausible User Library on this machine, not just the chosen one. */
async function candidateLibraries(home) {
  const candidates = [
    path.join(home, 'Documents', 'Ableton User Library', 'User Library'),
    path.join(home, 'Music', 'Ableton', 'User Library'),
  ];
  const found = [];
  for (const candidate of candidates) {
    for (const marker of ARRANGER_MARKERS) {
      const exists = await lstat(path.join(candidate, marker)).then(() => true, () => false);
      if (exists) {
        found.push(candidate);
        break;
      }
    }
  }
  return found;
}

async function symlinkTarget(file) {
  try {
    const meta = await lstat(file);
    if (!meta.isSymbolicLink()) return undefined;
    return await readlink(file);
  } catch {
    return undefined;
  }
}

export async function collectReport({ home = homedir(), repoRoot = REPO_ROOT } = {}) {
  const repo = {
    device: path.join(repoRoot, 'device', 'Arranger.amxd'),
    testDevice: path.join(repoRoot, 'device', 'build', 'Arranger-test.amxd'),
    runtime: path.join(repoRoot, 'device', 'build', 'arranger.bundle.mjs'),
    bridge: path.join(repoRoot, 'device', 'src', 'lom-bridge', 'spike-v8.js'),
  };
  const repoHashes = Object.fromEntries(await Promise.all(
    Object.entries(repo).map(async ([key, file]) => [key, await digest(file)]),
  ));

  let chosen;
  let chosenError;
  try {
    chosen = await resolveUserLibrary({ home });
  } catch (error) {
    chosenError = error.message;
  }

  const libraries = [];
  for (const library of await candidateLibraries(home)) {
    const staging = arrangerStagingPaths(library);
    const hashes = {
      device: await digest(staging.device),
      runtime: await digest(staging.runtime),
      bridge: await digest(staging.bridge),
    };
    libraries.push({
      library,
      isChosen: library === chosen,
      observerSymlink: await symlinkTarget(staging.observer),
      hashes,
      // The dangerous case: an installed TEST device reports the same build id
      // as production, so only the hash distinguishes them.
      isTestDevice: hashes.device !== undefined && hashes.device === repoHashes.testDevice,
      agrees: Object.entries(hashes).every(([key, value]) => value === repoHashes[key]),
    });
  }

  return {
    repoRoot,
    chosen,
    chosenError,
    envOverride: process.env[USER_LIBRARY_ENV],
    repoHashes,
    libraries,
  };
}

function render(report) {
  const lines = [];
  lines.push(`repo: ${report.repoRoot}`);
  for (const [key, hash] of Object.entries(report.repoHashes)) {
    lines.push(`  ${key.padEnd(11)} ${short(hash)}`);
  }
  lines.push('');
  lines.push(`resolved library: ${report.chosen ?? `UNRESOLVED (${report.chosenError})`}`);
  if (report.envOverride) lines.push(`  ${USER_LIBRARY_ENV}=${report.envOverride}`);
  if (report.libraries.length === 0) lines.push('  no Arranger User Library found on this machine');
  lines.push('');

  for (const entry of report.libraries) {
    const marker = entry.isChosen ? '*' : ' ';
    lines.push(`${marker} ${entry.library}`);
    for (const [key, hash] of Object.entries(entry.hashes)) {
      const expected = report.repoHashes[key];
      let status = 'OK';
      if (hash === undefined) status = 'MISSING';
      else if (hash !== expected) status = 'STALE';
      lines.push(`    ${key.padEnd(11)} ${short(hash)}  ${status}`);
    }
    if (entry.isTestDevice) {
      lines.push('    !! installed device is the TEST build — a staging run did not restore');
    }
    lines.push(`    observer    ${entry.observerSymlink ? `-> ${entry.observerSymlink}` : 'NOT a symlink to the repo'}`);
    lines.push('');
  }

  const problems = report.libraries.filter((entry) => !entry.agrees || entry.isTestDevice);
  // H5: while a gate runs, the TEST container in the library is the gate's own
  // doing and will be restored when it finishes. Reporting that as a PROBLEM
  // sent a real person chasing a staging fault that did not exist.
  if (report.gateInFlight) {
    lines.push(`GATE IN PROGRESS: ${report.gateInFlight.gate} (pid ${report.gateInFlight.pid}),`);
    lines.push('      staging is transient and will be restored when it finishes.');
    lines.push('      This reading cannot judge the library; rerun doctor after the gate.');
    return lines.join('\n');
  }
  if (report.libraries.length > 1) {
    lines.push(`NOTE: ${report.libraries.length} Arranger libraries exist. Live loads only the one named`);
    lines.push('      in its Preferences (Settings -> Library -> Location of User Library).');
    lines.push('      Staging into the other proves nothing.');
  }
  if (problems.length === 0 && report.libraries.length > 0) {
    lines.push('All installed copies match the repo working tree.');
  } else {
    for (const entry of problems) {
      lines.push(`PROBLEM: ${entry.library} does not match the repo working tree.`);
    }
    lines.push('Fix with: node harness/live/release-refresh.mjs --offline');
  }
  return lines.join('\n');
}

if (process.argv[1] === new URL(import.meta.url).pathname) {
  const report = await collectReport();
  report.gateInFlight = await gateInFlight();
  if (process.argv.includes('--json')) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    process.stdout.write(`${render(report)}\n`);
  }
  if (report.gateInFlight) {
    // Neither 0 nor 1: a mid-gate reading is indeterminate, and claiming either
    // health or a fault would be a guess.
    process.exitCode = DOCTOR_INDETERMINATE_EXIT_CODE;
  } else {
    const clean = report.libraries.length > 0
      && report.libraries.every((entry) => entry.agrees && !entry.isTestDevice);
    process.exitCode = clean ? 0 : 1;
  }
}
