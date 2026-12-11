import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { compileSong } from '../core/compile/compile.js';
import { normalizePlan } from '../core/model/normalize.js';
import { validatePlan } from '../core/model/schema.js';

const fixture = normalizePlan(JSON.parse(await readFile(
  new URL('../harness/fixtures/m1-proof.json', import.meta.url),
  'utf8',
)));
const compiled = compileSong(fixture.songs[0]);
const smoke = await readFile(new URL('./smoke-rig.mjs', import.meta.url), 'utf8');

test('M10 proof fixture is six Parts with four allocated voices per Source', () => {
  assert.deepEqual(validatePlan(fixture), { ok: true, errors: [] });
  assert.deepEqual(compiled.errors, []);
  assert.equal(compiled.parts.length, 6);
  assert.equal(compiled.song.totalBars, 6);
  for (const source of ['Tone', 'Keys']) {
    assert.deepEqual(
      [...new Set(Object.values(compiled.voiceMap[source]).map(({ voice }) => voice))],
      [1, 2, 3, 4],
    );
  }
  const kinds = new Set(compiled.parts.flatMap(({ events }) => events.map(({ kind }) => kind)));
  for (const kind of ['recordLoop', 'playLoop', 'stopLoop', 'monitorOn', 'monitorOff', 'holdAtEnd']) {
    assert.equal(kinds.has(kind), true, kind);
  }
});

test('smoke:rig prints the rig-walk listening and interface checklist', () => {
  for (const required of [
    'ARR-Tone',
    'audio-interface input',
    'planned bar',
    'Monitor Off',
    'Monitor On',
    'Hold',
    'Continue',
    'Panic',
    'live input remains audible',
  ]) assert.match(smoke, new RegExp(required, 'u'));
});

test('smoke:rig prints the hash of the device the walk covers', () => {
  // A walk recorded without the build it walked cannot be matched to a commit
  // later; the checklist prints the hash so the record carries it.
  assert.match(smoke, /device\/Arranger\.amxd/u);
  assert.match(smoke, /sha256/u);
});
