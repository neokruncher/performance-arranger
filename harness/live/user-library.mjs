import { createHash } from 'node:crypto';
import { access, readFile, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import process from 'node:process';

export const USER_LIBRARY_ENV = 'ARRANGER_USER_LIBRARY';

async function isDirectory(candidate) {
  try {
    return (await stat(candidate)).isDirectory();
  } catch (error) {
    if (error?.code === 'ENOENT') return false;
    throw error;
  }
}

async function hasArrangerMarker(candidate) {
  for (const marker of [
    path.join('Max for Live Devices', 'Arranger', 'Arranger.amxd'),
    path.join('Remote Scripts', 'ArrangerObserver'),
  ]) {
    try {
      await access(path.join(candidate, marker));
      return true;
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
    }
  }
  return false;
}

export async function resolveUserLibrary({
  environment = process.env,
  home = homedir(),
  candidates,
} = {}) {
  const defaults = candidates ?? DEFAULT_CANDIDATES(home);
  const configured = environment[USER_LIBRARY_ENV];
  if (configured) {
    const resolved = path.resolve(configured);
    if (!(await isDirectory(resolved))) {
      throw new Error(`BLOCKED: ${USER_LIBRARY_ENV} is not an existing directory`);
    }
    // Setting the override used to skip the ambiguity check entirely, and every
    // runbook says to set it. So a second marked library could drift for weeks
    // unseen: on 2026-09-02 the harness was staging into one library while Live
    // loaded the Arranger from another, and the rig ran an eleven-day-old bridge
    // (plus, briefly, a TEST build) behind green gates. Keep looking even when
    // told where to go, and refuse when a rival copy disagrees.
    await assertNoDivergentLibrary(resolved, defaults);
    return resolved;
  }

  const options = defaults;
  return resolveByMarker(options);
}

function DEFAULT_CANDIDATES(home) {
  return [
    path.join(home, 'Documents', 'Ableton User Library', 'User Library'),
    path.join(home, 'Music', 'Ableton', 'User Library'),
  ];
}

/**
 * Throw when another marked library holds Arranger staging bytes that disagree
 * with the chosen one. Identical duplicates are harmless; divergent ones mean
 * something is loading code nobody is updating.
 */
async function assertNoDivergentLibrary(chosen, candidates) {
  for (const candidate of candidates.map((value) => path.resolve(value))) {
    if (candidate === chosen) continue;
    if (!(await isDirectory(candidate))) continue;
    if (!(await hasArrangerMarker(candidate))) continue;
    const chosenPaths = arrangerStagingPaths(chosen);
    const rivalPaths = arrangerStagingPaths(candidate);
    for (const key of ['device', 'runtime', 'bridge']) {
      const [mine, theirs] = await Promise.all([
        fileDigest(chosenPaths[key]),
        fileDigest(rivalPaths[key]),
      ]);
      if (mine === undefined || theirs === undefined) continue;
      if (mine === theirs) continue;
      throw new Error(
        `BLOCKED: a second Arranger User Library disagrees on ${key}: `
        + `${chosen} has ${mine.slice(0, 12)}, ${candidate} has ${theirs.slice(0, 12)}. `
        + 'Live loads only the library named in its Preferences, so staging into the '
        + 'other one proves nothing. Retire the stale library or make them identical.',
      );
    }
  }
}

async function fileDigest(file) {
  try {
    return createHash('sha256').update(await readFile(file)).digest('hex');
  } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return undefined;
    throw error;
  }
}

async function resolveByMarker(options) {
  const existing = [];
  const marked = [];
  for (const candidate of options.map((value) => path.resolve(value))) {
    if (!(await isDirectory(candidate))) continue;
    existing.push(candidate);
    if (await hasArrangerMarker(candidate)) marked.push(candidate);
  }
  if (marked.length === 1) return marked[0];
  if (marked.length > 1) {
    throw new Error(`BLOCKED: multiple Arranger User Libraries found; set ${USER_LIBRARY_ENV}`);
  }
  if (existing.length === 1) return existing[0];
  throw new Error(`BLOCKED: Ableton User Library is ambiguous; set ${USER_LIBRARY_ENV}`);
}

export function arrangerStagingPaths(userLibrary) {
  const arrangerDirectory = path.join(userLibrary, 'Max for Live Devices', 'Arranger');
  return {
    userLibrary,
    arrangerDirectory,
    device: path.join(arrangerDirectory, 'Arranger.amxd'),
    runtime: path.join(arrangerDirectory, 'src', 'server-runtime.mjs'),
    bridge: path.join(arrangerDirectory, 'src', 'lom-bridge', 'spike-v8.js'),
    observer: path.join(userLibrary, 'Remote Scripts', 'ArrangerObserver'),
  };
}

if (process.argv[1] === new URL(import.meta.url).pathname) {
  try {
    process.stdout.write(`${await resolveUserLibrary()}\n`);
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 2;
  }
}
