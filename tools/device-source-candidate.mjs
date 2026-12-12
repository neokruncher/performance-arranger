// Use Max's native test freeze and the existing replace-only release tools.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual, promisify } from 'node:util';
import { entryBytes, parseContainer, readPatcher } from './amxd-container.mjs';
import { frozenBankDrift, syncFrozenPatcher, unexplainedBoxDrift } from './amxd-patcher-sync.mjs';
import { homeDirectoryPaths, normalizePatcherPaths } from './amxd-normalize-paths.mjs';
import { readDeviceBinding } from './device-binding.mjs';
import { replaceDependency } from './amxd-dependency.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const run = promisify(execFile);
export const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');

export async function readTestSource(outputDirectory) {
  await run(process.execPath, ['tools/build-shell-runtime.mjs', '--test'], {
    cwd: root, env: { ...process.env, ARRANGER_BUILD_OUT: outputDirectory },
  });
  const [patcher, runtime, bridge] = await Promise.all([
    readFile(path.join(outputDirectory, 'Arranger-test-freeze.maxpat'), 'utf8'),
    readFile(path.join(outputDirectory, 'arranger.test.bundle.mjs')),
    readFile(path.join(root, 'device/src/lom-bridge/spike-v8.js')),
  ]);
  return { patcher: JSON.parse(patcher).patcher, runtime, bridge };
}

// A Max save adds metadata and shifts box coordinates. The October native
// freeze is the paired source for this fast path. Reject edits the release
// sync cannot copy, including a layout-only change that the Live canary
// could never distinguish. A native capture is checked independently below.
function nativeOnlyFields(patcher) {
  const copy = structuredClone(patcher);
  delete copy.dependency_cache;
  for (const { box } of copy.boxes) {
    if (box.id !== 'obj-node' && box.id !== 'obj-v8') delete box.text;
    else box.text = box.text.replace(/^(v8|node\.script) \S+/u, '$1 <dependency>');
    if (box.maxclass === 'live.menu') {
      delete box.saved_attribute_attributes.valueof.parameter_enum;
      delete box.saved_attribute_attributes.valueof.parameter_mmax;
    }
  }
  for (const { patchline } of copy.lines) delete patchline.destination;
  return copy;
}

function boxIds(patcher) {
  return patcher.boxes.map(({ box }) => box.id).sort();
}

export function inspectSourceCandidate(bytes, source) {
  const normalized = normalizePatcherPaths(bytes).buffer;
  const parsed = parseContainer(normalized);
  const saved = JSON.parse(readPatcher(normalized, parsed).json).patcher;
  const issues = [];
  for (const [id, payload] of [['obj-node', source.runtime], ['obj-v8', source.bridge]]) {
    const wanted = source.patcher.boxes.find(({ box }) => box.id === id).box;
    const [object, name] = wanted.text.split(' ');
    const entry = parsed.entries.find((item) => item.type === 'TEXT' && item.name === name);
    if (!entry || !entryBytes(normalized, parsed, entry).equals(payload)) issues.push(`${name}: missing or different embedded bytes`);
    if (saved.boxes.find(({ box }) => box.id === id)?.box.text !== wanted.text) issues.push(`${object}: wrong filename or arguments`);
  }
  if (source.witness?.structural) {
    const box = saved.boxes.find(({ box }) => box.varname === 'native_source_proof')?.box;
    if (box?.maxclass !== 'live.numbox' || box.parameter_enable !== 1
        || box.saved_attribute_attributes?.valueof?.parameter_longname !== source.witness.name) {
      issues.push(`missing exposed Live parameter ${source.witness.name}`);
    }
  }
  if (parsed.entries.length !== 3) issues.push(`expected one patcher and two scripts, found ${parsed.entries.length} entries`);
  if (!isDeepStrictEqual(boxIds(source.patcher), boxIds(saved))) issues.push(`patch boxes differ (expected ${source.patcher.boxes.length}, found ${saved.boxes.length})`);
  if (Boolean(saved.openinpresentation) !== Boolean(source.patcher.openinpresentation)) issues.push('Open in Presentation differs');
  const byId = new Map(saved.boxes.map(({ box }) => [box.id, box]));
  for (const { box } of source.patcher.boxes) {
    const actual = byId.get(box.id);
    if (!actual) continue;
    // Max calculates object heights and some widths on save. Positions,
    // presentation membership and exposed parameter identities survive it.
    if (box.maxclass !== actual.maxclass || box.varname !== actual.varname
        || Boolean(box.parameter_enable) !== Boolean(actual.parameter_enable)
        || box.saved_attribute_attributes?.valueof?.parameter_longname !== actual.saved_attribute_attributes?.valueof?.parameter_longname
        || Boolean(box.presentation) !== Boolean(actual.presentation)
        || !isDeepStrictEqual(box.patching_rect?.slice(0, 2), actual.patching_rect?.slice(0, 2))
        || (box.presentation && !isDeepStrictEqual(box.presentation_rect?.slice(0, 3), actual.presentation_rect?.slice(0, 3)))) {
      issues.push(`object attributes or position differ at ${box.id}`);
    }
  }
  if (source.patcher.lines.length !== saved.lines.length) issues.push(`patch cord count differs (expected ${source.patcher.lines.length}, found ${saved.lines.length})`);
  for (const drift of [...unexplainedBoxDrift(normalized, source.patcher), ...frozenBankDrift(normalized, source.patcher)]) {
    issues.push(`source drift at ${drift.id}`);
  }
  if (homeDirectoryPaths(normalized).length) issues.push('a machine-specific path survived normalization');
  return { normalized, issues };
}

