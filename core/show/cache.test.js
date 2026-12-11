import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { compileSong } from '../compile/compile.js';
import { normalizePlan } from '../model/normalize.js';
import { NextSongCache } from './cache.js';

const fixture = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  'fixtures',
  'show-3-songs.json',
);

test('next-song cache holds only current and next compiled plans and binding status', async () => {
  const show = normalizePlan(JSON.parse(await readFile(fixture, 'utf8')));
  const compiled = [];
  const cache = new NextSongCache({
    show,
    compile: (song) => {
      compiled.push(song.id);
      return compileSong(song);
    },
  });
  assert.deepEqual(compiled, ['opening', 'seven-eight']);
  assert.deepEqual(
    [cache.current.songId, cache.next.songId],
    ['opening', 'seven-eight'],
  );
  assert.equal(cache.markBindings('current', 'ready'), 'ready');
  assert.equal(cache.markBindings('next', 'missing'), 'missing');
  assert.equal(cache.advance().bindingStatus, 'missing');
  assert.deepEqual(compiled, ['opening', 'seven-eight', 'five-four']);
  assert.equal(cache.next.songId, 'five-four');
  cache.advance();
  assert.equal(cache.current.songId, 'five-four');
  assert.equal(cache.next, null);
  assert.equal(cache.advance(), null);
});

test('next-song cache can prepare an explicit selected Song without compiling earlier Songs', async () => {
  const show = normalizePlan(JSON.parse(await readFile(fixture, 'utf8')));
  const compiled = [];
  const cache = new NextSongCache({
    show,
    startIndex: 1,
    compile: (song) => {
      compiled.push(song.id);
      return compileSong(song);
    },
  });
  assert.deepEqual(compiled, ['seven-eight', 'five-four']);
  assert.equal(cache.current.songId, 'seven-eight');
  assert.equal(cache.next.songId, 'five-four');
  assert.throws(
    () => new NextSongCache({ show, startIndex: 3 }),
    (error) => error.code === 'show.start_index',
  );
});
