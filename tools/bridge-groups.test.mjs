// PF5: preflight unfolds every group track. On 2026-09-08 Push did not follow
// to a Source whose group track was folded: Live refuses to select a track
// inside a folded group (track.select_readback). These pin the two bridge
// operations against the real bridge file with a LiveAPI stub.
import assert from 'node:assert/strict';
import test from 'node:test';
import { flush, loadBridge } from './bridge-vm.mjs';

const TRACKS = [
  { name: 'Folded', isFoldable: true, foldState: 1 },
  { name: 'Guitar DI', groupTrack: 'Folded' },
  { name: 'Open', isFoldable: true, foldState: 0 },
  { name: 'ARR-Tone' },
];

test('findGroupTracks lists every foldable track with its fold state and members', async () => {
  const bridge = await loadBridge({ tracks: TRACKS });
  bridge.host.probe();
  await flush();
  const groups = await bridge.command('findGroupTracks');
  assert.equal(groups.ok, true, JSON.stringify(groups));
  assert.deepEqual(groups.result, [
    { name: 'Folded', index: 0, foldState: 1, members: ['Guitar DI'] },
    { name: 'Open', index: 2, foldState: 0, members: [] },
  ]);
  // PF2: the track objects stay cached; nothing beyond them is held.
  assert.equal(bridge.alive(), 1 + TRACKS.length);
});

test('unfoldGroupTracks sets fold_state 0 on every folded group, reads it back, and names them', async () => {
  const bridge = await loadBridge({ tracks: TRACKS });
  bridge.host.probe();
  await flush();
  const unfolded = await bridge.command('unfoldGroupTracks');
  assert.equal(unfolded.ok, true, JSON.stringify(unfolded));
  assert.deepEqual(unfolded.result, { unfolded: ['Folded'], groups: ['Folded', 'Open'] });
  assert.equal(bridge.records[0].foldState, 0);
  const again = await bridge.command('unfoldGroupTracks');
  assert.deepEqual(again.result, { unfolded: [], groups: ['Folded', 'Open'] });
  assert.equal(bridge.alive(), 1 + TRACKS.length);
});

test('unfoldGroupTracks fails read-back when Live keeps the group folded', async () => {
  const bridge = await loadBridge({
    tracks: [{ name: 'Stuck', isFoldable: true, foldState: 1, foldWritable: false }],
  });
  bridge.host.probe();
  await flush();
  const refused = await bridge.command('unfoldGroupTracks');
  assert.equal(refused.ok, false);
  assert.equal(refused.error.code, 'group.fold_readback');
  assert.equal(refused.error.details.track, 'Stuck');
});

// PF7: the bridge holds plugsync ticks until the runtime has probed it.
test('the bridge relays transport ticks only between probe and shutdown', async () => {
  const bridge = await loadBridge();
  bridge.host.transport_clock(3.5);
  assert.equal(bridge.outlets.some(([kind]) => kind === 'transport_tick'), false, 'no tick before probe');
  bridge.host.probe();
  await flush();
  bridge.host.transport_clock(4.5);
  const tick = bridge.outlets.find(([kind]) => kind === 'transport_tick');
  assert.ok(tick, 'ticks flow once probed');
  assert.equal(tick[1], 4.5);
  bridge.host.shutdown();
  const before = bridge.outlets.length;
  bridge.host.transport_clock(5.5);
  assert.equal(bridge.outlets.length, before, 'no tick after shutdown');
});
