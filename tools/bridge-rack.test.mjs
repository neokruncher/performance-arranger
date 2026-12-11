// S2b / S2R walk fix (2026-09-09): a sound is the one Rack chain left
// unmuted, every other chain muted with read-back, the selector parked at 0.
// These pin the chain walk and the mute write against the real bridge file
// with a LiveAPI stub: chains and their mutes are enumerated on any track
// (the canonical Set's non-ARR `Rack Host`), the write lands only on an ARR-
// Source or the fixture host, and a chain the Rack lacks is refused.
import assert from 'node:assert/strict';
import test from 'node:test';
import { flush, loadBridge } from './bridge-vm.mjs';

const RACK = {
  name: 'Instrument Rack', className: 'InstrumentGroupDevice',
  chains: ['Keys', 'Pad'], selector: { value: 0, min: 0, max: 127 },
};
const TRACKS = [
  { name: 'Drums', devices: [{ name: 'Drum Buss', className: 'DrumBuss' }] },
  { name: 'Rack Host', type: 'midi', devices: [RACK] },
  { name: 'ARR-S1-MIDI', type: 'midi', devices: [{ name: 'Operator', className: 'Operator' }, RACK] },
  { name: 'ARR-S2-MIDI', type: 'midi' },
  { name: 'ARR-Tone' },
];

async function probed(options) {
  const bridge = await loadBridge(options);
  bridge.host.probe();
  await flush();
  return bridge;
}

test('rackChains enumerates a Rack on any track: device, chain names and the selector range', async () => {
  const bridge = await probed({ tracks: TRACKS });
  const host = await bridge.command('rackChains', ['Rack Host']);
  assert.equal(host.ok, true, JSON.stringify(host));
  assert.deepEqual(host.result, {
    track: 'Rack Host',
    device: { index: 0, name: 'Instrument Rack', className: 'InstrumentGroupDevice' },
    chains: ['Keys', 'Pad'],
    chainStates: [{ name: 'Keys', muted: false }, { name: 'Pad', muted: false }],
    selector: { value: 0, min: 0, max: 127 },
  });
  // The first Instrument Rack on the track, whatever sits before it.
  const source = await bridge.command('rackChains', ['ARR-S1-MIDI']);
  assert.equal(source.result.device.index, 1);
  assert.deepEqual(source.result.chains, ['Keys', 'Pad']);
});

test('rackChains reports what it found when a track holds no Instrument Rack', async () => {
  const bridge = await probed({ tracks: TRACKS });
  const none = await bridge.command('rackChains', ['Drums']);
  assert.equal(none.ok, false);
  assert.equal(none.error.code, 'rack.missing');
  assert.deepEqual(none.error.details, {
    track: 'Drums',
    devices: [{ name: 'Drum Buss', className: 'DrumBuss' }],
  });
  const missing = await bridge.command('rackChains', ['Nope']);
  assert.equal(missing.error.code, 'track.missing');
});

test('inspectTracks carries the Rack only when asked, as it does the routing lists', async () => {
  const bridge = await probed({ tracks: TRACKS });
  const plain = await bridge.command('inspectTracks', [['ARR-S1-MIDI', 'ARR-S2-MIDI']]);
  assert.equal(plain.ok, true, JSON.stringify(plain));
  assert.equal('rack' in plain.result[0], false);
  const withRack = await bridge.command('inspectTracks', [['ARR-S1-MIDI', 'ARR-S2-MIDI'], { rack: true }]);
  assert.equal(withRack.ok, true, JSON.stringify(withRack));
  assert.deepEqual(withRack.result[0].rack, {
    device: { index: 1, name: 'Instrument Rack', className: 'InstrumentGroupDevice' },
    chains: ['Keys', 'Pad'],
    chainStates: [{ name: 'Keys', muted: false }, { name: 'Pad', muted: false }],
    selector: { value: 0, min: 0, max: 127 },
  });
  assert.equal(withRack.result[0].deviceCount, 2);
  assert.equal(withRack.result[1].rack, null);
});

