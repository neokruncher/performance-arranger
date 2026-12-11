import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { BRIDGE_BUILD, SERVER_BUILD } from '../../device/src/builds.js';
import { REPO_ROOT, TEST_SET } from './config.mjs';
import { getLivePreflight } from './preflight.mjs';

const MODES = new Set(['production', 'test']);

export async function prepareAuthorizedRefreezeSource({
  mode,
  expectedSetPath = TEST_SET,
  preflight = getLivePreflight,
} = {}) {
  if (!MODES.has(mode)) throw new Error(`BLOCKED: unknown refreeze source mode: ${mode}`);
  const observer = await preflight(expectedSetPath);
  if (!observer.authorized) {
    throw new Error(`BLOCKED: ${(observer.reasons ?? ['observer authorization failed']).join('; ')}`);
  }
  const buildDirectory = path.join(REPO_ROOT, 'device', 'build');
  const source = path.join(
    buildDirectory,
    mode === 'test' ? 'Arranger-test-freeze.maxpat' : 'Arranger-freeze.maxpat',
  );
  const runtimeName = mode === 'test'
    ? `arranger-${SERVER_BUILD}-test.mjs`
    : `arranger-${SERVER_BUILD}.mjs`;
  const bridgeName = `arranger-${BRIDGE_BUILD}.js`;
  const patcher = JSON.parse(await readFile(source, 'utf8'));
  for (const { box } of patcher.patcher.boxes) {
    if (box.id === 'obj-v8') {
      box.text = `v8 ${path.join(buildDirectory, bridgeName)}`;
      box.textfile.filename = path.join(buildDirectory, bridgeName);
    }
    if (box.id === 'obj-node') {
      box.text = `node.script ${path.join(buildDirectory, runtimeName)} @autostart 1 @watch 0`;
      box.textfile.filename = path.join(buildDirectory, runtimeName);
    }
  }
  const outputDirectory = path.join(REPO_ROOT, 'harness', 'out');
  const output = path.join(
    outputDirectory,
    `Arranger-${SERVER_BUILD}-${mode}-absolute.maxpat`,
  );
  await mkdir(outputDirectory, { recursive: true });
  await writeFile(output, `${JSON.stringify(patcher, null, 2)}\n`, 'utf8');
  return { mode, output, runtimeName, bridgeName, observerBuild: observer.heartbeatBuild };
}

if (process.argv[1] === new URL(import.meta.url).pathname) {
  try {
    const result = await prepareAuthorizedRefreezeSource({ mode: process.argv[2] });
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 2;
  }
}
