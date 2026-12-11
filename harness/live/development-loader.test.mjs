import assert from 'node:assert/strict';
import { access, readFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { REPO_ROOT } from './config.mjs';
import { UNFROZEN_DEVELOPMENT_LOADER } from './staging.mjs';

const DEVELOPMENT_DEVICE = path.join(REPO_ROOT, 'device', 'Arranger-dev.amxd');

test('C0A records the unfrozen loader as unsupported and retains the frozen fallback', async (context) => {
  assert.deepEqual(UNFROZEN_DEVELOPMENT_LOADER, {
    status: 'unsupported',
    supported: false,
    reason: 'max-search-path-did-not-resolve-stable-relative-dependencies',
    // live-version-pin: asserts the recorded UNFROZEN_DEVELOPMENT_LOADER constant, not the running Live
    liveVersion: '12.4.5',
    maxVersion: '9.1.5',
  });
  await assert.rejects(access(DEVELOPMENT_DEVICE), { code: 'ENOENT' });

  const capabilities = await readFile(
    path.join(REPO_ROOT, 'docs', 'platform-capabilities.md'),
    'utf8',
  );
  assert.match(
    capabilities,
    /\| Unfrozen development loader \| unsupported \|[^\n]+Live 12\.4\.5[^\n]+Max 9\.1\.5/u,
  );
  assert.match(capabilities, /can't find file `src\/lom-bridge\/spike-v8\.js`/u);
  assert.match(capabilities, /can't find file `src\/server-runtime\.mjs`/u);
  assert.match(capabilities, /retain the frozen production\/test AMXD workflow/u);

  context.diagnostic(JSON.stringify({
    status: UNFROZEN_DEVELOPMENT_LOADER.status,
    reason: UNFROZEN_DEVELOPMENT_LOADER.reason,
    candidateRetained: false,
    fallback: 'frozen-production-test-amxd',
  }));
});
