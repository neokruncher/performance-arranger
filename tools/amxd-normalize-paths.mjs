/**
 * Strip absolute dependency paths out of a frozen device's patcher.
 *
 * `device/Arranger.amxd` names the machine it was frozen on:
 *
 *     v8 /Users/performer/code/performance-arranger/device/build/arranger-s10-v8-bridge-1.js
 *     node.script /Users/performer/code/performance-arranger/device/build/arranger-s10-server-1.mjs @autostart 1 @watch 0
 *
 * Two problems, in order of severity. A committed artifact carries a person's
 * home directory. And a freeze on any other machine rewrites those paths to
 * that machine's, so whichever machine freezes last breaks the other — which
 * is why one Mac has been the only machine allowed to freeze.
 *
 * `tools/build-shell-runtime.mjs` already emits the machine-neutral form: the
 * bare filename, which is exactly what the container's `dependency_cache`
 * declares and what the embedded payload is named. This rewrites a frozen
 * device to that form without going near the payload bytes.
 *
 * Deliberately a byte-level substring removal rather than a JSON round trip.
 * Re-serialising a Max patcher would rewrite tens of thousands of lines we
 * have no business touching and could reorder object keys; removing a
 * directory prefix in place leaves every other byte of the patcher identical.
 */
import { readFile, writeFile } from 'node:fs/promises';
import process from 'node:process';
import { parseContainer, readPatcher, replacePatcher } from './amxd-container.mjs';

const escapeRegExp = (value) => value.replaceAll(/[.*+?^${}()|[\]\\]/gu, String.raw`\$&`);

/**
 * An absolute POSIX directory prefix sitting immediately before one of the
 * container's own embedded dependency filenames, bounded by a quote or a space
 * at both ends so it can only match inside a box text. Idempotent by
 * construction: once the prefix is gone there is no `/` left to match.
 */
function absolutePrefixPattern(name) {
  return new RegExp(
    String.raw`(?<=[" ])(?:/[^"\s/]+)+/(?=${escapeRegExp(name)}(?=[" ]))`,
    'gu',
  );
}

export function normalizePatcherPaths(buffer) {
  const parsed = parseContainer(buffer);
  const { json, terminated } = readPatcher(buffer, parsed);
  const dependencies = parsed.entries.slice(1).map(({ name }) => name);

  // latin1 round-trips every byte value 1:1, so a UTF-8 multi-byte sequence
  // elsewhere in the patcher survives untouched. The paths themselves are
  // ASCII; anything else here would not be a path we should be rewriting.
  let text = json.toString('latin1');
  const rewrites = [];
  for (const name of dependencies) {
    text = text.replaceAll(absolutePrefixPattern(name), (prefix) => {
      rewrites.push({ name, removed: prefix });
      return '';
    });
  }
  if (!rewrites.length) return { buffer, rewrites };

  const replacement = Buffer.from(text, 'latin1');
  const payload = terminated
    ? Buffer.concat([replacement, Buffer.from([0])])
    : replacement;
  return { buffer: replacePatcher(buffer, payload), rewrites };
}

/**
 * The gate `release:refresh` runs: no committed or staged artifact may carry a
 * home directory, whoever froze it.
 */
export function homeDirectoryPaths(buffer) {
  return [...new Set(
    buffer.toString('latin1').match(/\/(?:Users|home)\/[^"\s]+/gu) ?? [],
  )];
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const [file] = process.argv.slice(2);
  if (!file) {
    console.error('usage: node tools/amxd-normalize-paths.mjs <device.amxd>');
    process.exit(2);
  }
  const original = await readFile(file);
  const { buffer, rewrites } = normalizePatcherPaths(original);
  const remaining = homeDirectoryPaths(buffer);
  if (rewrites.length) await writeFile(file, buffer);
  console.log(JSON.stringify({
    file,
    rewrites,
    changed: rewrites.length > 0,
    bytesRemoved: original.length - buffer.length,
    remainingHomeDirectoryPaths: remaining,
  }));
  process.exit(remaining.length ? 1 : 0);
}
