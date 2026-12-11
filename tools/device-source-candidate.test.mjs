import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { entryBytes, parseContainer, readPatcher } from './amxd-container.mjs';
import { buildTestCandidate, inspectSourceCandidate } from './device-source-candidate.mjs';
import { addSourceWitness, writeNativeSource } from '../harness/live/device-source-proof.mjs';

const seed = await readFile(new URL('../device/build/Arranger-test.amxd', import.meta.url));
const parsed = parseContainer(seed);
const saved = JSON.parse(readPatcher(seed, parsed).json).patcher;
const payload = (suffix) => entryBytes(seed, parsed, parsed.entries.find(({ name }) => name.endsWith(suffix)));
const source = { patcher: saved, runtime: payload('.mjs'), bridge: payload('.js') };
const challenge = { nonce: 56231, offset: 3, value: 7 };

test('a real frozen control passes its own byte audit and fails the different native trial', () => {
  assert.deepEqual(inspectSourceCandidate(seed, source).issues, []);
  const native = addSourceWitness(source, challenge, { structural: true });
  const result = inspectSourceCandidate(seed, native);
  assert.ok(result.issues.some((issue) => issue.includes('patch boxes differ')));
  assert.ok(result.issues.some((issue) => issue.includes('patch cord count differs')));
  assert.ok(result.issues.some((issue) => issue.includes('missing exposed Live parameter')));
  assert.equal(result.issues.filter((issue) => issue.includes('embedded bytes')).length, 2);
});

test('the replace-only build refuses a layout edit it would otherwise ignore', async () => {
  const { patcher } = JSON.parse(await readFile(new URL('../device/Arranger.maxpat', import.meta.url)));
  patcher.boxes[0].box.patching_rect[1] += 10;
  await assert.rejects(buildTestCandidate({ ...source, patcher }), /outside the replace-only sync/u);
});

test('the native audit distinguishes a stale box position even with identical scripts and wiring', () => {
  const patcher = structuredClone(source.patcher);
  patcher.boxes[0].box.patching_rect[0] += 10;
  assert.deepEqual(inspectSourceCandidate(seed, { ...source, patcher }).issues, [
    `object attributes or position differ at ${patcher.boxes[0].box.id}`,
  ]);
});

test('the native trial opens both absolute dependencies in a path with spaces', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'arranger source '));
  try {
    const trial = await writeNativeSource(path.join(dir, 'native'), source, challenge);
    const { patcher } = JSON.parse(await readFile(trial.sourceFile));
    for (const id of ['obj-node', 'obj-v8']) {
      const box = patcher.boxes.find(({ box }) => box.id === id).box;
      assert.ok(box.text.includes(JSON.stringify(box.textfile.filename)));
      assert.ok((await readFile(box.textfile.filename)).length > 0);
    }
    assert.equal(trial.expectedParameter, 'Native 56231');
    assert.equal(trial.expectedValue, 7);
    const clean = await writeNativeSource(path.join(dir, 'clean'), source);
    const cleanPatcher = JSON.parse(await readFile(clean.sourceFile)).patcher;
    assert.equal(cleanPatcher.boxes.length, source.patcher.boxes.length);
    assert.equal(cleanPatcher.lines.length, source.patcher.lines.length);
    for (const [id, payload] of [['obj-node', source.runtime], ['obj-v8', source.bridge]]) {
      const box = cleanPatcher.boxes.find(({ box }) => box.id === id).box;
      assert.deepEqual(await readFile(box.textfile.filename), payload);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
