import { spawnSync } from 'node:child_process';
import process from 'node:process';
import { withCaffeinate } from '../harness/live/caffeinate-guard.mjs';
import { collectUnitTestFiles } from './unit-test-discovery.mjs';

const files = await collectUnitTestFiles();

if (files.length === 0) {
  console.error('No unit tests found under core/, device/src/, or tools/.');
  process.exit(1);
}

const forwardedArguments = process.argv.slice(2);
// Maintainer, 2026-09-16: every test run starts the caffeinate guard itself.
const status = await withCaffeinate('npm test', async () => {
  const result = spawnSync(process.execPath, ['--test', ...forwardedArguments, ...files], {
    encoding: 'utf8',
    stdio: 'inherit',
  });
  return result.status ?? 1;
});

process.exit(status);
