import { readdir } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import process from 'node:process';

const root = process.cwd();
const includedRoots = ['core', 'device', 'hud', 'harness', 'tools'];
const ignoredDirectories = new Set(['build', 'node_modules', 'out', 'playwright-report', 'test-results']);
const extensions = new Set(['.js', '.mjs', '.cjs']);

async function collect(directory, files) {
  const entries = await readdir(directory, { withFileTypes: true });
  for (const entry of entries) {
    const absolute = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      if (!ignoredDirectories.has(entry.name)) await collect(absolute, files);
    } else if (extensions.has(path.extname(entry.name))) {
      files.push(absolute);
    }
  }
}

const files = [];
for (const relative of includedRoots) await collect(path.join(root, relative), files);
files.sort();

for (const file of files) {
  const result = spawnSync(process.execPath, ['--check', file], { encoding: 'utf8' });
  if (result.status !== 0) {
    process.stderr.write(result.stderr);
    process.exit(result.status ?? 1);
  }
}

console.log(`Syntax OK: ${files.length} JavaScript files`);