test('setRackChain unmutes the chosen chain, mutes the rest, parks the selector at 0, and reads all back', async () => {
  const bridge = await probed({ tracks: TRACKS });
  bridge.records[2].devices[1].selector.value = 3;
  const pad = await bridge.command('setRackChain', ['ARR-S1-MIDI', 'Pad']);
  assert.equal(pad.ok, true, JSON.stringify(pad));
  assert.deepEqual(pad.result, {
    track: 'ARR-S1-MIDI', chain: 'Pad', chains: ['Keys', 'Pad'], muted: [true, false], selector: 0,
  });
  assert.deepEqual(bridge.records[2].devices[1].chains.map(({ mute }) => mute), [1, 0]);
  assert.equal(bridge.records[2].devices[1].selector.value, 0, 'the selector is parked at 0');
  const keys = await bridge.command('setRackChain', ['ARR-S1-MIDI', 'Keys']);
  assert.deepEqual(keys.result, {
    track: 'ARR-S1-MIDI', chain: 'Keys', chains: ['Keys', 'Pad'], muted: [false, true], selector: 0,
  });
  const states = await bridge.command('rackChains', ['ARR-S1-MIDI']);
  assert.deepEqual(states.result.chainStates, [{ name: 'Keys', muted: false }, { name: 'Pad', muted: true }]);
  const cleared = await bridge.command('setRackChain', ['ARR-S1-MIDI', null]);
  assert.deepEqual([cleared.result.chain, cleared.result.muted], [null, [false, false]]);
  // The fixture host is the one non-ARR track the write may land on.
  const host = await bridge.command('setRackChain', ['Rack Host', 'Pad']);
  assert.equal(host.ok, true, JSON.stringify(host));
  assert.deepEqual(host.result.muted, [true, false]);
  // Object accounting: the device subtree is cached like the tracks.
  assert.ok(bridge.alive() >= 1 + TRACKS.length);
});

test('setRackChain refuses a chain the Rack does not hold, a non-ARR track, an index, and a silent mute or selector', async () => {
  const bridge = await probed({ tracks: TRACKS });
  const missingChain = await bridge.command('setRackChain', ['ARR-S1-MIDI', 'Lead']);
  assert.equal(missingChain.ok, false);
  assert.equal(missingChain.error.code, 'rack.chain_missing');
  assert.deepEqual(missingChain.error.details, { track: 'ARR-S1-MIDI', chain: 'Lead', chains: ['Keys', 'Pad'] });
  assert.deepEqual(bridge.records[2].devices[1].chains.map(({ mute }) => mute), [0, 0], 'nothing written');
  const other = await bridge.command('setRackChain', ['Drums', 'Pad']);
  assert.equal(other.error.code, 'track.name');
  const noRack = await bridge.command('setRackChain', ['ARR-S2-MIDI', 'Pad']);
  assert.equal(noRack.error.code, 'rack.missing');
  const badChain = await bridge.command('setRackChain', ['ARR-S1-MIDI', 1]);
  assert.equal(badChain.error.code, 'rack.chain');

  const stuckMute = await probed({
    tracks: [{
      name: 'ARR-S1-MIDI', type: 'midi',
      devices: [{ ...RACK, chains: [{ name: 'Keys', muteWritable: false }, 'Pad'] }],
    }],
  });
  const refusedMute = await stuckMute.command('setRackChain', ['ARR-S1-MIDI', 'Pad']);
  assert.equal(refusedMute.ok, false);
  assert.equal(refusedMute.error.code, 'rack.mute_readback');
  assert.deepEqual(refusedMute.error.details, { track: 'ARR-S1-MIDI', chain: 'Keys', expected: true, actual: false });

  const stuckSelector = await probed({
    tracks: [{ name: 'ARR-S1-MIDI', type: 'midi', devices: [{ ...RACK, selector: { value: 2, min: 0, max: 127 }, selectorWritable: false }] }],
  });
  const refusedSelector = await stuckSelector.command('setRackChain', ['ARR-S1-MIDI', 'Pad']);
  assert.equal(refusedSelector.ok, false);
  assert.equal(refusedSelector.error.code, 'rack.selector_readback');
  assert.deepEqual(refusedSelector.error.details, { track: 'ARR-S1-MIDI', expected: 0, actual: 2 });
});

test('an empty Instrument Rack inserted through the stock-device insert has nothing to select', async () => {
  const bridge = await probed({ tracks: TRACKS });
  const inserted = await bridge.command('ensureStockDevice', ['ARR-S2-MIDI', 'Instrument Rack']);
  assert.equal(inserted.ok, true, JSON.stringify(inserted));
  assert.equal(inserted.result.className, 'InstrumentGroupDevice');
  assert.equal(inserted.result.inserted, true);
  const empty = await bridge.command('rackChains', ['ARR-S2-MIDI']);
  assert.deepEqual([empty.result.chains, empty.result.chainStates], [[], []]);
  const byName = await bridge.command('setRackChain', ['ARR-S2-MIDI', 'Keys']);
  assert.equal(byName.error.code, 'rack.chain_missing');
  const cleared = await bridge.command('setRackChain', ['ARR-S2-MIDI', null]);
  assert.deepEqual(cleared.result, { track: 'ARR-S2-MIDI', chain: null, chains: [], muted: [], selector: 0 });
});

