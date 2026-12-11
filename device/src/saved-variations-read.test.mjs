import assert from 'node:assert/strict';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { gzipSync } from 'node:zlib';
import { readSavedVariations, savedVariationsFor } from './saved-variations-read.mjs';

const CANONICAL_SET = new URL('../../harness/test-show/test-show.als', import.meta.url).pathname;

test('readSavedVariations gunzips the saved Set once and answers per track', async () => {
  const saved = await readSavedVariations(CANONICAL_SET, ['Kit Host', 'Rack Host', 'No Such Track']);
  assert.deepEqual(saved.get('Kit Host').variations.map(({ name }) => name).slice(0, 2), ['909', '808']);
  assert.deepEqual(saved.get('Rack Host').variations, []);
  assert.equal(saved.get('No Such Track'), null);
});

test('an unsaved Set, a missing file and a file that is not a gzipped Set all read as nothing saved', async () => {
  for (const filePath of ['', '/definitely/not/here.als']) {
    assert.deepEqual([...(await readSavedVariations(filePath, ['Kit Host'])).entries()], [['Kit Host', null]]);
  }
  const directory = await mkdtemp(path.join(tmpdir(), 'saved-variations-'));
  const junk = path.join(directory, 'junk.als');
  await writeFile(junk, 'not gzip');
  assert.equal((await readSavedVariations(junk, ['Kit Host'])).get('Kit Host'), null);
  const empty = path.join(directory, 'empty.als');
  await writeFile(empty, gzipSync('<Ableton />'));
  assert.equal((await readSavedVariations(empty, ['Kit Host'])).get('Kit Host'), null);
});

test('savedVariationsFor asks the adapter for the open Set\'s path on every read', async () => {
  const paths = [CANONICAL_SET, ''];
  const adapter = { getSetFilePath: async () => paths.shift() };
  const read = savedVariationsFor(adapter);
  assert.equal((await read(['Kit Host'])).get('Kit Host').variations.length, 9);
  assert.equal((await read(['Kit Host'])).get('Kit Host'), null, 'a second read follows the adapter, never a cache');
});
