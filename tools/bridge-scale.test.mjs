// S2d: a key is `Root Scale` as Live's control bar shows it — the Set's
// root_note (0–11, 0 = C) and scale_name. These pin the bridge's write and
// read-back against the real bridge file with a LiveAPI stub: both are set on
// live_set and both are read back; Live's own rejection (a read-back that does
// not match) is scale.readback. T7 (2026-09-10, the proof audit): scale_mode,
// the control-bar Scale toggle Push's pad layout follows, was read and never
// written, so `keyFollows` was unprovable as built. A key write turns it on,
// or sets it as asked, and reads it back.
import assert from 'node:assert/strict';
import test from 'node:test';
import { flush, loadBridge } from './bridge-vm.mjs';

async function probed(options) {
  const bridge = await loadBridge(options);
  bridge.host.probe();
  await flush();
  return bridge;
}

test('getSetScale reads root_note, scale_name and scale_mode off the Song', async () => {
  const bridge = await probed({ scale: { rootNote: 9, scaleName: 'Minor Pentatonic', scaleMode: true } });
  const read = await bridge.command('getSetScale', []);
  assert.equal(read.ok, true, JSON.stringify(read));
  assert.deepEqual(read.result, { rootNote: 9, scaleName: 'Minor Pentatonic', scaleMode: true });
});

test('setSetScale writes root_note, scale_name and scale_mode and reads all three back', async () => {
  const bridge = await probed({});
  const written = await bridge.command('setSetScale', [2, 'Dorian', true]);
  assert.equal(written.ok, true, JSON.stringify(written));
  assert.deepEqual(written.result, { rootNote: 2, scaleName: 'Dorian', scaleMode: true });
  assert.deepEqual([bridge.song.rootNote, bridge.song.scaleName, bridge.song.scaleMode], [2, 'Dorian', true]);
  const restored = await bridge.command('setSetScale', [2, 'Dorian', false]);
  assert.equal(restored.result.scaleMode, false, 'the conformance suite puts the toggle back');
});

test('a Scale toggle Live keeps unchanged reads back as scale.readback', async () => {
  const bridge = await probed({ scale: { scaleModeWritable: false } });
  const refused = await bridge.command('setSetScale', [2, 'Dorian', true]);
  assert.equal(refused.ok, false, JSON.stringify(refused));
  assert.equal(refused.error.code, 'scale.readback');
  assert.equal(refused.error.details.property, 'scale_mode');
});

test('setSetScale refuses a root outside 0–11 or a blank name before writing', async () => {
  const bridge = await probed({});
  for (const args of [[12, 'Major'], [-1, 'Major'], [1.5, 'Major'], ['A', 'Major']]) {
    const refused = await bridge.command('setSetScale', args);
    assert.equal(refused.ok, false, JSON.stringify(refused));
    assert.equal(refused.error.code, 'scale.root_invalid', JSON.stringify(refused));
  }
  const blank = await bridge.command('setSetScale', [0, '']);
  assert.equal(blank.error.code, 'scale.name');
  assert.deepEqual([bridge.song.rootNote, bridge.song.scaleName], [0, 'Major']);
});

test('a scale name Live keeps unchanged reads back as scale.readback', async () => {
  const bridge = await probed({ scale: { scaleNames: ['Major', 'Minor'] } });
  const refused = await bridge.command('setSetScale', [9, 'Not A Live Scale']);
  assert.equal(refused.ok, false, JSON.stringify(refused));
  assert.equal(refused.error.code, 'scale.readback');
  assert.deepEqual(refused.error.details, { property: 'scale_name', expected: 'Not A Live Scale', actual: 'Major' });
});
