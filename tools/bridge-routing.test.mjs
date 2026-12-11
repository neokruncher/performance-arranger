// S2R walk fix 4 (2026-09-09): the editor's capture-channel picker offered
// `Any channel · 121 · Custom…` and the stored `All Channels` fell to Custom.
// The number was Live's routing `identifier`, which the bridge used as a name
// whenever an entry carried no display_name — No Input's sole channel does
// not — so it changed per session and per track (120 and 84 on the earlier
// walk). A routing's name is its display_name; an entry without one is not
// a choice. Pinned against the real bridge file with a LiveAPI stub that
// answers the routing properties as Live does.
import assert from 'node:assert/strict';
import test from 'node:test';
import { flush, loadBridge } from './bridge-vm.mjs';

const CHANNELS = [
  { display_name: 'All Channels', identifier: 121 },
  { display_name: 'Ch. 1', identifier: 122 },
  { display_name: 'Ch. 2', identifier: 123 },
];
const ROUTES = [
  { display_name: 'No Input', identifier: 17 },
  { display_name: 'All Ins', identifier: 18 },
  { display_name: 'FromPush', identifier: 41 },
];

async function probed(options) {
  const bridge = await loadBridge(options);
  bridge.host.probe();
  await flush();
  return bridge;
}

test('a routing without a display name is never reported as a name, current or available', async () => {
  const bridge = await probed({
    tracks: [{
      name: 'ARR-S1-MIDI', type: 'midi',
      inputRouting: ROUTES[0], inputChannel: { identifier: 119 },
      availableInputRoutings: ROUTES, availableInputChannels: [{ identifier: 119 }],
    }, {
      name: 'ARR-S2-MIDI', type: 'midi',
      inputRouting: ROUTES[1], inputChannel: CHANNELS[0],
      availableInputRoutings: ROUTES, availableInputChannels: [...CHANNELS, { display_name: '', identifier: 124 }],
    }],
  });
  const inspected = await bridge.command('inspectTracks', [['ARR-S1-MIDI', 'ARR-S2-MIDI'], { routings: true }]);
  assert.equal(inspected.ok, true, JSON.stringify(inspected));
  const [idle, live] = inspected.result;
  assert.equal(idle.inputRouting, 'No Input');
  assert.equal(idle.inputSubRouting, '', 'No Input has no channel to name');
  assert.deepEqual(idle.availableInputRoutings, ['No Input', 'All Ins', 'FromPush']);
  assert.deepEqual(idle.availableInputSubRoutings, [], 'an identifier is not a channel');
  assert.equal(live.inputRouting, 'All Ins');
  assert.equal(live.inputSubRouting, 'All Channels');
  assert.deepEqual(live.availableInputSubRoutings, ['All Channels', 'Ch. 1', 'Ch. 2']);
});
