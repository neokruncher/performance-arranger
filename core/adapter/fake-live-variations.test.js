import assert from 'node:assert/strict';
import test from 'node:test';
import { FakeLive } from './fake-live.js';

// K2 (2026-09-15): the Fake holds a Rack's variations as macro vectors and
// recalls only mapped macros, as Live did for the bridge probe — so an
// offline suite that assumes every macro moves can be wrong the way Live is.
async function kitFake({ mappedMacros = [0, 1, 2, 3] } = {}) {
  const fake = new FakeLive({ tempo: 120 });
  await fake.createMidiTrack('ARR-Kit');
  fake.defineDrumRack('ARR-Kit', {
    macros: ['Kick', 'Rim', 'Snare', 'Clap'],
    variations: [[0, 0, 0, 0], [17, 20, 22, 25], [127, 127, 0, 127]],
    mappedMacros,
  });
  return fake;
}

test('rackVariations reads a Drum Rack: class, count, selection, mappings and macros', async () => {
  const fake = await kitFake();
  assert.deepEqual(await fake.rackVariations('ARR-Kit'), {
    track: 'ARR-Kit',
    device: { index: 0, name: 'Drum Rack', className: 'DrumGroupDevice' },
    variationCount: 3,
    selectedVariationIndex: -1,
    hasMacroMappings: true,
    macros: [
      { index: 0, name: 'Kick', value: 0 },
      { index: 1, name: 'Rim', value: 0 },
      { index: 2, name: 'Snare', value: 0 },
      { index: 3, name: 'Clap', value: 0 },
    ],
  });
});

test('recallRackVariation selects, recalls mapped macros only, and reads back', async () => {
  const fake = await kitFake({ mappedMacros: [0, 2] });
  const recalled = await fake.recallRackVariation('ARR-Kit', 1);
  assert.equal(recalled.index, 1);
  assert.equal(recalled.selectedVariationIndex, 1);
  assert.deepEqual(recalled.macros.map(({ value }) => value), [17, 0, 22, 0]);
  assert.deepEqual(fake.timeline.at(-1), { beat: 0, kind: 'rackVariation', track: 'ARR-Kit', index: 1 });
});

test('recallRackVariation refuses a missing index, a non-ARR track, and a track with no Rack', async () => {
  const fake = await kitFake();
  for (const index of [3, -1, 0.5, '1']) {
    await assert.rejects(fake.recallRackVariation('ARR-Kit', index), (error) => error.code === 'rack.variation_missing');
  }
  await fake.createMidiTrack('Somebody Else');
  fake.defineDrumRack('Somebody Else', { variations: [[1]] , mappedMacros: [0] });
  await assert.rejects(fake.recallRackVariation('Somebody Else', 0), (error) => error.code === 'track.name');
  await fake.createMidiTrack('ARR-Empty');
  await assert.rejects(fake.rackVariations('ARR-Empty'), (error) => error.code === 'rack.missing');
});

test('an Instrument Rack carries variations too, and none by default', async () => {
  const fake = new FakeLive({ tempo: 120 });
  await fake.createMidiTrack('ARR-Keys');
  fake.defineInstrumentRack('ARR-Keys', { chains: ['Keys'] });
  const plain = await fake.rackVariations('ARR-Keys');
  assert.deepEqual([plain.device.className, plain.variationCount, plain.hasMacroMappings], ['InstrumentGroupDevice', 0, false]);
});
