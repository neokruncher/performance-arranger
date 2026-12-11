// K2 (2026-09-15): a Rack's macro variations through the real bridge file with
// a LiveAPI stub. The first Instrument or Drum Rack on a track is read on any
// track; a recall writes the index, reads it back, recalls, and reads the
// macros; it lands only on an ARR- track or the fixture host `Kit Host`. The
// stub recalls only mapped macros, as Live did for the bridge probe (an
// unmapped stock Drum Rack stored and indexed variations but moved no macro).
import assert from 'node:assert/strict';
import test from 'node:test';
import { flush, loadBridge } from './bridge-vm.mjs';

const macros = (values) => values.map((value, index) => ({
  name: `Pad ${index + 1}`, originalName: `Macro ${index + 1}`, value,
}));
const KIT = {
  name: 'Drum Machine Selector Kit',
  className: 'DrumGroupDevice',
  visibleMacroCount: 4,
  parameters: [{ name: 'Device On', originalName: 'Device On', value: 1 }, ...macros([0, 0, 0, 0, 7])],
  variations: [[0, 0, 0, 0, 0], [17, 20, 22, 25, 30], [127, 127, 0, 127, 90]],
  mappedMacros: [0, 1, 2, 3],
};
const TRACKS = [
  { name: 'Drums', devices: [{ name: 'Drum Buss', className: 'DrumBuss' }] },
  { name: 'Kit Host', type: 'midi', devices: [KIT] },
  { name: 'Other Kit', type: 'midi', devices: [KIT] },
  { name: 'ARR-S1-MIDI', type: 'midi', devices: [{ name: 'Operator', className: 'Operator' }, KIT] },
];

async function probed(options) {
  const bridge = await loadBridge(options);
  bridge.host.probe();
  await flush();
  return bridge;
}

test('rackVariations reads the first Rack on any track: class, count, selection, mappings and visible macros', async () => {
  const bridge = await probed({ tracks: structuredClone(TRACKS) });
  const host = await bridge.command('rackVariations', ['Kit Host']);
  assert.equal(host.ok, true, JSON.stringify(host));
  assert.deepEqual(host.result, {
    track: 'Kit Host',
    device: { index: 0, name: 'Drum Machine Selector Kit', className: 'DrumGroupDevice' },
    variationCount: 3,
    selectedVariationIndex: -1,
    hasMacroMappings: true,
    macros: [
      { index: 0, name: 'Pad 1', value: 0 },
      { index: 1, name: 'Pad 2', value: 0 },
      { index: 2, name: 'Pad 3', value: 0 },
      { index: 3, name: 'Pad 4', value: 0 },
    ],
  });
  const source = await bridge.command('rackVariations', ['ARR-S1-MIDI']);
  assert.equal(source.result.device.index, 1);
  const none = await bridge.command('rackVariations', ['Drums']);
  assert.equal(none.error.code, 'rack.missing');
  assert.deepEqual(none.error.details.devices, [{ name: 'Drum Buss', className: 'DrumBuss' }]);
});

test('recallRackVariation writes and reads back the index, recalls, and returns the macros Live now holds', async () => {
  const bridge = await probed({ tracks: structuredClone(TRACKS) });
  const recalled = await bridge.command('recallRackVariation', ['Kit Host', 1]);
  assert.equal(recalled.ok, true, JSON.stringify(recalled));
  assert.equal(recalled.result.index, 1);
  assert.equal(recalled.result.selectedVariationIndex, 1);
  assert.deepEqual(recalled.result.macros.map(({ value }) => value), [17, 20, 22, 25]);
  // A mapped-macro recall only: the stub's fifth macro (invisible, unmapped) stays.
  assert.equal(bridge.records[1].devices[0].parameters[5].value, 7);
  assert.deepEqual(bridge.unmodeledCalls, []);
});

test('an unmapped macro keeps its value through a recall', async () => {
  const tracks = structuredClone(TRACKS);
  tracks[1].devices[0].mappedMacros = [0, 2];
  const bridge = await probed({ tracks });
  const recalled = await bridge.command('recallRackVariation', ['Kit Host', 2]);
  assert.deepEqual(recalled.result.macros.map(({ value }) => value), [127, 0, 0, 0]);
});

test('recallRackVariation refuses a missing index, a non-integer, a non-ARR track, and a silent index write', async () => {
  const bridge = await probed({ tracks: structuredClone(TRACKS) });
  for (const index of [3, -1, 1.5, '1', null]) {
    const refused = await bridge.command('recallRackVariation', ['Kit Host', index]);
    assert.equal(refused.error.code, 'rack.variation_missing', JSON.stringify({ index, refused }));
  }
  const foreign = await bridge.command('recallRackVariation', ['Other Kit', 1]);
  assert.equal(foreign.ok, false);
  assert.equal(bridge.records[2].devices[0].selectedVariationIndex, -1);

  const stuck = structuredClone(TRACKS);
  stuck[1].devices[0].selectedVariationWritable = false;
  const silent = await probed({ tracks: stuck });
  const failed = await silent.command('recallRackVariation', ['Kit Host', 2]);
  assert.equal(failed.error.code, 'rack.variation_readback');
  assert.deepEqual(failed.error.details, { track: 'Kit Host', expected: 2, actual: -1 });
  assert.deepEqual(silent.records[1].devices[0].parameters.slice(1, 5).map(({ value }) => value), [0, 0, 0, 0]);
});

// K5: the Source refresh reads every Source's variations in its one bulk
// inspectTracks, as it reads the Rack's chains, only when asked.
test('inspectTracks carries a variation summary only when asked, null for a track with no Rack', async () => {
  const bridge = await probed({ tracks: [...structuredClone(TRACKS), { name: 'ARR-S2-MIDI', type: 'midi' }] });
  const plain = await bridge.command('inspectTracks', [['ARR-S1-MIDI']]);
  assert.equal('variations' in plain.result[0], false);
  const asked = await bridge.command('inspectTracks', [['ARR-S1-MIDI', 'ARR-S2-MIDI'], { variations: true }]);
  assert.equal(asked.ok, true, JSON.stringify(asked));
  assert.deepEqual(asked.result[0].variations, {
    device: { index: 1, name: 'Drum Machine Selector Kit', className: 'DrumGroupDevice' },
    variationCount: 3,
    selectedVariationIndex: -1,
    hasMacroMappings: true,
  });
  assert.equal(asked.result[1].variations, null);
  // K7: the card is named by what is loaded — the track's first device.
  assert.deepEqual(asked.result[0].firstDevice, { name: 'Operator', className: 'Operator' });
  assert.equal(asked.result[1].firstDevice, null);
  assert.equal('firstDevice' in plain.result[0], false);
});
