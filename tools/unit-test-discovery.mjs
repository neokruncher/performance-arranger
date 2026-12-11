import { readdir } from 'node:fs/promises';
import path from 'node:path';

export const UNIT_TEST_ROOTS = Object.freeze(['core', 'device/src', 'tools']);

/**
 * Offline unit tests that live beside the live harness because that is where
 * the code they cover lives. Named one by one: everything else under
 * harness/live/ needs a running Live and must NOT be pulled into `npm test`.
 * tools/guards.sh holds the other half of this contract — a harness suite in
 * neither this list, an npm script, nor the manual allowlist fails lint.
 */
export const HARNESS_UNIT_TESTS = Object.freeze([
  'harness/live/process.test.mjs',
]);

const TEST_PATTERN = /\.test\.(?:js|mjs|cjs)$/u;

async function collect(directory, files) {
  const entries = await readdir(directory, { withFileTypes: true });
  for (const entry of entries) {
    const absolute = path.join(directory, entry.name);
    if (entry.isDirectory()) await collect(absolute, files);
    else if (TEST_PATTERN.test(entry.name)) files.push(absolute);
  }
}

export async function collectUnitTestFiles({ cwd = process.cwd() } = {}) {
  const files = [];
  for (const root of UNIT_TEST_ROOTS) await collect(path.resolve(cwd, root), files);
  for (const file of HARNESS_UNIT_TESTS) files.push(path.resolve(cwd, file));
  return files.sort();
}
