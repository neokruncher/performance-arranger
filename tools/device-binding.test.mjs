import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { buildContainer } from './amxd-writer.mjs';
import { bindingVerdict, readDeviceBinding } from './device-binding.mjs';

const PATCHER = JSON.stringify({ patcher: { boxes: [] } });
const hashOf = (buffer) => createHash('sha256').update(buffer).digest('hex');

function container({ runtime = 'runtime v1', bridge = 'bridge v1', patcher = PATCHER } = {}) {
  return buildContainer(patcher, [
    { name: 'arranger-s10-server-1.mjs', body: runtime },
    { name: 'arranger-s10-v8-bridge-1.js', body: bridge },
  ]);
}

test('a frozen container reports its patcher, runtime and bridge by role', () => {
  const binding = readDeviceBinding(container());
  assert.equal(binding.sha256, hashOf(container()));
  assert.equal(binding.patcher.name, 'Arranger.amxd');
  assert.equal(binding.runtime.name, 'arranger-s10-server-1.mjs');
  assert.equal(binding.bridge.name, 'arranger-s10-v8-bridge-1.js');
  assert.equal(binding.runtime.sha256, hashOf(Buffer.from('runtime v1', 'latin1')));
  assert.equal(binding.bridge.sha256, hashOf(Buffer.from('bridge v1', 'latin1')));
});

// Roles are read from the entries, never assumed from their order. A guessed
// role would bind a sign-off to the wrong bytes, which is worse than refusing.
test('a container whose roles cannot be told apart refuses rather than guessing', () => {
  assert.throws(
    () => readDeviceBinding(buildContainer(PATCHER, [
      { name: 'arranger-a.mjs', body: 'one' },
      { name: 'arranger-b.mjs', body: 'two' },
    ])),
    /expected exactly one runtime entry, found 2/u,
  );
  assert.throws(
    () => readDeviceBinding(buildContainer(PATCHER, [{ name: 'only-a-bridge.js', body: 'x' }])),
    /expected exactly one runtime entry, found 0/u,
  );
});

test('the patcher moving alone keeps the binding; the runtime moving breaks it', async () => {
  const signed = container();
  const current = readDeviceBinding(container({ patcher: JSON.stringify({ patcher: { boxes: [], note: 'moved' } }) }));
  const findCommitted = async (wanted) => (wanted === hashOf(signed) ? signed : null);

  const kept = await bindingVerdict({
    recorded: hashOf(signed), current, file: 'device/Arranger.amxd', findCommitted,
  });
  assert.equal(kept.ok, true, kept.error);
  assert.match(kept.note, /carries the same runtime .* and bridge/u);

  const rebuilt = readDeviceBinding(container({ runtime: 'runtime v2' }));
  const broken = await bindingVerdict({
    recorded: hashOf(signed), current: rebuilt, file: 'device/Arranger.amxd', findCommitted,
  });
  assert.equal(broken.ok, false);
  assert.match(broken.error, /re-sign this gate against the current device — its runtime changed/u);
});

test('naming the container the repository holds needs no history at all', async () => {
  const current = readDeviceBinding(container());
  const verdict = await bindingVerdict({
    recorded: current.sha256,
    current,
    file: 'device/Arranger.amxd',
    findCommitted: async () => {
      throw new Error('history must not be consulted for the container on disk');
    },
  });
  assert.equal(verdict.ok, true);
  assert.match(verdict.note, /names the container the repository holds/u);
});

// Provenance that cannot be produced is not provenance: a hash typed by hand,
// or a container built on a machine and never committed, has nothing behind it.
test('a container this repository never committed is refused by name', async () => {
  const current = readDeviceBinding(container());
  const verdict = await bindingVerdict({
    recorded: 'f'.repeat(64),
    current,
    file: 'device/Arranger.amxd',
    findCommitted: async () => null,
  });
  assert.equal(verdict.ok, false);
  assert.match(verdict.error, /has never committed at device\/Arranger\.amxd/u);
});

// The real repository, end to end: the device built from this checkout
// (`npm run build:device`, run by `pretest`) is a readable frozen container.
// It is no longer tracked in git, so there is no history to find it in.
test('the device built from this checkout reads cleanly', async () => {
  const { deviceBindingOfFile } = await import('./device-binding.mjs');
  const binding = await deviceBindingOfFile('device/Arranger.amxd');
  assert.ok(binding, 'device/Arranger.amxd must be a readable frozen container');
  assert.match(binding.runtime.sha256, /^[0-9a-f]{64}$/u);
  assert.match(binding.bridge.sha256, /^[0-9a-f]{64}$/u);
});
