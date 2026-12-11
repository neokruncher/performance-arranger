import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { gunzipSync } from 'node:zlib';
import { KIT_HOST_VARIATIONS } from '../adapter/kit-host-variations.js';
import { labelVariations, savedRackVariations, variationReading } from './saved-variations.js';

const CANONICAL_SET = new URL('../../harness/test-show/test-show.als', import.meta.url);

const keyMidi = (controller, channel = 16) => (
  `<KeyMidi><PersistentKeyString Value="" /><IsNote Value="false" /><Channel Value="${channel}" /><NoteOrController Value="${controller}" /></KeyMidi>`
);
const snapshots = (entries) => `<MacroVariations><MacroSnapshots>${entries.map(([name, values], index) => (
  `<MacroSnapshot Id="${index}"><SnapshotName Value="${name}" />${values.map((value, macro) => `<MacroValues.${macro} Value="${value}" />`).join('')}</MacroSnapshot>`
)).join('')}</MacroSnapshots></MacroVariations>`;
const track = (name, devices, tag = 'MidiTrack') => (
  `<${tag} Id="1"><Name><EffectiveName Value="${name}" /><UserName Value="" /></Name><DeviceChain><DeviceChain><Devices>${devices}</Devices></DeviceChain></DeviceChain></${tag}>`
);
// An Instrument Rack whose macro 0 reaches a Simpler's Volume, macro 1 is
// unmapped, whose Chain Selector is its own macro 2, and whose chain holds a
// nested Rack: the nested Rack's MacroControls.3 are the TOP Rack's macro 3,
// and its Simpler's Sample Selector is the NESTED Rack's macro 5.
const SYNTHETIC = `<?xml version="1.0"?><Ableton><LiveSet><Tracks>${
  track('Plain', '<Operator Id="0"><Volume>' + keyMidi(0) + '</Volume></Operator>')
}${track('Keys &amp; Pads', `<Eq8 Id="0" /><InstrumentGroupDevice Id="1">
  <MacroControls.0><Manual Value="0" /></MacroControls.0>
  ${snapshots([['Soft', [10, 20, 30, 40]], ['Hard', [90, 80, 70, 60]]])}
  <ChainSelector>${keyMidi(2)}</ChainSelector>
  <Branches><InstrumentBranch Id="0"><DeviceChain><MidiToAudioDeviceChain><Devices>
    <OriginalSimpler Id="0"><Volume>${keyMidi(0)}</Volume><Pan>${keyMidi(1, 3)}</Pan></OriginalSimpler>
    <InstrumentGroupDevice Id="1">
      <MacroControls.3>${keyMidi(3)}</MacroControls.3>
      ${snapshots([['Nested', [1, 1, 1, 1]]])}
      <Branches><InstrumentBranch Id="0"><DeviceChain><MidiToAudioDeviceChain><Devices>
        <OriginalSimpler Id="0"><SampleSelector>${keyMidi(5)}</SampleSelector></OriginalSimpler>
      </Devices></MidiToAudioDeviceChain></DeviceChain></InstrumentBranch></Branches>
    </InstrumentGroupDevice>
  </Devices></MidiToAudioDeviceChain></DeviceChain></InstrumentBranch></Branches>
</InstrumentGroupDevice>`)}${track('Nested Only', `<Operator Id="0"><Branches><Devices><InstrumentGroupDevice Id="0">${snapshots([['X', [1]]])}</InstrumentGroupDevice></Devices></Branches></Operator>`)
}${track('Audio Rack', `<InstrumentGroupDevice Id="0">${snapshots([['A', [5]]])}</InstrumentGroupDevice>`, 'AudioTrack')}</Tracks></LiveSet></Ableton>`;

test('the canonical Set\'s Kit Host yields the Selector Kit\'s nine names, saved values and sixteen mapped macros', async () => {
  const xml = gunzipSync(await readFile(CANONICAL_SET)).toString('utf8');
  const kit = savedRackVariations(xml, 'Kit Host');
  assert.equal(kit.className, 'DrumGroupDevice');
  assert.deepEqual(kit.variations.map(({ name }) => name), ['909', '808', '707', '606', '505', 'C78', 'DMX', 'LD', 'ER']);
  assert.deepEqual(kit.variations[1].macroValues.slice(0, 4), [17, 20, 22, 25]);
  assert.deepEqual(kit.variations, KIT_HOST_VARIATIONS);
  assert.deepEqual(kit.mappedMacros, Array.from({ length: 16 }, (_, index) => index));
  // Rack Host's Rack has no variations and no mappings.
  assert.deepEqual(savedRackVariations(xml, 'Rack Host'), { className: 'InstrumentGroupDevice', variations: [], mappedMacros: [] });
});

test('a mapping counts only for the Rack whose macro it names, not a nested Rack\'s', () => {
  assert.deepEqual(savedRackVariations(SYNTHETIC, 'Keys & Pads'), {
    className: 'InstrumentGroupDevice',
    variations: [{ name: 'Soft', macroValues: [10, 20, 30, 40] }, { name: 'Hard', macroValues: [90, 80, 70, 60] }],
    // 0: the Simpler's Volume; 2: its own Chain Selector; 3: the nested Rack's
    // MacroControls.3. Not 1 (channel 3 is a MIDI mapping), not 5 (the nested
    // Rack's own macro).
    mappedMacros: [0, 2, 3],
  });
  assert.deepEqual(savedRackVariations(SYNTHETIC, 'Audio Rack').variations, [{ name: 'A', macroValues: [5] }]);
});

test('a missing track, a track with no Rack, and a Rack nested below the top level are null', () => {
  assert.equal(savedRackVariations(SYNTHETIC, 'Nope'), null);
  assert.equal(savedRackVariations(SYNTHETIC, 'Plain'), null);
  assert.equal(savedRackVariations(SYNTHETIC, 'Nested Only'), null);
});

test('labels are the saved names only when the saved count matches Live\'s', () => {
  const saved = { variations: [{ name: '909' }, { name: '808' }] };
  assert.deepEqual(labelVariations(saved, 2), ['909', '808']);
  assert.deepEqual(labelVariations(saved, 3), ['Variation 1', 'Variation 2', 'Variation 3']);
  assert.deepEqual(labelVariations(null, 2), ['Variation 1', 'Variation 2']);
  assert.deepEqual(labelVariations(saved, 0), []);
});

// K5: what the editor shows for a Source's Rack — the live count and mapping
// with the saved names (or `Variation N`), null for a track with no Rack.
test('variationReading joins the live summary with the saved names', () => {
  const live = { variationCount: 2, hasMacroMappings: true, selectedVariationIndex: -1 };
  const saved = { variations: [{ name: '909' }, { name: '808' }], mappedMacros: [0] };
  assert.deepEqual(variationReading(live, saved), { count: 2, labels: ['909', '808'], hasMacroMappings: true, savedNames: true });
  assert.deepEqual(variationReading(live, null), {
    count: 2, labels: ['Variation 1', 'Variation 2'], hasMacroMappings: true, savedNames: false,
  });
  assert.deepEqual(variationReading({ ...live, variationCount: 3 }, saved).savedNames, false);
  assert.equal(variationReading(null, saved), null);
  assert.equal(variationReading({ echoed: {} }, saved), null, 'a reply that is not a summary reads as no Rack');
});
