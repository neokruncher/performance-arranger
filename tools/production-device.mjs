import assert from 'node:assert/strict';
import { parseContainer, readPatcher } from './amxd-container.mjs';
import { homeDirectoryPaths } from './amxd-normalize-paths.mjs';
import { buildContainer } from './amxd-writer.mjs';
import { readDeviceBinding, sha256 } from './device-binding.mjs';

const scriptName = (hash, extension) => `arranger-src-${hash.slice(0, 12)}.${extension}`;

export function hasProductionScriptNames({ runtime, bridge }) {
  return runtime.name === scriptName(runtime.sha256, 'mjs') && bridge.name === scriptName(bridge.sha256, 'js');
}

function linkScript(patcher, id, opcode, sourcePath, name) {
  const matches = patcher.boxes.filter(({ box }) => box.id === id);
  assert.equal(matches.length, 1, `expected one ${id} in Arranger.maxpat`);
  const { box } = matches[0];
  const [operator, file] = box.text.split(/\s+/u);
  assert.equal(operator, opcode, id);
  assert.equal(file, sourcePath, `unrecognized source for ${id}`);
  box.text = box.text.replace(sourcePath, name);
  if (box.textfile) box.textfile.filename = name;
  if ('filename' in box) box.filename = name;
  return box;
}

function* allBoxes(patcher) {
  for (const { box } of patcher.boxes) {
    yield box;
    if (box.patcher) yield* allBoxes(box.patcher);
  }
}

// Preserve the complete authored document, including object positions, patch
// cords, parameter banks and subpatchers. Only the two script links are bound.
function linkedPatcher(source, runtimeName, bridgeName) {
  const linked = structuredClone(source);
  const { patcher } = linked;
  const declared = patcher.dependency_cache ?? [];
  for (const { name, type } of declared) {
    assert.ok(type === 'TEXT' && ['server-runtime.mjs', 'spike-v8.js'].includes(name),
      `unpackaged dependency in Arranger.maxpat: ${name}`);
  }
  const linkedBoxes = new Set([
    linkScript(patcher, 'obj-node', 'node.script', 'src/server-runtime.mjs', runtimeName),
    linkScript(patcher, 'obj-v8', 'v8', 'src/lom-bridge/spike-v8.js', bridgeName),
  ]);
  for (const box of allBoxes(patcher)) {
    const object = box.maxclass === 'newobj' ? box.text?.split(/\s+/u)[0] : box.maxclass;
    if (['node.script', 'v8', 'js', 'v8ui', 'jsui'].includes(object)) {
      assert.ok(linkedBoxes.has(box), `unpackaged script box in Arranger.maxpat: ${box.id}`);
    }
  }
  patcher.dependency_cache = [{ name: bridgeName, type: 'TEXT' }, { name: runtimeName, type: 'TEXT' }];
  return linked;
}

// Independent readback is used both before publishing and by the cold-load
// test on the already-built file. A stale patch with current scripts fails.
export function verifyProductionDevice(bytes, { source, runtime, bridge }) {
  const binding = readDeviceBinding(bytes);
  const parsed = parseContainer(bytes);
  assert.equal(parsed.entries.length, 3, 'expected the patcher and two embedded scripts');
  assert.equal(binding.runtime.sha256, sha256(runtime), 'embedded production runtime differs from the build');
  assert.equal(binding.bridge.sha256, sha256(bridge), 'embedded bridge differs from source');
  assert.ok(hasProductionScriptNames(binding), 'embedded script names must match their content hashes');
  assert.deepEqual(JSON.parse(readPatcher(bytes, parsed).json), linkedPatcher(source, binding.runtime.name, binding.bridge.name),
    'embedded patcher differs from Arranger.maxpat');
  assert.deepEqual(homeDirectoryPaths(bytes), [], 'device contains a machine-specific path');
  assert.ok(!bytes.includes('/cmd'), 'the production device contains the harness command route');
  return binding;
}

export function buildProductionDevice({ source, runtime, bridge }) {
  const runtimeName = scriptName(sha256(runtime), 'mjs');
  const bridgeName = scriptName(sha256(bridge), 'js');
  const patch = linkedPatcher(source, runtimeName, bridgeName);
  const bytes = buildContainer(JSON.stringify(patch), [
    { name: runtimeName, body: runtime }, { name: bridgeName, body: bridge },
  ]);
  const binding = verifyProductionDevice(bytes, { source, runtime, bridge });
  return { bytes, binding };
}
