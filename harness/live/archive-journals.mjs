// Preserve HUD journals before a live run can evict them.
//
// The runtime keeps only the newest JOURNAL_KEEP_SESSIONS (3) sessions and
// deletes the rest at startup. That is correct for a performer's disk, but
// it cost a real diagnosis on 2026-09-01: The maintainer's failed-smoke journal — the
// only evidence of a take-naming defect — was evicted by three later UI test
// runs before it could be read, and F9d had to ship hardening instead of a
// fix. Archiving is harness-side on purpose: the retention constant lives in
// runtime bytes, and changing it re-opens the release gate.
//
// usage: node harness/live/archive-journals.mjs [--quiet]
import { copyFile, mkdir, readdir, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { REPO_ROOT } from './config.mjs';

export const JOURNAL_DIRECTORIES = Object.freeze([
  path.join(REPO_ROOT, 'harness', 'out', 'hud-journal'),
  path.join(homedir(), 'arranger-harness', 'hud-journal'),
]);
export const ARCHIVE_DIRECTORY = path.join(REPO_ROOT, 'harness', 'out', 'hud-journal-archive');

/**
 * Copy every journal not already archived into harness/out/hud-journal-archive.
 * Never throws: preserving evidence must not be able to fail a live run.
 */
export async function archiveJournals({ archiveDirectory = ARCHIVE_DIRECTORY } = {}) {
  const archived = [];
  const skipped = [];
  for (const directory of JOURNAL_DIRECTORIES) {
    let entries;
    try {
      entries = await readdir(directory);
    } catch {
      continue;
    }
    for (const entry of entries.filter((name) => name.endsWith('.jsonl'))) {
      const source = path.join(directory, entry);
      // Namespace by source directory so the repo and home journals of the
      // same session cannot overwrite each other.
      const target = path.join(archiveDirectory, path.basename(directory) === 'hud-journal'
        && directory.startsWith(REPO_ROOT) ? 'repo' : 'home', entry);
      try {
        const [sourceStat, targetStat] = await Promise.all([
          stat(source),
          stat(target).catch(() => null),
        ]);
        if (targetStat && targetStat.size === sourceStat.size) {
          skipped.push(entry);
          continue;
        }
        await mkdir(path.dirname(target), { recursive: true });
        await copyFile(source, target);
        archived.push(target);
      } catch {
        // Best effort by contract.
      }
    }
  }
  return { archived, skipped };
}

if (process.argv[1] === new URL(import.meta.url).pathname) {
  const result = await archiveJournals();
  if (!process.argv.includes('--quiet')) {
    process.stdout.write(`${JSON.stringify({
      archived: result.archived.length,
      skipped: result.skipped.length,
      archiveDirectory: ARCHIVE_DIRECTORY,
    }, null, 2)}\n`);
  }
}
