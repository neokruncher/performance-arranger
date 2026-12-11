import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { access, cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { parseContainer, readPatcher } from './amxd-container.mjs';
import { buildProductionDevice, verifyProductionDevice } from './production-device.mjs';

const repo = fileURLToPath(new URL('..', import.meta.url));
const run = promisify(execFile);

test('the normal build works in a source-only checkout, repeats exactly and carries structural edits', async (t) => {
  const cwd = await mkdtemp(path.join(tmpdir(), 'Arranger source '));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  await mkdir(path.join(cwd, 'device'));
  await mkdir(path.join(cwd, 'node_modules'));
  // Deliberately omit .git, both AMXDs, prior build output and the Live harness.
  for (const file of ['package.json', 'tools', 'core', 'hud', 'device/src', 'device/Arranger.maxpat',
    'node_modules/esbuild', 'node_modules/@esbuild', 'node_modules/ws']) {
    await cp(path.join(repo, file), path.join(cwd, file), { recursive: true, dereference: true });
  }
  const artifact = path.join(cwd, 'device/Arranger.amxd');
  const patchFile = path.join(cwd, 'device/Arranger.maxpat');
  const build = () => run('npm', ['run', 'build:device'], { cwd, env: { ...process.env, ARRANGER_BUILD_OUT: '' } });
  await assert.rejects(access(artifact), { code: 'ENOENT' });
  await build();
  const first = await readFile(artifact);
  await build();
  assert.ok(first.equals(await readFile(artifact)));
  const source = JSON.parse(await readFile(patchFile));
  source.patcher.boxes.push({ box: { id: 'new-message', maxclass: 'message', text: 'répétition → fin', patching_rect: [80, 90, 120, 20] } });
  source.patcher.lines.push({ patchline: { source: ['new-message', 0], destination: ['obj-node', 0] } });
  const inputs = {
    source, runtime: await readFile(path.join(cwd, 'device/build/arranger.bundle.mjs')),
    bridge: await readFile(path.join(cwd, 'device/src/lom-bridge/spike-v8.js')),
  };
  assert.throws(() => verifyProductionDevice(first, inputs), /patcher differs/u);
  await writeFile(patchFile, JSON.stringify(source));
  await build();
  const next = await readFile(artifact);
  assert.ok(!first.equals(next));
  const parsed = parseContainer(next);
  assert.equal(next.toString('ascii', 8, 12), 'aaaa');
  assert.equal(next.readUInt32LE(20), 7);
  assert.deepEqual(parsed.entries.map(({ type, vers, flag }) => [type, vers, flag]),
    [['JSON', 0, 17], ['TEXT', 0, 8], ['TEXT', 0, 0]]);
  const saved = JSON.parse(readPatcher(next, parsed).json).patcher;
  assert.deepEqual(saved.boxes.at(-1), source.patcher.boxes.at(-1));
  assert.deepEqual(saved.lines, source.patcher.lines);
  assert.deepEqual(saved.parameters, source.patcher.parameters);
  verifyProductionDevice(next, inputs);
  assert.throws(() => buildProductionDevice({ ...inputs, runtime: Buffer.from('/cmd') }), /harness command route/u);
  source.patcher.dependency_cache = [{ name: 'missing.wav', type: 'WAVE' }];
  await writeFile(patchFile, JSON.stringify(source));
  await assert.rejects(build(), /unpackaged dependency/u);
  assert.ok(next.equals(await readFile(artifact)), 'a failed build clobbered the previous device');
  delete source.patcher.dependency_cache;
  source.patcher.boxes.push({ box: { id: 'nested', patcher: {
    boxes: [{ box: { id: 'obj-v8', maxclass: 'newobj', text: 'v8 missing.js' } }],
  } } });
  assert.throws(() => buildProductionDevice(inputs), /unpackaged script box/u);
});
