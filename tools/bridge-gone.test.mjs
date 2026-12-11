// PFR housekeeping (2026-09-09): the bridge's dead-latch. Two Live crashes
// came from bridge work still in flight when the device was deleted; once the
// device is gone nothing may touch Live or the outlet again. Pinned against
// the real bridge file with the LiveAPI stub (tools/bridge-vm.mjs).
import assert from 'node:assert/strict';
import test from 'node:test';
import { flush, loadBridge } from './bridge-vm.mjs';

async function ready() {
  const bridge = await loadBridge({ tracks: ['Drums', 'ARR-Tone'] });
  bridge.host.probe();
  await flush();
  return bridge;
}

test('after notifydeleted the bridge answers nothing and touches no cached object', async () => {
  const bridge = await ready();
  await bridge.command('findTracks');
  const held = bridge.alive();
  assert.ok(held >= 3);
  const outletsBefore = bridge.outlets.length;
  bridge.host.notifydeleted();
  bridge.host.adapter_command('gone-1', encodeURIComponent(JSON.stringify({ method: 'findTracks', args: [] })));
  await flush();
  assert.equal(bridge.outlets.length, outletsBefore, 'no outlet after the device is gone');
  // The cache was dropped without releasing (the objects belong to Max now).
  assert.equal(bridge.alive(), held, 'freed objects are not written to');
  bridge.host.transport_clock(4);
  assert.equal(bridge.outlets.length, outletsBefore, 'no tick after the device is gone');
});

test('shutdown after notifydeleted leaves the objects alone and reports nothing', async () => {
  const bridge = await ready();
  await bridge.command('findTracks');
  const held = bridge.alive();
  const outletsBefore = bridge.outlets.length;
  bridge.host.notifydeleted();
  bridge.host.shutdown();
  assert.equal(bridge.outlets.length, outletsBefore);
  assert.equal(bridge.alive(), held);
});

test('a live bridge still releases everything on shutdown and says so', async () => {
  const bridge = await ready();
  await bridge.command('findTracks');
  bridge.host.shutdown();
  assert.equal(bridge.alive(), 0);
  assert.ok(bridge.outlets.some(([kind]) => kind === 'bridge_stopped'));
});