export async function buildTestCandidate(source) {
  // The patcher source as it stood at the October native freeze, kept as a
  // file so the check needs no git history (the public repo has none).
  const stdout = await readFile(path.join(root, 'device/Arranger.native-freeze.maxpat'), 'utf8');
  assert.ok(isDeepStrictEqual(nativeOnlyFields(source.patcher), nativeOnlyFields(JSON.parse(stdout).patcher)),
    'source includes an edit outside the replace-only sync; use a native Max capture');
  const seed = await readFile(path.join(root, 'device/build/Arranger-test.amxd'));
  const binding = readDeviceBinding(seed);
  assert.ok(binding.runtime.name.endsWith('-test.mjs'), 'expected the native harness freeze');
  const dependencies = source.patcher.dependency_cache.map(({ name, type }) => [name, type]).sort();
  assert.deepEqual(dependencies, [[binding.runtime.name, 'TEXT'], [binding.bridge.name, 'TEXT']].sort());
  let { buffer: device } = syncFrozenPatcher(seed, source.patcher);
  for (const [entry, payload] of [[binding.runtime, source.runtime], [binding.bridge, source.bridge]]) {
    device = replaceDependency(device, { name: entry.name, expectedSha256: entry.sha256, payload });
  }
  const { normalized, issues } = inspectSourceCandidate(device, source);
  assert.deepEqual(issues, [], 'candidate differs from the selected source');
  const auditDir = await mkdtemp(path.join(tmpdir(), 'arranger-repack-'));
  try {
    const files = ['candidate.amxd', 'runtime.bin', 'bridge.bin'].map((name) => path.join(auditDir, name));
    await Promise.all(files.map((file, i) => writeFile(file, [normalized, source.runtime, source.bridge][i])));
    const [container, payloads] = await Promise.all([
      run(process.execPath, [path.join(root, 'tools/amxd-audit.mjs'), files[0]]),
      run(process.execPath, [path.join(root, 'tools/audit-refreeze.mjs'), ...files]),
    ]);
    assert.equal(JSON.parse(container.stdout).sha256, digest(normalized));
    const { bundleOffset, bridgeOffset, cmdRoute } = JSON.parse(payloads.stdout);
    assert.ok(bundleOffset >= 0 && bridgeOffset >= 0 && cmdRoute === true, 'test device failed the release payload audit');
  } finally {
    await rm(auditDir, { recursive: true, force: true });
  }
  return normalized;
}
