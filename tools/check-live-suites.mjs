// Guard: no harness live suite may go dark, and no Live patch version may be
// hardcoded outside config.
//
// Both halves come from one incident (2026-09-01). harness/live/adapter.test.mjs
// — the ONLY place adapter semantics are pinned against real Live — asserted
// `dump.liveVersion === '12.4.3'` while the machine ran 12.4.5, so it could not
// pass; and nothing invoked it anyway, because `test:live` runs only
// hardening.test.mjs. It was dark twice over, and a real contract violation sat
// behind it undetected. A suite nobody runs is worse than no suite: it reads as
// coverage.
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { MANUAL_SUITES } from './manual-suites.mjs';
import { HARNESS_UNIT_TESTS } from './unit-test-discovery.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const LIVE_DIR = path.join(REPO_ROOT, 'harness', 'live');


const failures = [];

const packageJson = JSON.parse(await readFile(path.join(REPO_ROOT, 'package.json'), 'utf8'));
const scriptText = Object.values(packageJson.scripts ?? {}).join('\n');
const harnessUnitTests = new Set(HARNESS_UNIT_TESTS.map((file) => path.basename(file)));

const liveFiles = (await readdir(LIVE_DIR)).sort();
const suites = liveFiles.filter((name) => name.endsWith('.test.mjs'));
for (const suite of suites) {
  if (harnessUnitTests.has(suite)) continue;
  if (scriptText.includes(suite)) continue;
  if (suite in MANUAL_SUITES) continue;
  // A suite reached only by another harness script still counts as run.
  const referenced = await Promise.all((await readdir(LIVE_DIR))
    .filter((name) => name.endsWith('.mjs') && name !== suite)
    .map(async (name) => (await readFile(path.join(LIVE_DIR, name), 'utf8')).includes(suite)));
  if (referenced.some(Boolean)) continue;
  failures.push(
    `harness/live/${suite} is not run by any npm script, harness entry point, or the `
    + 'unit runner. Wire it in, or record why it is manual in MANUAL_SUITES '
    + '(tools/check-live-suites.mjs).',
  );
}

for (const [suite, reason] of Object.entries(MANUAL_SUITES)) {
  // A manual entry may be a plain script (PF1's latency probe) as well as a
  // node:test suite; either way it has to exist.
  if (!liveFiles.includes(suite)) {
    failures.push(`MANUAL_SUITES lists harness/live/${suite}, which no longer exists (${reason})`);
  }
}

// Every hardcoded Live patch version outside config.mjs must say why it is
// pinned, with a `live-version-pin:` note on the line or just above it. Most
// are legitimate — a fixture, or an assertion against evidence recorded on a
// specific Live. The one that was not legitimate (adapter.test.mjs asserting
// a LIVE-READ version against '12.4.3') is precisely the one nobody would
// have been able to write a justification for. The guard does not judge the
// pin; it just refuses to let one exist unexamined.
const VERSION_PATTERN = /(?<!\d)12\.4\.\d+/u;
const PIN_MARKER = 'live-version-pin:';
for (const name of (await readdir(LIVE_DIR)).filter((entry) => entry.endsWith('.mjs'))) {
  if (name === 'config.mjs') continue;
  const text = await readFile(path.join(LIVE_DIR, name), 'utf8');
  const lines = text.split('\n');
  for (const [index, line] of lines.entries()) {
    if (!VERSION_PATTERN.test(line)) continue;
    if (/^\s*(\/\/|\*)/u.test(line) && !line.includes(PIN_MARKER)) continue;
    const previous = lines[index - 1] ?? '';
    if (line.includes(PIN_MARKER) || previous.includes(PIN_MARKER)) continue;
    failures.push(
      `harness/live/${name}:${index + 1} pins a Live patch version with no `
      + `${PIN_MARKER} note saying why. If it is evidence recorded on that Live, `
      + 'say so; if it is checking the RUNNING Live, use LIVE_VERSION_PATTERN '
      + `from config.mjs instead: ${line.trim()}`,
    );
  }
}

if (failures.length) {
  for (const failure of failures) console.error(failure);
  process.exit(1);
}
