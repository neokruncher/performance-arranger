import assert from 'node:assert/strict';
import { AdapterError, assertLiveAdapter } from './adapter.js';
import { KIT_HOST_TRACK, KIT_HOST_VARIATIONS } from './kit-host-variations.js';
import { MIDI_CAPTURE_CHANNELS, classifyCaptureInputRoute } from '../setup/source-routing.js';
import { transposeNotes } from '../model/transpose.js';

const SAFE_MIDI_CAPTURE_ROUTES = new Set(['All Ins', 'FromPush']);

// T2 (2026-09-10): a skip is not evidence. Two branches of this suite used to
// report success on real Live while asserting nothing — undo grouping
// ('unavailable': Live 12.4.5 has no undo-step method) and the folded-group
// member select ('skipped: no ARR- member to select') — and the harness pinned
// the skip strings as if they were results. An evidence value that begins
// `skipped` or equals `unavailable` now fails the suite unless this list
// names its key with a reason and an expiry date (YYYY-MM-DD). Empty on
// purpose: an entry is a debt with a due date, not a place to park a check.
export const CONFORMANCE_SKIP_ALLOWLIST = Object.freeze([]);

const EXPIRY_PATTERN = /^\d{4}-\d{2}-\d{2}$/u;

/** Refuse an allowlist entry that does not say what, why and until when. */
export function validateSkipAllowlist(allowlist) {
  for (const entry of allowlist) {
    if (typeof entry?.key !== 'string' || !entry.key) {
      throw new Error(`conformance skip allowlist entry has no key: ${JSON.stringify(entry)}`);
    }
    if (typeof entry.reason !== 'string' || !entry.reason.trim()) {
      throw new Error(`conformance skip allowlist entry ${entry.key} has no reason`);
    }
    if (!EXPIRY_PATTERN.test(entry.expires ?? '') || Number.isNaN(Date.parse(entry.expires))) {
      throw new Error(`conformance skip allowlist entry ${entry.key} has no expiry date (YYYY-MM-DD)`);
    }
  }
  return allowlist;
}

const isSkip = (value) => typeof value === 'string' && (value.startsWith('skipped') || value === 'unavailable');

/** Every skip-shaped value in `evidence` that no unexpired allowlist entry names. */
export function unlistedSkips(evidence, {
  allowlist = CONFORMANCE_SKIP_ALLOWLIST,
  today = new Date(),
} = {}) {
  validateSkipAllowlist(allowlist);
  const day = today.toISOString().slice(0, 10);
  const allowed = new Set(allowlist.filter(({ expires }) => expires >= day).map(({ key }) => key));
  const found = [];
  const walk = (value, key) => {
    if (isSkip(value)) {
      if (!allowed.has(key)) found.push({ key, value });
      return;
    }
    if (Array.isArray(value)) value.forEach((item, index) => walk(item, `${key}[${index}]`));
    else if (value && typeof value === 'object') {
      for (const [child, nested] of Object.entries(value)) walk(nested, key ? `${key}.${child}` : child);
    }
  };
  walk(evidence, '');
  return found;
}

/**
 * Reusable adapter conformance. A real-Live harness may supply an advanceBeats
 * driver; the Fake exposes its deterministic clock directly.
 */
