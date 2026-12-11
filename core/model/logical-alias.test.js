import assert from 'node:assert/strict';
import test from 'node:test';
import { uniqueLogicalAlias } from './logical-alias.js';

test('logical aliases share one suffix sequence across Sources, loops, and Assets', () => {
  const song = {
    sources: [
      { alias: 'Guitar', loops: ['Take', 'Take 2'] },
      { alias: 'Guitar 2', loops: [] },
    ],
    assets: [{ alias: 'Take 3' }],
  };
  assert.equal(uniqueLogicalAlias(song, 'Bass'), 'Bass');
  assert.equal(uniqueLogicalAlias(song, 'Guitar'), 'Guitar 3');
  assert.equal(uniqueLogicalAlias(song, 'Take'), 'Take 4');
});
