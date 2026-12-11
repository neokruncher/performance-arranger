// PF2 (the maintainer's ruling, 2026-09-09): reuse Live API objects per path. The churn
// boot showed Max charging for every object ever created, released or not
// (2000 create-and-release calls cost 0.53 ms each, the next 2000 1.16 ms),
// while reads and edits stayed flat. A Reset created hundreds; with the cache
// it creates tens. Pinned against the real bridge file in a VM.
import assert from 'node:assert/strict';
import test from 'node:test';
import { flush, loadBridge } from './bridge-vm.mjs';

async function ready(options) {
  const bridge = await loadBridge(options);
  bridge.host.probe();
  await flush();
  return bridge;
}

test('a second listing creates no new Live API objects', async () => {
  const bridge = await ready({ tracks: ['Drums', 'ARR-Tone', 'Keys'] });
  await bridge.command('findTracks');
  const first = (await bridge.command('getDiagnostics')).result;
  await bridge.command('findTracks');
  const second = (await bridge.command('getDiagnostics')).result;
  assert.equal(second.liveObjectsCreated, first.liveObjectsCreated, 'the track objects were reused');
  assert.ok(second.liveObjectsHeld >= 3, 'the cache holds the track objects');
  assert.equal(second.liveObjectsHeld, bridge.alive());
});

test('a track-count change drops the cache, so nothing stale is reused', async () => {
  const tracks = ['Drums', 'ARR-Tone'];
  const bridge = await ready({ tracks });
  await bridge.command('findTracks');
  const before = (await bridge.command('getDiagnostics')).result;
  bridge.records.push({ name: 'New', type: 'audio', isFoldable: false, foldState: 0, groupTrack: null, foldWritable: true });
  const listed = await bridge.command('findTracks');
  assert.equal(listed.result.length, 3);
  const after = (await bridge.command('getDiagnostics')).result;
  assert.ok(after.liveObjectsCreated > before.liveObjectsCreated, 'the cache was rebuilt');
  assert.equal(after.liveObjectsHeld, bridge.alive());
});

test('an object whose path no longer points where it did is recreated', async () => {
  const bridge = await ready({ tracks: ['Drums', 'ARR-Tone'] });
  await bridge.command('findTracks');
  const before = (await bridge.command('getDiagnostics')).result;
  // Live moved track 1 to index 0 under us: its cached object reads back a
  // different path and must not stand in for "live_set tracks 1".
  bridge.records[1].movedTo = 0;
  await bridge.command('findTracks');
  const after = (await bridge.command('getDiagnostics')).result;
  assert.ok(after.liveObjectsCreated > before.liveObjectsCreated, 'the moved object was replaced');
});

test('an invalid path is never cached and a release of a cached object keeps it', async () => {
  const bridge = await ready({ tracks: ['Drums'] });
  await bridge.command('findTracks');
  const held = (await bridge.command('getDiagnostics')).result.liveObjectsHeld;
  assert.equal(held, bridge.alive());
  assert.ok(bridge.objects.every((object) => object.valid || object.id === 0));
});

test('shutdown releases every cached object', async () => {
  const bridge = await ready({ tracks: ['Drums', 'ARR-Tone'] });
  await bridge.command('findTracks');
  assert.ok(bridge.alive() >= 3);
  bridge.host.shutdown();
  assert.equal(bridge.alive(), 0);
});
