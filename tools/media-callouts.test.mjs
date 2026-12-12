import assert from 'node:assert/strict';
import { readFile, stat } from 'node:fs/promises';
import test from 'node:test';
import { PERFORMER_CALLOUTS, SET_EDITOR_CALLOUTS } from './media-callouts.mjs';

const guide = await readFile(new URL('../docs/user-guide.md', import.meta.url), 'utf8');

function section(number) {
  const start = guide.indexOf(`## ${number}. `);
  assert.notEqual(start, -1, `section ${number} is missing`);
  const next = guide.indexOf('\n## ', start + 1);
  return guide.slice(start, next === -1 ? undefined : next);
}

function assertLabelled(sectionText, heading, image, callouts) {
  assert.match(sectionText, new RegExp(`^${heading}\\n\\n!\\[[^\\]]+\\]\\(media/${image}\\)`));
  assert.deepEqual(callouts.map(({ number }) => number), callouts.map((_, index) => index + 1));
  for (const { number, label } of callouts) {
    assert.ok(sectionText.includes(`${number} · ${label}`), `${image}: ${number} · ${label} is not in the text`);
  }
}

test('section 6 opens with the labelled Set Editor picture and matching callouts', async () => {
  assertLabelled(section(6), '## 6\\. The Set Editor', 'set-editor-labelled.png', SET_EDITOR_CALLOUTS);
  assert.ok((await stat(new URL('../docs/media/set-editor-labelled.png', import.meta.url))).size > 0);
});

test('section 10 opens with the labelled performer picture and matching callouts', async () => {
  assertLabelled(section(10), '## 10\\. Performing: the performer screen', 'performer-labelled.png', PERFORMER_CALLOUTS);
  assert.ok((await stat(new URL('../docs/media/performer-labelled.png', import.meta.url))).size > 0);
});