export async function runConformance(adapter, {
  advanceBeats = (beats) => adapter.advanceBeats(beats),
  audioTrack = 'ARR-CONFORMANCE-AUDIO',
  midiTrack = 'ARR-CONFORMANCE-MIDI',
  parameterTarget = 'Filter Macro',
  deviceTarget = 'Delay',
  expectedRemainingTracks = [],
  monitorState = 'in',
  // S2b: the non-ARR track in the canonical Set that carries an Instrument
  // Rack with chains `Keys` and `Pad`. S2R walk fix: the one non-ARR track a
  // Rack write may land on, because a sound needs chains to select between
  // and the LOM cannot create chains. Restored to every-chain-unmuted after.
  rackHostTrack = 'Rack Host',
  // K1/K2: the non-ARR copy of the Drum Machine Selector Kit whose saved
  // variations the suite recalls and compares, then restores to the first.
  kitHostTrack = KIT_HOST_TRACK,
  kitHostVariations = KIT_HOST_VARIATIONS,
  // K3: the path the adapter must report for the open Set (the canonical
  // Set's path on Live; whatever the Fake was given).
  expectedSetFilePath = '',
  // The Fake's clock is exact; a real-Live harness widens this to its measured
  // observer budget.
  stopWitnessToleranceBeats = 1e-6,
  // T2: the disposable ARR- track the suite puts inside a folded group.
  foldedMemberTrack = 'ARR-Folded-Probe',
  // S3c: the return track the suite makes to test a send, and deletes by name.
  returnProbeTrack = 'ARR-Return-Probe',
  skipAllowlist = CONFORMANCE_SKIP_ALLOWLIST,
} = {}) {
  assertLiveAdapter(adapter);
  const initial = await adapter.getTransport();
  assert.equal(initial.tempo, 118);
  assert.ok(initial.sigNum > 0);
  assert.ok(initial.sigDen > 0);
  const barBeats = initial.sigNum * 4 / initial.sigDen;
  assert.equal(await adapter.setMetronome(true), true);
  assert.equal(await adapter.getMetronome(), true);
  assert.equal(await adapter.setMetronome(false), false);

  const audio = await adapter.createAudioTrack(audioTrack);
  const midi = await adapter.createMidiTrack(midiTrack);
  assert.deepEqual([audio.type, midi.type], ['audio', 'midi']);
  // T2 (semantics gate, 2026-09-10): the bridge's inspectTrack carries no
  // routing lists — they are opt-in on the bulk read the Source refresh uses —
  // so on real Live this loop had nothing to exercise on every run until the
  // at-least-once assertion below said so. Read them the production way.
  const [midiDescriptor] = await adapter.inspectTracks([midi.name], { routings: true });
  const availableInputRoutings = midiDescriptor.availableInputRoutings ?? [];
  const captureRouteEvidence = [];
  // S5H live evidence (2026-09-03): Live 12.4.5 reports the raw control-port
  // route as `Push2 Input (Ableton Push 2 (User Port))`, not the short label
  // used by the Fake. Exercise whichever spelling Live actually enumerates.
  const conformanceCaptureRoutes = availableInputRoutings.filter((inputRouting) => (
    SAFE_MIDI_CAPTURE_ROUTES.has(inputRouting)
    || classifyCaptureInputRoute(inputRouting, { availableInputRoutings }).knownIncompatible
  ));
  // T2: an empty loop asserts nothing. Every Live MIDI track lists All Ins.
  assert.ok(
    conformanceCaptureRoutes.length > 0,
    `the capture-route loop found no route to exercise in ${JSON.stringify(availableInputRoutings)}`,
  );
  for (const inputRouting of conformanceCaptureRoutes) {
    const configured = await adapter.configureTrack(midi.name, { inputRouting });
    assert.equal(configured.inputRouting, inputRouting);
    const readback = await adapter.inspectTrack(midi.name);
    assert.equal(readback.inputRouting, inputRouting);
    const classification = classifyCaptureInputRoute(inputRouting, { availableInputRoutings });
    if (classification.knownIncompatible) {
      assert.equal(classification.selectable, false);
    }
    captureRouteEvidence.push({
      inputRouting,
      readback: readback.inputRouting,
      selectable: classification.selectable,
      knownIncompatible: classification.knownIncompatible,
    });
  }
  // T6: the MIDI channel vocabulary the editor offers without asking Live is
  // what Live lists for a MIDI track on All Ins.
  await adapter.configureTrack(midi.name, { inputRouting: 'All Ins' });
  const [midiOnAllIns] = await adapter.inspectTracks([midi.name], { routings: true });
  assert.deepEqual(
    midiOnAllIns.availableInputSubRoutings,
    [...MIDI_CAPTURE_CHANNELS],
    'Live\'s MIDI channel names are not the fixed vocabulary (core/setup/source-routing.js)',
  );
  assert.equal(await adapter.arm(audio.name, true), true);
  assert.equal(await adapter.setThru(audio.name, true), true);
  if (typeof adapter.setMonitor === 'function') {
    assert.equal(await adapter.setMonitor(audio.name, monitorState), monitorState);
  }
  let preparedInput = await adapter.inspectTrack(audio.name);
  if (!preparedInput.inputRouting) {
    preparedInput = await adapter.configureTrack(audio.name, { inputRouting: 'Ext. In' });
  }
  assert.ok(preparedInput.inputRouting);
  const gateOff = await adapter.setInputGate(audio.name, {
    enabled: false,
    captureInputRouting: preparedInput.inputRouting,
    ...(preparedInput.inputSubRouting
      ? { captureInputSubRouting: preparedInput.inputSubRouting }
      : {}),
  });
  assert.equal(gateOff.inputRouting, 'No Input');
  assert.equal(gateOff.monitoringState, 'in');
  const gateOn = await adapter.setInputGate(audio.name, {
    enabled: true,
    captureInputRouting: preparedInput.inputRouting,
    ...(preparedInput.inputSubRouting
      ? { captureInputSubRouting: preparedInput.inputSubRouting }
      : {}),
  });
  assert.equal(gateOn.inputRouting, preparedInput.inputRouting);
  assert.equal(gateOn.monitoringState, 'in');
  // F9b: ARR-Print must be provably silenceable — show start configures the
  // print track muted and asserts the read-back, so every adapter has to
  // honour a mute write and report it back.
  assert.equal((await adapter.configureTrack(audio.name, { muted: true })).muted, true);
  assert.equal((await adapter.inspectTrack(audio.name)).muted, true);
  assert.equal((await adapter.configureTrack(audio.name, { muted: false })).muted, false);

  // S2b / S2R walk fix (2026-09-09): a sound is the one chain left unmuted,
  // every other chain muted with read-back, the selector parked at 0. The
  // S2b selector write passed this suite on an empty Rack and reached every
  // chain at index 0 and no chain at any other index on the maintainer's Racks: Live's
  // default Chain Select zones sit at 0, and the LOM cannot read a zone. So
  // the proof is on the Set's `Rack Host` (chains `Keys`, `Pad`): select
  // each, read the mutes back, then restore every chain unmuted. A name the
  // Rack does not hold is refused as rack.chain_missing; an empty inserted
  // Rack has nothing to select.
  const hostRack = await adapter.rackChains(rackHostTrack);
  assert.deepEqual(
    hostRack.chains,
    ['Keys', 'Pad'],
    `${rackHostTrack} rack read-back: ${JSON.stringify(hostRack)}`,
  );
  assert.equal(hostRack.device?.className, 'InstrumentGroupDevice', JSON.stringify(hostRack));
  assert.equal(Number.isFinite(hostRack.selector?.value), true, JSON.stringify(hostRack));
  assert.deepEqual(
    hostRack.chainStates?.map(({ name }) => name),
    ['Keys', 'Pad'],
    `chain states: ${JSON.stringify(hostRack.chainStates)}`,
  );
  const padSound = await adapter.setRackChain(rackHostTrack, 'Pad');
  assert.deepEqual(
    [padSound.chain, padSound.muted, padSound.selector],
    ['Pad', [true, false], 0],
    `Pad selection: ${JSON.stringify(padSound)}`,
  );
  const padStates = (await adapter.rackChains(rackHostTrack)).chainStates.map(({ muted }) => muted);
  assert.deepEqual(padStates, [true, false], 'Pad selected: Keys muted, Pad unmuted, read back');
  const keysSound = await adapter.setRackChain(rackHostTrack, 'Keys');
  assert.deepEqual([keysSound.muted, keysSound.selector], [[false, true], 0], JSON.stringify(keysSound));
  const restored = await adapter.setRackChain(rackHostTrack, null);
  assert.deepEqual(restored.muted, [false, false], `restore: ${JSON.stringify(restored)}`);
  assert.deepEqual(
    (await adapter.rackChains(rackHostTrack)).chainStates.map(({ muted }) => muted),
    [false, false],
    'every chain unmuted again after the suite',
  );
  const insertedRack = await adapter.ensureStockDevice(midi.name, 'Instrument Rack');
  assert.equal(insertedRack.className, 'InstrumentGroupDevice', JSON.stringify(insertedRack));
  // K5: the Source refresh reads a Rack's variation summary in its bulk read;
  // a stock Rack inserted empty holds none and maps nothing.
  const [summaryRead] = await adapter.inspectTracks([midi.name], { variations: true });
  assert.deepEqual(
    [summaryRead.variations?.device?.className, summaryRead.variations?.variationCount, summaryRead.variations?.hasMacroMappings],
    ['InstrumentGroupDevice', 0, false],
    `variation summary: ${JSON.stringify(summaryRead.variations)}`,
  );
  // K7: the card is named by the first device on the track.
  assert.equal(summaryRead.firstDevice?.className, 'InstrumentGroupDevice', `first device: ${JSON.stringify(summaryRead.firstDevice)}`);
  await assert.rejects(
    adapter.setRackChain(midi.name, 'Keys'),
    (error) => error?.code === 'rack.chain_missing',
    'a chain name the Rack does not hold must be refused as rack.chain_missing',
  );
  // T3 (harness/live/rack-chain-probe.mjs, 2026-09-10): Live 12.4.5 can grow a
  // Rack's chains — RackDevice.insert_chain, then Chain.insert_device — which
  // is how the acceptance gate builds a Rack whose chains sound. Named, read
  // back, holding the device, and choosable by mute.
  const grown = await adapter.insertRackChain(midi.name, 'Grown', 'Operator');
  assert.deepEqual(grown.chains, ['Grown'], JSON.stringify(grown));
  assert.ok(grown.devices.includes('Operator'), JSON.stringify(grown));
  assert.deepEqual((await adapter.setRackChain(midi.name, 'Grown')).muted, [false]);
  // 2026-09-20: the chain walk takes a Drum Rack too. The maintainer builds a chooser by
  // dropping whole Drum Racks into one Rack's chain list, and it selects in
  // Live by mute. 2026-09-25: but only a Drum Rack with a pad on All Notes is a
  // chooser; a kit's pads each receive their own note and are not sounds to
  // choose (two 92-pad kits pushed the Source scan past the bridge ceiling).
  // What the Fake cannot answer is whether Live exposes DrumChain.in_note as a
  // note number on a kit; this is that read, on the Set's own `Kit Host`, a
  // real Selector Kit whose sixteen pads each hold a wrapper Instrument Rack
  // on its own note. Read-only. What in_note reads for All Notes stays
  // unproved here: the Set holds no chooser.
  const kitChains = await adapter.rackChains(kitHostTrack);
  assert.equal(kitChains.device?.className, 'DrumGroupDevice', JSON.stringify(kitChains.device));
  assert.equal(kitChains.kit, true, `${kitHostTrack} must read as a kit: ${JSON.stringify(kitChains)}`);
  assert.deepEqual(
    [kitChains.chains, kitChains.chainStates],
    [[], []],
    `a kit lists no chains: ${JSON.stringify(kitChains)}`,
  );
  // K2 (2026-09-15): a Rack's macro variations, on the Set's copy of the
  // Drum Machine Selector Kit. Live exposes the count and a writable index but
  // no names and no snapshot values, and a recall moves only mapped macros
  // (bridge probe: an unmapped stock Drum Rack moved none) — so the proof is
  // the kit's saved values (K1 read them from this Set): after a recall of
  // `808` and of `ER` the index reads back and every visible macro equals the
  // saved value. The kit maps all sixteen, so an unmapped macro left alone is
  // NOT pinned here; FakeLive models it from the probe.
  const kit = await adapter.rackVariations(kitHostTrack);
  assert.equal(kit.device?.className, 'DrumGroupDevice', JSON.stringify(kit.device));
  assert.equal(kit.variationCount, kitHostVariations.length, JSON.stringify(kit));
  assert.equal(kit.hasMacroMappings, true, JSON.stringify(kit));
  assert.ok(kit.macros.length > 0, `${kitHostTrack} lists no macros: ${JSON.stringify(kit)}`);
  const recalledNames = ['808', 'ER'];
  for (const name of recalledNames) {
    const index = kitHostVariations.findIndex((variation) => variation.name === name);
    const recalled = await adapter.recallRackVariation(kitHostTrack, index);
    assert.deepEqual([recalled.index, recalled.selectedVariationIndex], [index, index], JSON.stringify(recalled));
    const wrong = recalled.macros.filter(({ index: macro, value }) => (
      Math.abs(value - kitHostVariations[index].macroValues[macro]) > 1e-3
    ));
    assert.deepEqual(wrong, [], `${name} recall left macros off their saved values: ${JSON.stringify(recalled.macros)}`);
  }
  await assert.rejects(
    adapter.recallRackVariation(kitHostTrack, kit.variationCount),
    (error) => error?.code === 'rack.variation_missing',
    'an index past the Rack\'s variations must be refused as rack.variation_missing',
  );
  const kitRestored = await adapter.recallRackVariation(kitHostTrack, 0);
  // K3: the saved Set's names and values are read from this path.
  const setFilePath = await adapter.getSetFilePath();
  assert.equal(setFilePath, expectedSetFilePath, `open Set path: ${JSON.stringify(setFilePath)}`);
  const variations = {
    setFilePath,
    className: kit.device.className,
    count: kit.variationCount,
    recalled: recalledNames,
    macrosMatchSaved: true,
    missingRefused: true,
    restored: kitHostVariations[kitRestored.index].name,
  };

  const rack = {
    hostChains: hostRack.chains,
    padMuted: padSound.muted,
    keysMuted: keysSound.muted,
    selector: keysSound.selector,
    chainMissing: true,
    chainInserted: { chains: grown.chains, devices: grown.devices },
    // 2026-09-20: the answer to "does Live enumerate a Drum Rack's chains at
    // all", which nothing offline could give. Printed, because a silent
    // assertion teaches a later reader nothing (K3's lesson).
    kitChains: {
      className: kitChains.device?.className,
      kit: kitChains.kit,
      count: kitChains.chains.length,
    },
  };

  // S3c: automation reaches Main, a track's sends and its Rack's macros
  // (spike-v8 resolveParameter / automationTargets). Hypothesis proved at the
  // S3c semantics boot: Live 12.4.5 exposes `master_track mixer_device
  // volume`, `return_tracks` names with `mixer_device sends N` in the same
  // order, and a Rack's macros as parameters whose original_name is `Macro N`;
  // create_return_track / delete_return_track work from a Max device. The
  // suite leaves Main's volume, the Rack Host macro and the Set's returns as
  // it found them. Values are exact in float32, so Live stores what is sent.
  const differentFrom = (value, choices) => choices.find((choice) => Math.abs(choice - value) > 1e-3);
  const mainBefore = await adapter.getParam('Main/volume');
  const mainWanted = differentFrom(mainBefore, [0.5, 0.75]);
  const mainReadback = await adapter.setParam('Main/volume', mainWanted);
  assert.ok(Math.abs(mainReadback - mainWanted) < 1e-6, `Main/volume read-back: ${mainReadback}`);
  const mainRestored = await adapter.setParam('Main/volume', mainBefore);
  assert.ok(Math.abs(mainRestored - mainBefore) < 1e-6, `Main/volume restore: ${mainRestored}`);

  const probeReturn = await adapter.createReturnTrack(returnProbeTrack);
  assert.equal(probeReturn.name, returnProbeTrack, JSON.stringify(probeReturn));
  const sends = (await adapter.automationTargets(audio.name)).sends ?? [];
  const probeSend = sends.find(({ name }) => name === returnProbeTrack);
  assert.ok(probeSend, `${audio.name} sends name no ${returnProbeTrack}: ${JSON.stringify(sends)}`);
  assert.equal(probeSend.target, `${audio.name}/send/${returnProbeTrack}`);
  const sendReadback = await adapter.setParam(probeSend.target, 0.5);
  assert.ok(Math.abs(sendReadback - 0.5) < 1e-6, `send read-back: ${sendReadback}`);
  await assert.rejects(
    adapter.getParam(`${audio.name}/send/ARR-No-Such-Return`),
    (error) => error?.code === 'param.missing',
    'a send to a return the Set does not have must be refused as param.missing',
  );
  assert.equal(await adapter.deleteReturnTrackByName(returnProbeTrack), true);
  const sendsAfter = ((await adapter.automationTargets(audio.name)).sends ?? []).map(({ name }) => name);
  assert.equal(sendsAfter.includes(returnProbeTrack), false, `sends after delete: ${JSON.stringify(sendsAfter)}`);

  const macros = (await adapter.automationTargets(rackHostTrack)).macros ?? [];
  // T2's rule: an empty list asserts nothing, so it fails.
  assert.ok(macros.length > 0, `${rackHostTrack} lists no macros: ${JSON.stringify(macros)}`);
  const [macro] = macros;
  assert.equal(macro.target, `${rackHostTrack}/macro/${macro.name}`);
  const macroWanted = differentFrom(macro.value, [64, 32]);
  const macroReadback = await adapter.setParam(macro.target, macroWanted);
  assert.ok(Math.abs(macroReadback - macroWanted) < 1e-6, `macro read-back: ${macroReadback}`);
  const macroRestored = await adapter.setParam(macro.target, macro.value);
  assert.ok(Math.abs(macroRestored - macro.value) < 1e-6, `macro restore: ${macroRestored}`);
  const automation = {
    mainVolume: { readback: mainWanted, restored: true },
    send: { returnName: returnProbeTrack, readback: 0.5, missingRefused: true, deleted: true },
    macro: { name: macro.name, count: macros.length, readback: macroWanted, restored: true },
  };

  // S2d: a key is `Root Scale` as Live's control bar shows it — the Set's
  // root_note (0–11, 0 = C) and scale_name, written together and read back.
  // Hypothesis proved by the S2d boot: Live 12.4.5 exposes both writable on
  // the Song with immediate read-back. An unknown scale name is refused as
  // scale.name_invalid before anything reaches Live; the Set is restored to
  // what it held, because a Song with no key leaves the Set's scale alone.
  const scaleBefore = await adapter.getSetScale();
  assert.equal(typeof scaleBefore.root, 'string', JSON.stringify(scaleBefore));
  assert.equal(typeof scaleBefore.scale, 'string', JSON.stringify(scaleBefore));
  const scaleWritten = await adapter.setSetScale({ root: 'A', scale: 'Minor Pentatonic' });
  // T7: Scale mode (the control-bar toggle Push's pad layout follows) is on
  // after a key write, read back — the machine half of G4's keyFollows.
  assert.deepEqual(
    { root: scaleWritten.root, rootNote: scaleWritten.rootNote, scale: scaleWritten.scale, scaleMode: scaleWritten.scaleMode },
    { root: 'A', rootNote: 9, scale: 'Minor Pentatonic', scaleMode: true },
    `scale read-back: ${JSON.stringify(scaleWritten)}`,
  );
  const scaleRead = await adapter.getSetScale();
  assert.deepEqual([scaleRead.root, scaleRead.scale, scaleRead.scaleMode], ['A', 'Minor Pentatonic', true], JSON.stringify(scaleRead));
  await assert.rejects(
    adapter.setSetScale({ root: 'A', scale: 'Not A Live Scale' }),
    (error) => error?.code === 'scale.name_invalid',
    'a scale name Live does not have must be refused as scale.name_invalid',
  );
  const scaleRestored = await adapter.setSetScale({
    root: scaleBefore.root, scale: scaleBefore.scale, scaleMode: scaleBefore.scaleMode,
  });
  const scale = {
    before: { root: scaleBefore.root, scale: scaleBefore.scale },
    readback: { root: scaleWritten.root, scale: scaleWritten.scale },
    scaleMode: scaleWritten.scaleMode,
    nameInvalid: true,
    restored: scaleRestored.root === scaleBefore.root && scaleRestored.scale === scaleBefore.scale
      && scaleRestored.scaleMode === scaleBefore.scaleMode,
  };
  assert.equal(scale.restored, true, `scale restore: ${JSON.stringify(scaleRestored)}`);

  assert.equal(await adapter.setParam(parameterTarget, 0.25), 0.25);
  assert.equal(await adapter.getParam(parameterTarget), 0.25);
  assert.equal(await adapter.setDeviceOn(deviceTarget, false), false);
  assert.equal(await adapter.setDeviceOn(deviceTarget, true), true);

  assert.equal(await adapter.play(), true);
  const queuedRecord = await adapter.fireSlot(audio.name, 0, {
    recordLengthBeats: barBeats,
    quantization: 'bar',
  });
  assert.equal(queuedRecord.isTriggered, true);
  // Series OD, ODR walk two (2026-10-01): `armedTracks` names an armed track
  // that is idle or queued, never one recording its own clip (the print).
  if (typeof adapter.armedTracks === 'function') {
    assert.ok((await adapter.armedTracks()).includes(audio.name), 'an armed, queued track is listed');
  }
  await advanceBeats(barBeats);
  assert.equal((await adapter.getSlot(audio.name, 0)).isRecording, true);
  if (typeof adapter.armedTracks === 'function') {
    assert.equal((await adapter.armedTracks()).includes(audio.name), false, 'a recording track is left out');
  }
  await advanceBeats(barBeats);
  const completed = await adapter.getSlot(audio.name, 0);
  assert.equal(completed.isRecording, false);
  assert.equal(completed.isPlaying, true);
  assert.equal(completed.lengthBeats, barBeats);

  const queuedStop = await adapter.queueStopTrack(audio.name, 1, { quantization: 'bar' });
  assert.equal(queuedStop.isTriggered, true);
  // The frozen bridge stamps every queued-stop read-back with the transport
  // beat it was requested at (spike-v8 queueStopTrack); assetStopQueued HUD
  // events take their beat stamp from it, so the fake must match.
  assert.equal(Number.isFinite(queuedStop.requestedAtBeat), true);
  // F10: the adapter witnesses the stop from inside Live's process and stamps
  // the beat it was performed at, so a boundary check no longer depends on
  // how promptly the caller's poll loop was scheduled (spike-v8
  // witnessSlotStop). The witness is armed before time advances and must
  // resolve on the bar line the queued stop was scheduled for.
  const stopWitness = adapter.witnessSlotStop(audio.name, 0);
  await advanceBeats(barBeats);
  assert.equal((await adapter.getSlot(audio.name, 0)).isPlaying, false);
  const witnessed = await stopWitness;
  const witnessDetail = `witness read-back: ${JSON.stringify(witnessed)}`;
  assert.equal(witnessed.alreadyStopped, false, `the stop witness was armed after the clip had stopped; ${witnessDetail}`);
  assert.equal(witnessed.isPlaying, false, `the stop witness resolved with the clip still playing; ${witnessDetail}`);
  assert.equal(Number.isFinite(witnessed.stoppedAtBeat), true, `the stop witness carries no beat stamp; ${witnessDetail}`);
  const requestedIntoBar = ((queuedStop.requestedAtBeat % barBeats) + barBeats) % barBeats;
  const stopBoundaryBeat = queuedStop.requestedAtBeat + (barBeats - requestedIntoBar);
  assert.ok(
    Math.abs(witnessed.stoppedAtBeat - stopBoundaryBeat) < stopWitnessToleranceBeats,
    `witnessed stop at beat ${witnessed.stoppedAtBeat} but the queued stop was scheduled for `
    + `${stopBoundaryBeat} (requested at ${queuedStop.requestedAtBeat}, tolerance ${stopWitnessToleranceBeats}); ${witnessDetail}`,
  );

  await adapter.fireSlot(audio.name, 0, { quantization: 'bar' });
  await advanceBeats(barBeats);
  assert.equal((await adapter.getSlot(audio.name, 0)).isPlaying, true);
  const stopped = await adapter.stopTrackNow(audio.name);
  assert.deepEqual(stopped.playingSlots, []);
  assert.equal(stopped.stopped, true);

  // T5 (2026-09-10): Panic's bulk stop — one round trip for every lane, the
  // same unquantized stop and read-back as stopTrackNow, inside a beat. On
  // 2026-09-09 the per-track Panic took five seconds under a stalled bridge.
  await adapter.fireSlot(audio.name, 0, { quantization: 'bar' });
  await advanceBeats(barBeats);
  assert.equal((await adapter.getSlot(audio.name, 0)).isPlaying, true);
  const bulkFrom = (await adapter.getTransport()).beats;
  const bulkStops = await adapter.stopTracksNow([audio.name, midi.name]);
  const bulkBeats = (await adapter.getTransport()).beats - bulkFrom;
  assert.deepEqual(
    bulkStops.map(({ track, stopped: done }) => [track, done]),
    [[audio.name, true], [midi.name, true]],
  );
  assert.equal((await adapter.getSlot(audio.name, 0)).isPlaying, false, 'the bulk stop left a lane playing');
  assert.ok(bulkBeats < 1, `the bulk stop took ${bulkBeats} beats`);

  // Series TV (2026-09-19): the one Live call the transpose design adds. A
  // take recorded into an empty MIDI slot, known notes inserted, one +7
  // variant built into the next slot by the composite call, read back —
  // count, every pitch shifted, the out-of-range note dropped — then
  // launched with the ordinary bar-quantized fire and read back playing.
  // Proved on the Fake here and on Live at the semantics gate (TV3).
  assert.equal(await adapter.arm(midi.name, true), true);
  const midiTake = await adapter.fireSlot(midi.name, 0, { recordLengthBeats: barBeats, quantization: 'bar' });
  assert.equal(midiTake.isTriggered, true);
  await advanceBeats(barBeats);
  assert.equal((await adapter.getSlot(midi.name, 0)).isRecording, true);
  await advanceBeats(barBeats);
  const midiBase = await adapter.getSlot(midi.name, 0);
  assert.equal(midiBase.hasClip, true, 'the MIDI take left a clip');
  assert.equal(midiBase.isRecording, false);
  await adapter.stopTrackNow(midi.name);
  assert.equal(await adapter.arm(midi.name, false), false);
  const knownNotes = [
    { pitch: 60, startTime: 0, duration: 1 },
    { pitch: 64, startTime: 1, duration: 1 },
    { pitch: 67, startTime: 2, duration: 1 },
    { pitch: 125, startTime: 3, duration: 0.5 },
  ];
  const inserted = await adapter.addMidiNotes(midi.name, 0, knownNotes);
  assert.equal(inserted.noteCount, knownNotes.length);
  const baseRead = await adapter.getClipNotesAll(midi.name, 0);
  assert.equal(baseRead.hasClip, true);
  assert.deepEqual(baseRead.notes.map(({ pitch }) => pitch), [60, 64, 67, 125], 'the base clip reads back every note');
  const shifted = transposeNotes(baseRead.notes, { unit: 'semitones', amount: 7 });
  assert.equal(shifted.dropped, 1, 'pitch 125 + 7 leaves the MIDI range');
  const variantSlot = 1;
  const built = await adapter.buildTransposedClips(midi.name, 0, [{
    slot: variantSlot, name: 'Conformance +7', notes: shifted.notes, dropped: shifted.dropped,
  }]);
  assert.deepEqual(
    built.map(({ slot, hasClip, name, noteCount, dropped }) => ({ slot, hasClip, name, noteCount, dropped })),
    [{ slot: variantSlot, hasClip: true, name: 'Conformance +7', noteCount: 3, dropped: 1 }],
  );
  assert.equal(built[0].lengthBeats, baseRead.lengthBeats, 'the variant is the base clip\'s length');
  const variantRead = await adapter.getClipNotesAll(midi.name, variantSlot);
  assert.deepEqual(variantRead.notes.map(({ pitch }) => pitch), [67, 71, 74], 'every pitch reads back a fifth up');
  await assert.rejects(
    adapter.buildTransposedClips(midi.name, 0, [{ slot: variantSlot, name: 'again', notes: shifted.notes }]),
    (error) => error?.code === 'clip.occupied',
    'an occupied variant slot is refused whole',
  );
  const variantLaunch = await adapter.fireSlot(midi.name, variantSlot, { quantization: 'bar' });
  assert.equal(variantLaunch.isTriggered, true);
  await advanceBeats(barBeats);
  const variantPlaying = await adapter.getSlot(midi.name, variantSlot);
  assert.equal(variantPlaying.isPlaying, true, 'the variant plays from the bar-quantized fire');
  assert.equal((await adapter.getSlot(midi.name, 0)).isPlaying, false, 'the take stopped when its variant launched');
  await adapter.stopTrackNow(midi.name);
  assert.equal((await adapter.deleteClip(midi.name, variantSlot)).hasClip, false);
  assert.equal((await adapter.deleteClip(midi.name, 0)).hasClip, false);
  const transposedVariant = {
    baseNotes: baseRead.count,
    variantNotes: variantRead.count,
    dropped: shifted.dropped,
    lengthBeats: built[0].lengthBeats,
    playing: variantPlaying.isPlaying,
    occupiedRefused: true,
  };

  // The thing the copy design leans on: a variant built while the transport
  // runs and another lane plays does not disturb the playing lane. A two-bar,
  // forty-note base on the MIDI track, the audio take playing beside it; the
  // build's wall time is evidence for the ledger (TVR reads `variantsBuilt.ms`
  // at the rig).
  assert.equal((await adapter.fireSlot(audio.name, 0, { quantization: 'bar' })).isTriggered, true);
  await advanceBeats(barBeats);
  const playingBefore = await adapter.getSlot(audio.name, 0);
  assert.equal(playingBefore.isPlaying, true, 'the audio take plays beside the build');
  const longBase = await adapter.createMidiClip(midi.name, 2, { lengthBeats: 2 * barBeats, name: 'Conformance base' });
  assert.equal(longBase.lengthBeats, 2 * barBeats);
  const fortyNotes = Array.from({ length: 40 }, (_, index) => ({
    pitch: 48 + index, startTime: index * (2 * barBeats / 40), duration: 0.25, velocity: 80,
  }));
  assert.equal((await adapter.addMidiNotes(midi.name, 2, fortyNotes)).noteCount, 40);
  const longRead = await adapter.getClipNotesAll(midi.name, 2);
  assert.equal(longRead.count, 40, 'the full read returns every note, past any trace sample cap');
  const longShifted = transposeNotes(longRead.notes, { unit: 'semitones', amount: 5 });
  const buildStartedAt = Date.now();
  const longBuilt = await adapter.buildTransposedClips(midi.name, 2, [{
    slot: 3, name: 'Conformance base +5', notes: longShifted.notes, dropped: longShifted.dropped,
  }]);
  const buildMs = Date.now() - buildStartedAt;
  assert.equal(longBuilt[0].noteCount, 40);
  assert.equal(longBuilt[0].lengthBeats, 2 * barBeats);
  const playingAfter = await adapter.getSlot(audio.name, 0);
  const laneUndisturbed = playingAfter.isPlaying === true && !playingAfter.isTriggered && !playingAfter.isRecording;
  assert.equal(laneUndisturbed, true, `the build disturbed the playing lane: ${JSON.stringify(playingAfter)}`);
  assert.deepEqual((await adapter.getClipNotesAll(midi.name, 3)).notes.map(({ pitch }) => pitch), fortyNotes.map(({ pitch }) => pitch + 5));
  await adapter.stopTrackNow(audio.name);
  assert.equal((await adapter.deleteClip(midi.name, 3)).hasClip, false);
  assert.equal((await adapter.deleteClip(midi.name, 2)).hasClip, false);
  const variantBuildWhilePlaying = {
    notes: 40,
    lengthBeats: 2 * barBeats,
    laneUndisturbed,
    ms: buildMs,
  };

  // Series OD (2026-09-30): the one Live mechanism the OVERDUB adds — the
  // session-record switch. Probed first by harness/live/session-record-probe.mjs
  // (three boots on Live 12.4.6): with the switch on, an ARMED track whose
  // MIDI clip plays takes the notes arriving at its input into that clip,
  // and every other armed lane takes part too, so the engine disarms the
  // standing lanes around the window. Here: a base clip playing on the
  // suite's MIDI track, a feed track routed in with `Pre FX` (the way a
  // feed reaches a lane on Live), the switch on for a bar and off, the base
  // gained the feed's notes and kept playing; a second track with a playing
  // clip, DISARMED for the window, gained nothing. The transport is running
  // from the block above.
  const feedTrack = `${midiTrack}-FEED`;
  const otherTrack = `${midiTrack}-OTHER`;
  const routingBefore = await adapter.inspectTrack(midi.name);
  const feed = await adapter.createMidiTrack(feedTrack);
  const other = await adapter.createMidiTrack(otherTrack);
  assert.equal((await adapter.createMidiClip(midi.name, 0, { lengthBeats: barBeats, name: 'Conformance overdub base' })).hasClip, true);
  assert.equal((await adapter.addMidiNotes(midi.name, 0, [{ pitch: 60, startTime: 0, duration: 0.5 }])).noteCount, 1);
  assert.equal((await adapter.createMidiClip(feed.name, 0, { lengthBeats: barBeats, name: 'Conformance feed' })).hasClip, true);
  const feedNotes = [{ pitch: 72, startTime: 0.3, duration: 0.2 }, { pitch: 74, startTime: 2.7, duration: 0.2 }];
  assert.equal((await adapter.addMidiNotes(feed.name, 0, feedNotes)).noteCount, 2);
  assert.equal((await adapter.createMidiClip(other.name, 0, { lengthBeats: barBeats, name: 'Conformance other' })).hasClip, true);
  assert.equal((await adapter.addMidiNotes(other.name, 0, [{ pitch: 48, startTime: 0, duration: 0.5 }])).noteCount, 1);
  for (const name of [midi.name, other.name]) {
    await adapter.configureTrack(name, { inputRouting: feed.name, inputSubRouting: 'Pre FX', monitorState: 'off' });
  }
  for (const name of [feed.name, midi.name, other.name]) {
    assert.equal((await adapter.fireSlot(name, 0, { quantization: 'bar' })).isTriggered, true);
  }
  await advanceBeats(barBeats);
  await advanceBeats(0.5);
  assert.equal((await adapter.getSlot(midi.name, 0)).isPlaying, true, 'the overdub base plays');
  assert.equal((await adapter.getSlot(feed.name, 0)).isPlaying, true, 'the feed plays');
  assert.equal(await adapter.arm(midi.name, true), true);
  assert.equal(await adapter.arm(other.name, true), true);
  // The other lane is a standing recording lane: disarmed for the window.
  assert.deepEqual(await adapter.armTracks([other.name], false), [{ track: other.name, armed: false }]);
  const notesBefore = (await adapter.getClipNotesAll(midi.name, 0)).count;
  const otherBefore = (await adapter.getClipNotesAll(other.name, 0)).count;
  assert.equal(await adapter.getSessionRecord(), false, 'session record starts off');
  const switchedOn = await adapter.setSessionRecord(true);
  assert.equal(switchedOn.enabled, true);
  await advanceBeats(0.5);
  assert.equal((await adapter.getSlot(midi.name, 0)).isRecording, true, 'the armed, playing clip reads as overdubbing');
  assert.equal((await adapter.getSlot(other.name, 0)).isRecording, false, 'the disarmed lane does not');
  await advanceBeats(barBeats);
  const switchedOff = await adapter.setSessionRecord(false);
  assert.equal(switchedOff.enabled, false);
  await advanceBeats(0.5);
  const overdubbed = await adapter.getClipNotesAll(midi.name, 0);
  const pitches = overdubbed.notes.map(({ pitch }) => pitch);
  assert.ok(pitches.includes(72) && pitches.includes(74), `the feed's notes landed in the playing clip: ${JSON.stringify(pitches)}`);
  assert.ok(overdubbed.count >= notesBefore + 2, `the clip grew by the feed: ${notesBefore} -> ${overdubbed.count}`);
  const otherAfter = (await adapter.getClipNotesAll(other.name, 0)).count;
  assert.equal(otherAfter, otherBefore, 'the disarmed lane took nothing');
  const stillPlaying = await adapter.getSlot(midi.name, 0);
  assert.equal(stillPlaying.isPlaying, true, 'the overdubbed clip plays on');
  assert.equal(stillPlaying.isRecording, false, 'and no longer reads as overdubbing');

  // 2026-10-01 night (the maintainer's rig, 3 runs in 10: the off refused for a whole
  // bar, every retry a red toast). An armed EMPTY track with MIDI arriving
  // records a fresh clip under the switch, and Live holds the off to the bar
  // line after the request; the refused write names what is recording, and
  // the off then applies itself at that line. Disarming the overdubbing lane
  // under the switch ends its overdub while its clip plays on — which is what
  // lets the engine close a window whose off is held.
  const toPhase = async (phase) => {
    const { beats } = await adapter.getTransport();
    const into = ((beats % barBeats) + barBeats) % barBeats;
    await advanceBeats(barBeats - into + phase);
  };
  const stray = await adapter.createMidiTrack(`${midiTrack}-STRAY`);
  await adapter.configureTrack(stray.name, { inputRouting: feed.name, inputSubRouting: 'Pre FX', monitorState: 'off' });
  assert.equal(await adapter.arm(stray.name, true), true);
  await toPhase(1);
  assert.equal((await adapter.setSessionRecord(true)).enabled, true);
  await toPhase(1);
  assert.deepEqual(await adapter.armTracks([midi.name], false), [{ track: midi.name, armed: false }]);
  const laneUnderSwitch = await adapter.getSlot(midi.name, 0);
  assert.equal(laneUnderSwitch.isRecording, false, 'a lane disarmed under the switch stops overdubbing');
  assert.equal(laneUnderSwitch.isPlaying, true, 'and its clip plays on');
  const heldOff = await adapter.setSessionRecord(false).then(() => null, (error) => error);
  assert.equal(heldOff?.code, 'session_record.readback', 'a fresh take holds the off');
  const heldBy = heldOff.details?.recording ?? [];
  assert.ok(heldBy.includes(stray.name), `the refused off names the fresh take: ${JSON.stringify(heldBy)}`);
  assert.ok(!heldBy.includes(midi.name), 'and not the disarmed lane');
  await toPhase(0.5);
  assert.equal(await adapter.getSessionRecord(), false, 'the held off applies itself at the bar line');
  await adapter.stopTrackNow(stray.name);
  await adapter.deleteTrackByName(stray.name);
  const sessionRecordHold = { heldBy, laneUnderSwitch: { isRecording: laneUnderSwitch.isRecording, isPlaying: laneUnderSwitch.isPlaying } };

  assert.equal(await adapter.arm(midi.name, false), false);
  for (const name of [midi.name, other.name, feed.name]) await adapter.stopTrackNow(name);
  assert.equal((await adapter.deleteClip(midi.name, 0)).hasClip, false);
  await adapter.configureTrack(midi.name, {
    inputRouting: routingBefore.inputRouting,
    ...(routingBefore.inputSubRouting ? { inputSubRouting: routingBefore.inputSubRouting } : {}),
    monitorState: routingBefore.monitoringState ?? 'off',
  });
  await adapter.deleteTrackByName(other.name);
  await adapter.deleteTrackByName(feed.name);
  const sessionRecordOverdub = {
    notesBefore,
    notesAfter: overdubbed.count,
    otherNotes: otherAfter,
    settleMs: switchedOn.settleMs ?? 0,
    playing: stillPlaying.isPlaying,
  };

  // PFR (2026-09-08): a queued launch is something to stop. On 2026-09-08 a
  // bar-quantized record launch fired just before a Panic passed stopTrackNow's
  // "nothing playing" early return, kept blinking through the transport stop
  // and the Reset, and Live counted in a whole bar before the next
  // start_playing honoured it: the play read-back timed out and the Start
  // rolled back, twice at the rig and twice on the harness Set
  // (harness/live/start-idle-probe.mjs). The stop must clear the queued
  // launch, and the transport must then start promptly.
  // Fired just after a bar line so the next one is a whole bar away and the
  // stop below lands while the launch is still queued.
  assert.equal(await adapter.stop(), false);
  // The Fake's clock only moves through advanceBeats, so it needs no rewind.
  if (typeof adapter.setSongTime === 'function') assert.equal(await adapter.setSongTime(0), 0);
  assert.equal(await adapter.play(), true);
  const queuedAgain = await adapter.fireSlot(audio.name, 1, {
    recordLengthBeats: barBeats,
    quantization: 'bar',
  });
  assert.equal(queuedAgain.isTriggered, true);
  const clearedLaunch = await adapter.stopTrackNow(audio.name);
  assert.equal(clearedLaunch.stopped, true);
  assert.equal(
    (await adapter.getSlot(audio.name, 1)).isTriggered,
    false,
    'stopTrackNow left a queued launch blinking',
  );
  assert.equal(await adapter.stop(), false);
  assert.equal(await adapter.play(), true, 'the transport did not start promptly after a cleared launch');
  const afterClearedLaunch = await adapter.getSlot(audio.name, 1);
  assert.equal(afterClearedLaunch.isRecording, false, 'the cleared launch recorded anyway');
  assert.equal(afterClearedLaunch.isPlaying, false, 'the cleared launch played anyway');
  // Real Live 12.4.5 (semantics gate, 2026-09-08) leaves a clip in the slot
  // of a record launch that was cleared before it fired; the Fake leaves
  // none. Evidence, not a contract: the Reset paths delete declared capture
  // slots either way. Whatever is there is removed so the slot is empty for
  // what follows.
  const clearedLaunchLeftClip = afterClearedLaunch.hasClip === true;
  if (clearedLaunchLeftClip) assert.equal((await adapter.deleteClip(audio.name, 1)).hasClip, false);

  // The maintainer's rig walk, 2026-09-19 (13 traced runs on Live 12.4.6): a record
  // fired into an EMPTY slot shows in the slot's is_triggered 50-100 ms
  // after the fire and never in fired_slot_index, which stays -1. The stop
  // above lands in the same tick as its fire; this one waits until Live
  // shows the trigger, which is when a performer's Stop actually arrives,
  // and the stop must still clear it. On the Fake the flag is immediate.
  assert.equal(await adapter.stop(), false);
  if (typeof adapter.setSongTime === 'function') assert.equal(await adapter.setSongTime(0), 0);
  assert.equal(await adapter.play(), true);
  await adapter.fireSlot(audio.name, 1, { recordLengthBeats: barBeats, quantization: 'bar' });
  const triggerDeadline = Date.now() + 1_000;
  let shown = await adapter.getSlot(audio.name, 1);
  while (!shown.isTriggered && Date.now() < triggerDeadline) {
    await new Promise((resolve) => setTimeout(resolve, 25));
    shown = await adapter.getSlot(audio.name, 1);
  }
  assert.equal(shown.isTriggered, true, 'Live never showed the record trigger on the slot');
  const clearedShown = await adapter.stopTrackNow(audio.name);
  assert.equal(clearedShown.stopped, true);
  assert.equal(
    (await adapter.getSlot(audio.name, 1)).isTriggered,
    false,
    'stopTrackNow left a shown record trigger on an empty slot',
  );
  assert.equal(await adapter.stop(), false);
  if (typeof adapter.setSongTime === 'function') assert.equal(await adapter.setSongTime(0), 0);
  assert.equal(await adapter.play(), true, 'the transport did not start promptly after a cleared shown trigger');
  const afterShownTrigger = await adapter.getSlot(audio.name, 1);
  assert.equal(afterShownTrigger.isRecording, false, 'the cleared shown trigger recorded anyway');
  assert.equal(afterShownTrigger.isPlaying, false, 'the cleared shown trigger played anyway');
  if (afterShownTrigger.hasClip) assert.equal((await adapter.deleteClip(audio.name, 1)).hasClip, false);

  // Series CY3 (maintainer, 2026-09-19: every track in the Set is the Arranger's):
  // Panic and Stop send ONE Set-wide unquantized stop (Song.stop_all_clips)
  // and read back only the slots the plan names. The Track-level call was
  // proved on 2026-09-19 against the shown trigger above; the Song-level one
  // is proved here, on the same shown trigger, and on two playing tracks.
  assert.equal(await adapter.stop(), false);
  if (typeof adapter.setSongTime === 'function') assert.equal(await adapter.setSongTime(0), 0);
  assert.equal(await adapter.play(), true);
  await adapter.fireSlot(audio.name, 1, { recordLengthBeats: barBeats, quantization: 'bar' });
  const setWideTriggerDeadline = Date.now() + 1_000;
  let setWideShown = await adapter.getSlot(audio.name, 1);
  while (!setWideShown.isTriggered && Date.now() < setWideTriggerDeadline) {
    await new Promise((resolve) => setTimeout(resolve, 25));
    setWideShown = await adapter.getSlot(audio.name, 1);
  }
  assert.equal(setWideShown.isTriggered, true, 'Live never showed the record trigger on the slot');
  const setWideTriggerStartedAt = Date.now();
  const setWideTriggerStops = await adapter.stopAllClipsNow([{ track: audio.name, slots: [1] }]);
  const setWideTriggerMs = Date.now() - setWideTriggerStartedAt;
  assert.deepEqual(setWideTriggerStops.map(({ track, stopped: done }) => [track, done]), [[audio.name, true]]);
  assert.equal(
    (await adapter.getSlot(audio.name, 1)).isTriggered,
    false,
    'the Set-wide stop left a shown record trigger on an empty slot',
  );
  assert.equal(await adapter.stop(), false);
  if (typeof adapter.setSongTime === 'function') assert.equal(await adapter.setSongTime(0), 0);
  assert.equal(await adapter.play(), true, 'the transport did not start promptly after the Set-wide stop');
  const afterSetWideTrigger = await adapter.getSlot(audio.name, 1);
  assert.equal(afterSetWideTrigger.isRecording, false, 'the trigger the Set-wide stop cleared recorded anyway');
  assert.equal(afterSetWideTrigger.isPlaying, false, 'the trigger the Set-wide stop cleared played anyway');
  const setWideTriggerLeftClip = afterSetWideTrigger.hasClip === true;
  if (setWideTriggerLeftClip) assert.equal((await adapter.deleteClip(audio.name, 1)).hasClip, false);

  // Two tracks playing, one call, both read back stopped.
  assert.equal((await adapter.createMidiClip(midi.name, 0, { lengthBeats: barBeats, name: 'Conformance stop' })).hasClip, true);
  await adapter.fireSlot(audio.name, 0, { quantization: 'bar' });
  await adapter.fireSlot(midi.name, 0, { quantization: 'bar' });
  await advanceBeats(barBeats);
  assert.equal((await adapter.getSlot(audio.name, 0)).isPlaying, true);
  assert.equal((await adapter.getSlot(midi.name, 0)).isPlaying, true);
  const setWideFrom = (await adapter.getTransport()).beats;
  const setWidePlayingStartedAt = Date.now();
  const setWideStops = await adapter.stopAllClipsNow([
    { track: audio.name, slots: [0, 1] },
    { track: midi.name, slots: [0] },
  ]);
  const setWidePlayingMs = Date.now() - setWidePlayingStartedAt;
  const setWideBeats = (await adapter.getTransport()).beats - setWideFrom;
  assert.deepEqual(
    setWideStops.map(({ track, stopped: done }) => [track, done]),
    [[audio.name, true], [midi.name, true]],
  );
  for (const track of [audio.name, midi.name]) {
    const state = await adapter.getSlot(track, 0);
    assert.equal(state.isPlaying || state.isTriggered, false, `the Set-wide stop left ${track} playing`);
  }
  // Series CY3, 2026-09-22: three semantics boots measured 0.063-0.073 beat
  // (28-36 ms) for a Set-wide stop; the plan's 0.25 beat hypothesis is now
  // pinned as the assertion (AGENTS.md: a Live behaviour learned the hard
  // way becomes an assertion, not a comment).
  assert.ok(setWideBeats < 0.25, `the Set-wide stop took ${setWideBeats} beats`);
  assert.equal((await adapter.deleteClip(midi.name, 0)).hasClip, false);
  const setWideStop = {
    triggerCleared: true,
    promptStartAfter: true,
    triggerLeftClip: setWideTriggerLeftClip,
    triggerMs: setWideTriggerMs,
    tracks: setWideStops.length,
    playingMs: setWidePlayingMs,
    beats: setWideBeats,
  };
  const deleted = await adapter.deleteClip(audio.name, 0);
  assert.equal(deleted.hasClip, false);

  assert.equal(await adapter.stop(), false);

  // PF5: Live refuses to select a track inside a folded group (2026-09-08,
  // track.select_readback until the group was unfolded by hand), so preflight
  // unfolds every group. T2: the canonical Set's `Folded` group holds only a
  // non-ARR member, and the bridge selects ARR- tracks alone; the harness
  // gates also require that the Set opens with no ARR- track, so the member
  // cannot be saved into it. The suite instead creates a disposable ARR-
  // track at the first member's index, which puts it inside the group (Live
  // proof: the semantics gate), and deletes it afterwards.
  let groups = await adapter.findGroupTracks();
  let folded = groups.filter(({ foldState }) => foldState === 1);
  let member = folded.flatMap(({ members }) => members).find((name) => name.startsWith('ARR-'));
  let memberSource = member ? 'existing' : null;
  if (!member && folded.length) {
    const host = folded[0];
    const memberIndices = [];
    for (const name of host.members) {
      const { index } = await adapter.inspectTrack(name);
      if (Number.isInteger(index)) memberIndices.push(index);
    }
    const at = memberIndices.length ? Math.min(...memberIndices) : host.index + 1;
    member = foldedMemberTrack;
    await adapter.insertAudioTrack(member, at);
    groups = await adapter.findGroupTracks();
    folded = groups.filter(({ foldState }) => foldState === 1);
    const hostAfter = groups.find(({ name }) => name === host.name);
    assert.ok(
      hostAfter?.members.includes(member),
      `a track created at index ${at} did not join ${host.name}: ${JSON.stringify(hostAfter)}`,
    );
    assert.equal(hostAfter.foldState, 1, `${host.name} unfolded when a member was inserted`);
    memberSource = 'inserted';
  }
  let memberSelect = 'skipped: no folded group track';
  if (member) {
    await assert.rejects(adapter.selectTrack(member), (error) => error?.code === 'track.select_readback');
  }
  const unfoldResult = await adapter.unfoldGroupTracks();
  assert.deepEqual(
    [...unfoldResult.unfolded].sort(),
    folded.map(({ name }) => name).sort(),
    'unfoldGroupTracks names exactly the groups that were folded',
  );
  for (const group of folded) {
    const after = (await adapter.findGroupTracks()).find(({ name }) => name === group.name);
    assert.equal(after?.foldState, 0, `${group.name} reads back unfolded`);
  }
  if (member) {
    const selected = await adapter.selectTrack(member);
    assert.equal(typeof selected === 'string' ? selected : selected?.track, member);
    memberSelect = 'exercised';
  }
  if (memberSource === 'inserted') assert.equal(await adapter.deleteTrackByName(member), true);
  const foldedGroups = {
    groups: groups.map(({ name }) => name),
    unfolded: unfoldResult.unfolded,
    memberSelect,
    ...(memberSource ? { memberSource } : {}),
  };

  assert.equal(await adapter.deleteTrackByName(midi.name), true);
  assert.equal(await adapter.deleteTrackByName(audio.name), true);
  assert.deepEqual(
    (await adapter.findTracks()).map(({ name }) => name).sort(),
    [...expectedRemainingTracks].sort(),
  );
  await assert.rejects(adapter.arm('missing', true), AdapterError);

  const evidence = {
    barBeats,
    fixedRecordingBeats: completed.lengthBeats,
    scheduledStop: true,
    witnessedStopBeat: witnessed.stoppedAtBeat,
    immediateStop: true,
    clipDeletion: true,
    inputGateReadback: true,
    metronomeReadback: true,
    tempoBoundaryReadback: [130, 118],
    captureRouteEvidence,
    foldedGroups,
    rack,
    variations,
    automation,
    scale,
    queuedLaunch: { clearedByStop: true, promptStartAfter: true, clearedLaunchLeftClip },
    bulkStop: { tracks: bulkStops.length, withinBeat: true },
    setWideStop,
    transposedVariant,
    variantBuildWhilePlaying,
    sessionRecordOverdub,
    sessionRecordHold,
    midiChannels: midiOnAllIns.availableInputSubRoutings.length,
  };
  const skips = unlistedSkips(evidence, { allowlist: skipAllowlist });
  assert.deepEqual(skips, [], `conformance evidence skipped a check: ${JSON.stringify(skips)}`);
  return evidence;
}