// 2026-09-20, the maintainer's rig: he builds a chooser by dropping whole Drum Racks
// into one Rack's chain list, and it works in Live — muting all chains but one
// leaves that kit playing across all its pads. The Arranger could not use it,
// because `rackDescriptor` matched `InstrumentGroupDevice` alone while
// `variationRack` had accepted both classes since K2. That asymmetry was a
// class name, not a capability: a Drum Rack's chains carry `Chain.mute` like
// any other. The read-only probe that day confirmed the before-picture —
// G-Modern Drums on ARR-S2-MIDI read back as DrumGroupDevice with `rack` null.
// 2026-09-25: its pads receive All Notes, which is what makes it a chooser
// (G-Modern Drums saves every branch with ReceivingNote 0). What in_note Live
// reports for All Notes is not proved; the bridge takes anything outside
// 0..127, and -1 stands in for it here.
const ALL_NOTES = -1;
const KIT_RACK = {
  name: 'G-Modern Drums', className: 'DrumGroupDevice',
  chains: ['808 Boom Kit', 'Watcher Kit', 'Sun Wash Kit'].map((name) => ({ name, inNote: ALL_NOTES })),
  selector: { value: 0, min: 0, max: 127 },
};
const KIT_TRACKS = [
  { name: 'Drums', devices: [{ name: 'Drum Buss', className: 'DrumBuss' }] },
  { name: 'ARR-S2-MIDI', type: 'midi', devices: [KIT_RACK] },
  // One Rack per Source track is the rule; this pins which device wins when
  // the rule is broken, so the two lookups cannot disagree in silence.
  { name: 'ARR-S3-MIDI', type: 'midi', devices: [KIT_RACK, RACK] },
];

test('rackChains enumerates a Drum Rack of kits, as variationRack already did', async () => {
  const bridge = await probed({ tracks: KIT_TRACKS });
  const kit = await bridge.command('rackChains', ['ARR-S2-MIDI']);
  assert.equal(kit.ok, true, JSON.stringify(kit));
  assert.deepEqual(kit.result, {
    track: 'ARR-S2-MIDI',
    device: { index: 0, name: 'G-Modern Drums', className: 'DrumGroupDevice' },
    chains: ['808 Boom Kit', 'Watcher Kit', 'Sun Wash Kit'],
    chainStates: [
      { name: '808 Boom Kit', muted: false },
      { name: 'Watcher Kit', muted: false },
      { name: 'Sun Wash Kit', muted: false },
    ],
    selector: { value: 0, min: 0, max: 127 },
    kit: false,
  });
});

// 2026-09-25: a playable kit — every pad on its own note — is not a chooser.
// Two of the maintainer's 92-pad kits on MIDI Sources pushed the Source scan's
// inspectTracks past the bridge ceiling (adapter.response_too_large), because
// every pad's sample name went out twice. A kit now reads as `kit: true` with
// no chains, so there is nothing to choose and nothing to send.
const padNames = Array.from({ length: 92 }, (_, index) => `US_100_basslick_C#F#G# long sample name ${index + 1}`);
const BIG_KIT = { name: 'Bass Kit Trip-Hop', className: 'DrumGroupDevice', chains: padNames };
const SELECTOR_KIT = {
  name: 'Drum Machine Selector Kit', className: 'DrumGroupDevice',
  chains: ['Kick', 'Rim', 'Snare', 'Clap'],
};
const KITS = [
  { name: 'ARR-S1-MIDI', type: 'midi', devices: [BIG_KIT] },
  { name: 'ARR-S2-MIDI', type: 'midi', devices: [BIG_KIT] },
  { name: 'ARR-S3-MIDI', type: 'midi', devices: [BIG_KIT] },
  { name: 'ARR-S4-MIDI', type: 'midi', devices: [SELECTOR_KIT] },
  // One pad on All Notes makes a chooser, and every chain is listed: the
  // mute sweep addresses chains by their index in this list.
  {
    name: 'ARR-S5-MIDI', type: 'midi', devices: [{
      name: 'Mixed', className: 'DrumGroupDevice',
      chains: ['Kick', { name: 'Whole Kit', inNote: 128 }],
    }],
  },
];

