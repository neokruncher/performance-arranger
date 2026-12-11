// Keeps private details out of the public tree: home directories, mounted
// drives, and whatever the maintainer lists in a git-ignored `.private-terms`
// file (one case-insensitive whole word or phrase per line; names, machines, places).
//
//   npm run check:public
//
// Reads every tracked file, binaries included (a Live Set is gunzipped
// first). Exits 1 and prints file:term for each hit.
import { execFileSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { gunzipSync } from 'node:zlib';

// Home directories that are plainly examples.
const HOME = /\/Users\/(?!performer\b|someone\b|you\b|me\b|Shared\b|[<$*{.])[A-Za-z0-9._-]+/gu;
// Paths baked into Ableton's own factory presets, present in any Live Set.
const FACTORY = new Set(['/Users/nsh', '/Users/pma']);
const VOLUME = /\/Volumes\/(?!Samples [AB]\b|X\b|LivePacks\b|[<$*{.])[^/"'\s]+/gu;

let terms = [];
try {
  terms = (await readFile('.private-terms', 'utf8')).split('\n').map((line) => line.trim().toLowerCase()).filter(Boolean);
} catch { /* no private list on this machine */ }

const hits = [];
for (const file of execFileSync('git', ['ls-files', '-z'], { encoding: 'utf8' }).split('\0').filter(Boolean)) {
  let bytes = await readFile(file);
  if (/\.(als|adg|alc)$/u.test(file)) {
    try { bytes = gunzipSync(bytes); } catch { /* not gzipped */ }
  }
  const text = bytes.toString('latin1');
  for (const match of text.match(HOME) ?? []) if (!FACTORY.has(match)) hits.push(`${file}: ${match}`);
  for (const match of text.match(VOLUME) ?? []) hits.push(`${file}: ${match}`);
  // Whole words only, so a name inside another word ("aggregate") is not a hit.
  for (const [index, term] of terms.entries()) {
    const escaped = term.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
    if (new RegExp(`(?<![a-z])${escaped}(?![a-z])`, 'iu').test(text)) hits.push(`${file}: private term #${index + 1}`);
  }
}
const unique = [...new Set(hits)];
if (unique.length) {
  console.error(`Private details in tracked files:\n${unique.join('\n')}`);
  process.exit(1);
}
console.log(`check:public ok (${terms.length} private terms checked)`);
