// The release path may not depend on a file that cannot be checked out.
//
// `release:refresh` step 4 (the repo byte audit) shells out to a small script
// that, until 2026-09-05, lived only in ignored `harness/out/` — authored by
// hand on the Mac Studio on 2026-08-31 and present on exactly one machine. It
// was in no repository and nothing in the tree generated it, so step 4 could
// not run anywhere else. The first laptop session discovered this by failing
// to run a release refresh at all.
//
// These tests pin the tool to a tracked location and pin the three fields
// `byteAudit` actually asserts, so neither can drift back.
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const AUDIT_TOOL = path.join(REPO_ROOT, 'tools', 'audit-refreeze.mjs');

async function runAudit(amxdFile, bundleFile, bridgeFile) {
  const { stdout } = await execFileAsync(
    'node',
    [AUDIT_TOOL, amxdFile, bundleFile, bridgeFile],
    { cwd: REPO_ROOT, maxBuffer: 1024 * 1024 },
  );
  return JSON.parse(stdout);
}

test('the byte-audit tool is tracked under tools/', async () => {
  // readFile, not existsSync: a dangling symlink or a directory would both
  // pass an existence check and fail the gate at the moment it matters.
  const source = await readFile(AUDIT_TOOL, 'utf8');
  assert.match(source, /bundleOffset/u, 'the tracked tool must be the byte auditor');
});

test('release:refresh resolves the auditor from tools/, never from ignored harness/out/', async () => {
  const source = await readFile(
    path.join(REPO_ROOT, 'harness', 'live', 'release-refresh.mjs'),
    'utf8',
  );
  assert.match(
    source,
    /'tools',\s*'audit-refreeze\.mjs'/u,
    'byteAudit must resolve the auditor from the tracked tools/ directory',
  );
  assert.doesNotMatch(
    source,
    /'harness',\s*'out',\s*'audit-refreeze\.mjs'/u,
    'the auditor must not be read from the ignored harness/out/ directory',
  );
});

test('the auditor reports embedded offsets and /cmd presence', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'arranger-audit-'));
  try {
    const bundle = Buffer.from('BUNDLE-BYTES-arranger-runtime\n');
    const bridge = Buffer.from('BRIDGE-BYTES-spike-v8\n');
    const bundleFile = path.join(directory, 'bundle.mjs');
    const bridgeFile = path.join(directory, 'bridge.js');
    const embedded = path.join(directory, 'embedded.amxd');
    const absent = path.join(directory, 'absent.amxd');
    await writeFile(bundleFile, bundle);
    await writeFile(bridgeFile, bridge);
    // A production container embeds both payloads and carries no /cmd route;
    // the harness build is the one that opts into /cmd.
    await writeFile(embedded, Buffer.concat([
      Buffer.from('ampf-header'), bundle, Buffer.from('----'), bridge, Buffer.from('tail'),
    ]));
    await writeFile(absent, Buffer.from('ampf-header only, with a /cmd route'));

    const found = await runAudit(embedded, bundleFile, bridgeFile);
    assert.ok(found.bundleOffset >= 0, 'embedded bundle bytes must be located');
    assert.ok(found.bridgeOffset >= 0, 'embedded bridge bytes must be located');
    assert.ok(found.bridgeOffset > found.bundleOffset, 'offsets must be real positions');
    assert.equal(found.cmdRoute, false, 'a production container carries no /cmd route');

    const missing = await runAudit(absent, bundleFile, bridgeFile);
    assert.equal(missing.bundleOffset, -1, 'absent bundle bytes must report -1');
    assert.equal(missing.bridgeOffset, -1, 'absent bridge bytes must report -1');
    assert.equal(missing.cmdRoute, true, 'a /cmd route present in the bytes must be reported');
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
