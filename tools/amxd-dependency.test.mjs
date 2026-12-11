import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { AmxdFormatError, entryBytes, parseAmxd, replaceDependency, sha256Hex } from './amxd-dependency.mjs';

const run = promisify(execFile);
const ROOT = fileURLToPath(new URL('../', import.meta.url));
const DEVICE = path.join(ROOT, 'device', 'Arranger.amxd');

// An independently constructed frozen container, so the parser is not only
// checked against bytes it has already seen.
function chunk(tag, payload, { le = false, inclusive = false } = {}) {
  const header = Buffer.alloc(8);
  header.write(tag, 0, 'latin1');
  const size = payload.length + (inclusive ? 8 : 0);
  if (le) header.writeUInt32LE(size, 4); else header.writeUInt32BE(size, 4);
  return Buffer.concat([header, payload]);
}
const be32 = (value) => { const b = Buffer.alloc(4); b.writeUInt32BE(value); return b; };
const footer = (tag, payload) => chunk(tag, payload, { inclusive: true });

function synthetic({ patcherJson = '{"patcher":{"boxes":[]}}', deps = [] } = {}) {
  const files = [
    { name: 'Synth.amxd', type: 'JSON', flag: 17, payload: Buffer.from(patcherJson) },
    ...deps.map((dep) => ({ type: 'TEXT', flag: 0, ...dep, payload: Buffer.from(dep.payload) })),
  ];
  let offset = 16;
  for (const file of files) { file.of32 = offset; offset += file.payload.length; }
  const dires = files.map((file) => {
    const raw = Buffer.from(`${file.name}\0`);
    const name = Buffer.concat([raw], Math.ceil(raw.length / 4) * 4);
    return footer('dire', Buffer.concat([
      footer('type', Buffer.from(file.type, 'latin1')), footer('fnam', name),
      footer('sz32', be32(file.payload.length)), footer('of32', be32(file.of32)),
      footer('vers', be32(0)), footer('flag', be32(file.flag)), footer('mdat', be32(0)),
    ]));
  });
  const head = Buffer.alloc(16);
  head.write('mx@c', 0, 'latin1');
  head.writeUInt32BE(16, 4);
  head.writeBigUInt64BE(BigInt(offset), 8);
  return Buffer.concat([
    chunk('ampf', Buffer.from('aaaa', 'latin1'), { le: true }),
    chunk('meta', Buffer.alloc(4), { le: true }),
    chunk('ptch', Buffer.concat([head, ...files.map((f) => f.payload), footer('dlst', Buffer.concat(dires))]), { le: true }),
  ]);
}

async function deviceAndDependency() {
  const buffer = await readFile(DEVICE);
  const parsed = parseAmxd(buffer);
  const target = parsed.entries.find((entry) => entry.type === 'TEXT');
  return { buffer, target, original: Buffer.from(entryBytes(buffer, parsed, target)) };
}

test('the committed device parses: JSON patcher first, TEXT dependencies after', async () => {
  const parsed = parseAmxd(await readFile(DEVICE));
  assert.equal(parsed.entries[0].type, 'JSON');
  assert.ok(parsed.entries.length >= 2 && parsed.entries.slice(1).every((e) => e.type === 'TEXT'));
});

test('grow then restore a dependency returns the exact original bytes', async () => {
  const { buffer, target, original } = await deviceAndDependency();
  const grown = Buffer.concat([original, Buffer.from('\n// round-trip probe\n')]);
  const modified = replaceDependency(buffer, { name: target.name, expectedSha256: sha256Hex(original), payload: grown });
  assert.equal(modified.length, buffer.length + grown.length - original.length);
  const restored = replaceDependency(modified, { name: target.name, expectedSha256: sha256Hex(grown), payload: original });
  assert.ok(restored.equals(buffer));
});

test('refuses a wrong hash, an unknown name, the patcher, and a duplicate name', async () => {
  const { buffer, target } = await deviceAndDependency();
  const x = Buffer.from('x');
  assert.throws(() => replaceDependency(buffer, { name: target.name, expectedSha256: '0'.repeat(64), payload: x }), /does not match expected/);
  assert.throws(() => replaceDependency(buffer, { name: 'missing.js', expectedSha256: '0'.repeat(64), payload: x }), /exactly one entry/);
  const parsed = parseAmxd(buffer);
  const patcher = Buffer.from(entryBytes(buffer, parsed, parsed.entries[0]));
  assert.throws(() => replaceDependency(buffer, { name: parsed.entries[0].name, expectedSha256: sha256Hex(patcher), payload: patcher }), /only TEXT/);
  const dup = 'const BUILD = "dup";\n';
  const twin = synthetic({ deps: [{ name: 'dup.js', payload: dup }, { name: 'dup.js', payload: dup }] });
  assert.throws(() => replaceDependency(twin, { name: 'dup.js', expectedSha256: sha256Hex(Buffer.from(dup)), payload: x }), /exactly one entry/);
});

test('rejects malformed containers', () => {
  const good = synthetic({ deps: [{ name: 'runtime.mjs', payload: 'export {};\n' }] });
  assert.equal(parseAmxd(good).entries[1].name, 'runtime.mjs');
  const ciph = Buffer.from(good); ciph.write('ciph', 0, 'latin1');
  assert.throws(() => parseAmxd(ciph), /expected ampf/);
  assert.throws(() => parseAmxd(good.subarray(0, good.length - 4)), AmxdFormatError);
  assert.throws(() => parseAmxd(synthetic({ patcherJson: 'not json' })), /not valid JSON/);
});

test('the audit and repack CLIs report, replace, and refuse to overwrite', async () => {
  const { target, original } = await deviceAndDependency();
  const dir = await mkdtemp(path.join(tmpdir(), 'amxd-cli-'));
  try {
    const audit = JSON.parse((await run(process.execPath, [path.join(ROOT, 'tools/amxd-audit.mjs'), DEVICE])).stdout);
    assert.ok(audit.entries.some((entry) => entry.name === target.name && entry.sha256 === sha256Hex(original)));
    const payload = path.join(dir, 'new.mjs');
    await writeFile(payload, Buffer.concat([original, Buffer.from('\n// cli probe\n')]));
    const args = [path.join(ROOT, 'tools/amxd-repack.mjs'), '--in', DEVICE, '--name', target.name,
      '--expected-sha256', sha256Hex(original), '--payload', payload, '--out', path.join(dir, 'out.amxd')];
    const summary = JSON.parse((await run(process.execPath, args)).stdout);
    assert.equal(summary.replaced.delta, 14);
    await assert.rejects(run(process.execPath, args), (error) => error.code === 2 && /already exists/.test(error.stderr));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
