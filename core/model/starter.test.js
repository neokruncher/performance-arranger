import assert from 'node:assert/strict';
import test from 'node:test';
import { analyzePlanForEditor } from './editor-analysis.js';
import { validatePlan } from './schema.js';
import {
  createStarterShow,
  createStarterSong,
  STARTER_PART_NAME,
  STARTER_SHOW_NAME,
  STARTER_SONG_NAME,
} from './starter.js';

test('starter Show is a valid editable schema-v2 fixed-pool document', () => {
  const show = createStarterShow();
  assert.equal(show.schemaVersion, 2);
  assert.equal(show.name, STARTER_SHOW_NAME);
  assert.equal(show.rig.id, 'standard-4a6m');
  assert.equal(show.songs[0].name, STARTER_SONG_NAME);
  assert.equal(show.songs[0].parts[0].name, STARTER_PART_NAME);
  assert.equal(show.songs[0].arrangement[0].partId, show.songs[0].parts[0].id);
  assert.deepEqual(validatePlan(show), { ok: true, errors: [] });
  assert.deepEqual(analyzePlanForEditor(show).issues, []);
});

test('starter Songs receive independent stable Part identities', () => {
  const first = createStarterSong();
  const second = createStarterSong({ id: 'song-2', name: 'Song 2' });
  assert.equal(first.parts[0].id, 'song-1-part-1');
  assert.equal(second.parts[0].id, 'song-2-part-1');
  assert.notEqual(first.parts[0].id, second.parts[0].id);
});