test('a Drum Rack whose pads each receive their own note is a kit: no chains to choose', async () => {
  const bridge = await probed({ tracks: KITS });
  const kit = await bridge.command('rackChains', ['ARR-S4-MIDI']);
  assert.equal(kit.ok, true, JSON.stringify(kit));
  assert.deepEqual(kit.result, {
    track: 'ARR-S4-MIDI',
    device: { index: 0, name: 'Drum Machine Selector Kit', className: 'DrumGroupDevice' },
    chains: [],
    chainStates: [],
    selector: { value: 0, min: 0, max: 127 },
    kit: true,
  });
  const pad = await bridge.command('setRackChain', ['ARR-S4-MIDI', 'Kick']);
  assert.equal(pad.ok, false);
  assert.equal(pad.error.code, 'rack.chain_missing');
  assert.deepEqual(bridge.records[3].devices[0].chains.map(({ mute }) => mute), [0, 0, 0, 0], 'nothing muted');
});

test('one pad on All Notes makes a chooser, and every chain is listed', async () => {
  const bridge = await probed({ tracks: KITS });
  const mixed = await bridge.command('rackChains', ['ARR-S5-MIDI']);
  assert.deepEqual([mixed.result.kit, mixed.result.chains], [false, ['Kick', 'Whole Kit']]);
});

test('the Source scan over three 92-pad kits fits under the bridge ceiling', async () => {
  const bridge = await probed({ tracks: KITS });
  const names = KITS.map(({ name }) => name);
  const scan = await bridge.command('inspectTracks', [names, { routings: true, rack: true, variations: true }]);
  assert.equal(scan.ok, true, JSON.stringify(scan.error));
  assert.deepEqual(scan.result.map(({ rack }) => rack.kit), [true, true, true, true, false]);
});

test('setRackChain selects one kit of a Drum Rack, muting the rest with read-back', async () => {
  const bridge = await probed({ tracks: KIT_TRACKS });
  const chosen = await bridge.command('setRackChain', ['ARR-S2-MIDI', 'Watcher Kit']);
  assert.equal(chosen.ok, true, JSON.stringify(chosen));
  assert.equal(chosen.result.chain, 'Watcher Kit');
  assert.deepEqual(chosen.result.muted, [true, false, true]);
  assert.equal(chosen.result.selector, 0);
  // The read-back sees the same shape the mute sweep left behind.
  const after = await bridge.command('rackChains', ['ARR-S2-MIDI']);
  assert.deepEqual(after.result.chainStates, [
    { name: '808 Boom Kit', muted: true },
    { name: 'Watcher Kit', muted: false },
    { name: 'Sun Wash Kit', muted: true },
  ]);
  // `null` puts the kit rack back the way it was found.
  const cleared = await bridge.command('setRackChain', ['ARR-S2-MIDI', null]);
  assert.deepEqual(cleared.result.muted, [false, false, false]);
  const kitMissing = await bridge.command('setRackChain', ['ARR-S2-MIDI', 'Tokyo Glitch Kit']);
  assert.equal(kitMissing.ok, false);
  assert.equal(kitMissing.error.code, 'rack.chain_missing');
});

test('both Rack lookups take the same first device, so they cannot disagree', async () => {
  const bridge = await probed({ tracks: KIT_TRACKS });
  // ARR-S3-MIDI holds a Drum Rack then an Instrument Rack. Before the
  // widening, chains came from the Instrument Rack at index 1 while
  // variations came from the Drum Rack at index 0 — one editor row driving
  // two devices, with nothing to say so.
  const chains = await bridge.command('rackChains', ['ARR-S3-MIDI']);
  const variations = await bridge.command('rackVariations', ['ARR-S3-MIDI']);
  assert.equal(chains.result.device.index, 0);
  assert.equal(variations.result.device.index, 0);
  assert.equal(chains.result.device.className, 'DrumGroupDevice');
  assert.equal(variations.result.device.className, 'DrumGroupDevice');
});

test('a track with neither Rack class still refuses, naming both', async () => {
  const bridge = await probed({ tracks: KIT_TRACKS });
  const none = await bridge.command('rackChains', ['Drums']);
  assert.equal(none.ok, false);
  assert.equal(none.error.code, 'rack.missing');
  assert.match(none.error.message, /Instrument or Drum Rack/u);
});
