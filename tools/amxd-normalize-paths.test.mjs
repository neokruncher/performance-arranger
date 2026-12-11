// No committed artifact may carry a person's home directory — and no machine
// may be the only one allowed to freeze the device.
//
// `device/Arranger.amxd` names `/Users/performer/code/performance-arranger/device/
// build/...` in its `v8` and `node.script` box texts, so a freeze on the
// laptop would rewrite them to the laptop's paths and break the other Mac, and
// vice versa. P0 determined the sanctioned repacker cannot fix this: it
// refuses any entry that is not TEXT, and the patcher is JSON.
//
// These tests run against a container built here, byte by byte, so they need
// nothing checked out beside this repository — the lesson P1 paid for.
import assert from 'node:assert/strict';
import test from 'node:test';
import { entryBytes, parseContainer, readPatcher } from './amxd-container.mjs';
import { buildContainer } from './amxd-writer.mjs';
import { homeDirectoryPaths, normalizePatcherPaths } from './amxd-normalize-paths.mjs';

const BRIDGE = 'arranger-s10-v8-bridge-1.js';
const SERVER = 'arranger-s10-server-1.mjs';
const DEPENDENCIES = [
  { name: SERVER, body: 'SERVER-PAYLOAD-BYTES\nsecond line\n' },
  { name: BRIDGE, body: 'BRIDGE-PAYLOAD-BYTES\n' },
];

/** The two box texts exactly as Max writes them, in a plausible patcher. */
function patcherJson({ absolute = true } = {}) {
  const directory = absolute ? '/Users/performer/code/performance-arranger/device/build/' : '';
  return JSON.stringify({
    patcher: {
      boxes: [
        { box: { id: 'obj-v8', maxclass: 'v8', text: `v8 ${directory}${BRIDGE}` } },
        {
          box: {
            id: 'obj-node',
            maxclass: 'newobj',
            text: `node.script ${directory}${SERVER} @autostart 1 @watch 0`,
          },
        },
        // A path-shaped string that is NOT one of this container's
        // dependencies must survive: it is not ours to rewrite.
        { box: { id: 'obj-comment', maxclass: 'comment', text: 'see /Users/performer/notes.txt' } },
      ],
      dependency_cache: [{ name: BRIDGE }, { name: SERVER }],
    },
  }, null, 4);
}

test('both frozen box texts are rewritten to the bare filename', () => {
  const original = buildContainer(patcherJson(), DEPENDENCIES);
  const { buffer, rewrites } = normalizePatcherPaths(original);

  assert.equal(rewrites.length, 2);
  const parsed = parseContainer(buffer);
  const text = readPatcher(buffer, parsed).json.toString('utf8');
  const patcher = JSON.parse(text).patcher;
  assert.equal(patcher.boxes[0].box.text, `v8 ${BRIDGE}`);
  assert.equal(
    patcher.boxes[1].box.text,
    `node.script ${SERVER} @autostart 1 @watch 0`,
  );
  // A path that is not one of this container's dependencies is left alone; the
  // tool rewrites what the container itself carries, not every string that
  // looks like a path.
  assert.equal(patcher.boxes[2].box.text, 'see /Users/performer/notes.txt');
});

test('the embedded payloads and every entry metadatum are untouched', () => {
  const original = buildContainer(patcherJson(), DEPENDENCIES);
  const before = parseContainer(original);
  const { buffer } = normalizePatcherPaths(original);
  const after = parseContainer(buffer);

  assert.equal(after.entries.length, before.entries.length);
  for (const [index, entry] of before.entries.entries()) {
    const moved = after.entries[index];
    assert.equal(moved.name, entry.name);
    assert.equal(moved.type, entry.type);
    if (index === 0) continue;
    // Same bytes, at the new offset the shortened patcher left them at.
    assert.deepEqual(entryBytes(buffer, after, moved), entryBytes(original, before, entry));
    assert.equal(moved.sz32, entry.sz32);
    assert.ok(moved.of32 < entry.of32, 'a shortened patcher must pull the payloads back');
  }
});

test('normalising an already-normalised device is byte-identical', () => {
  const original = buildContainer(patcherJson(), DEPENDENCIES);
  const once = normalizePatcherPaths(original).buffer;
  const twice = normalizePatcherPaths(once);
  assert.equal(twice.rewrites.length, 0, 'nothing left to rewrite');
  assert.ok(twice.buffer.equals(once), 'idempotent');

  // And a device frozen machine-neutrally in the first place is untouched.
  const neutral = buildContainer(patcherJson({ absolute: false }), DEPENDENCIES);
  const result = normalizePatcherPaths(neutral);
  assert.equal(result.rewrites.length, 0);
  assert.ok(result.buffer.equals(neutral));
});

test('the home-directory gate reports what normalisation could not remove', () => {
  const original = buildContainer(patcherJson(), DEPENDENCIES);
  assert.deepEqual(
    homeDirectoryPaths(normalizePatcherPaths(original).buffer),
    ['/Users/performer/notes.txt'],
    'only the comment survives, and it is not a dependency path',
  );
  const clean = buildContainer(
    JSON.stringify({ patcher: { boxes: [{ box: { text: `v8 ${BRIDGE}` } }] } }),
    DEPENDENCIES,
  );
  assert.deepEqual(homeDirectoryPaths(normalizePatcherPaths(clean).buffer), []);
});
