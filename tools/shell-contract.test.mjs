import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import {
  ACTION_PARAMETER_SPECS,
  MENU_PARAMETER_SPECS,
  PERFORMANCE_BANK,
  PERFORMANCE_BANK_EDIT_MESSAGE,
  PERFORMANCE_BANK_NEW_MESSAGE,
  SECONDARY_ACTION_PARAMETER_SPECS,
  TRANSPORT_BANK,
} from '../device/src/controller-params.js';
import { BRIDGE_BUILD, SHELL_BUILD } from '../device/src/builds.js';

const patch = JSON.parse(await readFile('device/Arranger.maxpat', 'utf8'));
const bridge = await readFile('device/src/lom-bridge/spike-v8.js', 'utf8');
const shellBuilder = await readFile('tools/build-shell-runtime.mjs', 'utf8');
const productionEntry = await readFile('device/src/server-runtime.mjs', 'utf8');
const harnessEntry = await readFile('device/src/server-runtime-test.mjs', 'utf8');
const boxes = patch.patcher.boxes.map(({ box }) => box);
const objectText = boxes.map((box) => box.text ?? '').join('\n');
const patchlines = patch.patcher.lines.map(({ patchline }) => patchline);

// F12f (maintainer, 2026-09-02): the performer reads "set" and "song"; the word
// "show" leaves every user-facing surface. Code identifiers keep it.
test('no user-facing "Show" remains in the HUD, the editor, or the runtime messages', async () => {
  for (const file of ['hud/index.html', 'hud/edit/index.html']) {
    const html = await readFile(file, 'utf8');
    const text = html.replace(/<script[\s\S]*?<\/script>/gu, ' ').replace(/<[^>]+>/gu, ' ');
    assert.doesNotMatch(text, /\bshows?\b/iu, `${file} text`);
    for (const [, value] of html.matchAll(/(?:placeholder|aria-label|title)="([^"]*)"/gu)) {
      assert.doesNotMatch(value, /\bshows?\b/iu, `${file} attribute "${value}"`);
    }
  }
  for (const file of [
    'device/src/runtime-main.mjs',
    'device/src/server.mjs',
    'hud/hud.js',
    'hud/edit/editor.js',
    'core/model/commands.js',
    'core/model/starter.js',
  ]) {
    const source = (await readFile(file, 'utf8'))
      .replace(/\/\*[\s\S]*?\*\//gu, '')
      .replace(/^\s*\/\/.*$/gmu, '');
    for (const [literal] of source.matchAll(/'(?:[^'\\\n]|\\.)*'|`(?:[^`\\]|\\.)*`/gu)) {
      assert.doesNotMatch(literal, /\bShow\b/u, `${file}: ${literal}`);
    }
  }
});

test('production source shell contains pass-through, transport, bridge, and server wiring', () => {
  for (const required of [
    'plugin~',
    'plugout~',
    'live.thisdevice',
    'plugsync~',
    'metro 30',
    'v8 src/lom-bridge/spike-v8.js',
    'node.script src/server-runtime.mjs',
    'route adapter_command set_plan_blob',
    'pattr plan_blob',
  ]) {
    assert.match(objectText, new RegExp(required.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&'), 'u'));
  }
  assert.match(objectText, new RegExp(`shell ${SHELL_BUILD}`, 'u'));
  assert.match(bridge, new RegExp(BRIDGE_BUILD, 'u'));
  assert.match(bridge, /fireSlots/u);
  assert.match(bridge, /createResamplingTrack/u);
  assert.match(bridge, /createAudioClip/u);
  assert.match(bridge, /setClipName/u);
  assert.match(bridge, /insertAudioTrack/u);
  assert.match(bridge, /configureTrack/u);
  assert.match(bridge, /const compactReadback = compact \? \{ name: track\.name \} : undefined/u);
  assert.match(bridge, /const descriptor = compact \? compactReadback : trackDescriptorForRecord\(track\)/u);
  assert.match(bridge, /provisionTracks/u);
  assert.match(bridge, /provisioningTrackRecords/u);
  assert.match(bridge, /assertRecordName/u);
  assert.match(bridge, /setTracksThru/u);
  assert.match(bridge, /setInputGate/u);
  assert.match(bridge, /inputRouting: settings\.enabled \? settings\.captureInputRouting : idleInputRouting/u);
  assert.match(bridge, /monitorState: 'in'/u);
  assert.match(bridge, /armTracks/u);
  assert.match(bridge, /queueStopTracks/u);
  assert.match(bridge, /witnessSlotStop/u);
  // ClipSlot.is_playing is not observable (2026-09-02); the witness must sample
  // is_playing on notifications from properties that are.
  assert.match(bridge, /STOP_WITNESS_OBSERVERS = \[/u);
  assert.match(bridge, /scope: 'track', property: 'playing_slot_index'/u);
  assert.doesNotMatch(bridge, /property: 'is_playing'/u);
  assert.match(bridge, /inspectTrack/u);
  assert.match(bridge, /inspectTracks/u);
  assert.match(bridge, /getTrackMeter/u);
  assert.match(bridge, /ensureStockDevice/u);
  assert.match(bridge, /addMidiNotes/u);
  // Series TV: the full note read and the composite variant build.
  assert.match(bridge, /getClipNotesAll/u);
  assert.match(bridge, /buildTransposedClips/u);
  assert.match(bridge, /clip\.variant_readback/u);
  assert.match(bridge, /original_name/u);
  assert.match(bridge, /api\.set\('mute', enabled \? 0 : 1\)/u);
  assert.doesNotMatch(bridge, /findTracks[\s\S]*?filter\(\(\{ name \}\) => name\.startsWith\('ARR-'\)\)/u);
  assert.match(bridge, /return trackRecords\(\)\.map\(trackSummaryForRecord\)/u);
  assert.match(bridge, /trackDescriptorForRecord\(track\)/u);
  assert.match(
    bridge,
    /function resolveTrack\(name\)[\s\S]*?provisioningTrackRecords\(\)[\s\S]*?assertRecordName\(matches\[0\], name\)/u,
  );
  assert.doesNotMatch(
    bridge,
    /return trackRecords\(\)\s*\.map\(\(\{ name \}\) => trackDescriptor\(name\)\)/u,
  );
  assert.match(bridge, /waitForBooleanReadback/u);
  assert.match(bridge, /waitForTrackStopReadback/u);
  assert.match(bridge, /polls % 10 === 0\) api\.call\('stop_all_clips', 0\)/u);
  // M0A measured `Track.stop_all_clips(False)` stopping in 0.22 beats and
  // recorded it in docs/platform-capabilities.md as THE supported immediate
  // stop. Without the unquantized flag Live defers the stop to the next bar
  // line, so Panic keeps playing for up to a full bar. R7 pinned the bare
  // call by mistake; the flag is the contract, so guard against losing it.
  assert.doesNotMatch(bridge, /api\.call\('stop_all_clips'\)/u);
  assert.match(bridge, /waitForTriggeredSlot/u);
  assert.match(bridge, /playingSlotIndex === slot/u);
  assert.match(bridge, /launchObservationForRecord/u);
  assert.match(bridge, /Promise\.allSettled\(promises\)/u);
  assert.match(bridge, /bulk slot launch repeats a track name/u);
  assert.match(
    bridge,
    /acceptedVia: playingChanged[\s\S]*?recordingQueued \? 'recording-queued' : 'queued'/u,
  );
  assert.match(bridge, /acceptedAtBeat: numberProperty\(song\(\), 'current_song_time'\)/u);
  assert.match(bridge, /settings\.idempotentIfPlaying === true/u);
  assert.match(bridge, /alreadyPlaying: true/u);
  assert.match(bridge, /acceptedVia: 'already-playing'/u);
  assert.match(bridge, /const TRIGGER_READBACK_POLL_MS = 100/u);
  assert.match(bridge, /const POST_BOUNDARY_TRIGGER_READBACK_MS = 50/u);
  assert.match(bridge, /triggerReadbackDelayMs\(targetBeat\)/u);
  assert.match(bridge, /async function waitForDeferredBarLaunchWindow/u);
  assert.match(bridge, /DEFERRED_BAR_LAUNCH_CLEARANCE_MS = 150/u);
  // Take traces (2026-09-19): the hold names its track and slot for the register.
  assert.match(bridge, /await waitForDeferredBarLaunchWindow\(settings, \{ track: trackName, slot \}\)/u);
  assert.match(bridge, /getDeferredHolds\(\)/u);
  assert.match(bridge, /acceptExistingQueued && exactQueued/u);
  assert.match(bridge, /'recording-queued'/u);
  assert.match(bridge, /function createTriggerWitness/u);
  assert.match(bridge, /api\.property = 'is_triggered'/u);
  assert.match(bridge, /acceptedVia: 'trigger-observer'/u);
  assert.match(bridge, /triggerWitness\.promise/u);
  assert.match(bridge, /const triggerWitness = createTriggerWitness\(track, slot\)/u);
  assert.match(bridge, /request\.triggerWitness = createTriggerWitness/u);
  assert.match(bridge, /request\.triggerWitness\.activate\(\)/u);
  assert.match(bridge, /request\.triggerWitness\?\.close\(\)/u);
  const triggerReadback = bridge.match(
    /async function waitForTriggeredSlot[\s\S]*?async function collectLaunchReadbacks/u,
  )?.[0];
  assert.ok(triggerReadback, 'trigger read-back implementation must be present');
  assert.ok(
    triggerReadback.indexOf('actual = getSlotForRecord')
      < triggerReadback.indexOf('await delayReadback(delayMs)'),
    'the first independent trigger read-back must occur before the poll delay',
  );
  assert.match(bridge, /TEMPO_EPSILON = 1e-5/u);
  assert.match(bridge, /transport\.tempo_readback'[\s\S]*TEMPO_EPSILON/u);
  assert.match(bridge, /continue_playing/u);
  assert.match(bridge, /transport\.continue_readback/u);
  assert.match(
    bridge,
    /if \(booleanProperty\(clipApi, 'is_audio_clip'\)\) \{\s*descriptor\.filePath = stringProperty\(clipApi, 'file_path'\)/u,
  );
  assert.match(bridge, /new Task/u);
  assert.match(
    bridge,
    /function resetObservation\(\)[\s\S]{0,400}?stopAssetObserverProbe\(\)[\s\S]{0,200}?stopAssetInventoryObservation\(\)/u,
  );
  assert.match(bridge, /stopAssetInventoryObservation,\s*resetObservation,/u);
  assert.equal(
    boxes.find((box) => box.id === 'obj-transport-prepend')?.text,
    'prepend transport_clock',
  );
  assert.ok(patchlines.some(({ source, destination }) => (
    source[0] === 'obj-transport-prepend' && destination[0] === 'obj-v8'
  )));
  assert.match(bridge, /this\.transport_clock = function \(beat\)/u);
  assert.match(bridge, /report\('transport_tick', Number\(beat\), Date\.now\(\)\)/u);
  assert.ok(patchlines.some(({ source, destination }) => (
    source[0] === 'obj-route' && source[1] === 4 && destination[0] === 'obj-shutdown-v8'
  )));
  assert.ok(patchlines.some(({ source, destination }) => (
    source[0] === 'obj-route' && source[1] === 5 && destination[0] === 'obj-stop-node'
  )));
  assert.ok(patchlines.some(({ source, destination }) => (
    source[0] === 'obj-node-route' && source[1] === 0 && destination[0] === 'obj-v8'
  )));
  assert.equal(boxes.find((box) => box.id === 'obj-plan-ready-bang')?.text, 't b');
  assert.ok(patchlines.some(({ source, destination }) => (
    source[0] === 'obj-route' && source[1] === 2
    && destination[0] === 'obj-plan-ready-bang'
  )));
  assert.ok(patchlines.some(({ source, destination }) => (
    source[0] === 'obj-plan-ready-bang' && destination[0] === 'obj-plan'
  )));
  assert.equal(patchlines.some(({ source, destination }) => (
    source[0] === 'obj-trigger' && destination[0] === 'obj-plan-ready-bang'
  )), false);
  assert.ok(patchlines.some(({ source, destination }) => (
    source[0] === 'obj-plugsync' && source[1] === 6
    && destination[0] === 'obj-transport-prepend'
  )));
  for (const [outlet, id, selector] of [
    [1, 'obj-transport-bar-prepend', 'transport_bar'],
    [2, 'obj-transport-beat-prepend', 'transport_beat'],
    [3, 'obj-transport-fraction-prepend', 'transport_fraction'],
    [4, 'obj-transport-signature-prepend', 'transport_signature'],
    [8, 'obj-transport-flags-prepend', 'transport_flags'],
  ]) {
    assert.equal(boxes.find((box) => box.id === id)?.text, `prepend ${selector}`);
    assert.ok(patchlines.some(({ source, destination }) => (
      source[0] === 'obj-plugsync' && source[1] === outlet
      && destination[0] === id
    )));
    // PF7: the five node-bound prepends reach node.script through the
    // transport gate, never directly (tools/pf7-gate-contract.test.mjs).
    assert.ok(patchlines.some(({ source, destination }) => (
      source[0] === id && destination[0] === 'obj-pf7-transport-gate' && destination[1] === 1
    )));
    assert.equal(patchlines.some(({ source, destination }) => (
      source[0] === id && destination[0] === 'obj-node'
    )), false);
  }
  assert.ok(patchlines.some(({ source, destination }) => (
    source[0] === 'obj-pf7-transport-gate' && destination[0] === 'obj-node'
  )));
});

test('production and harness runtime entries keep the command route build-separated', () => {
  assert.doesNotMatch(productionEntry, /harness-command-route|\/cmd/u);
  assert.match(harnessEntry, /harness-command-route/u);
  assert.match(shellBuilder, /arranger\.bundle\.mjs/u);
  assert.match(shellBuilder, /arranger\.test\.bundle\.mjs/u);
  assert.match(shellBuilder, /Arranger-test-freeze\.maxpat/u);
  assert.match(shellBuilder, /minify: false/u);
  assert.match(shellBuilder, /createRequire\(import\.meta\.url\)/u);
});

test('plan blob remains hidden, non-mappable, and parameter-enabled', () => {
  const plan = boxes.find((box) => box.varname === 'plan_blob');
  assert.equal(plan.saved_object_attributes.parameter_enable, 1);
  assert.equal(plan.saved_object_attributes.parameter_mappable, 0);
  assert.equal(plan.saved_attribute_attributes.valueof.parameter_invisible, 1);
  assert.equal(plan.saved_attribute_attributes.valueof.parameter_type, 3);
});

test('generic MIDI and standard Push controls keep mappable buttons separate from the labeled panel', () => {
  assert.match(objectText, /live\.banks/u);
  const bankEdit = boxes.find((box) => box.id === 'obj-configure-banks');
  assert.equal(bankEdit.text, PERFORMANCE_BANK_EDIT_MESSAGE);
  assert.ok(patchlines.some(({ source, destination }) => (
    source[0] === 'obj-configure-banks' && destination[0] === 'obj-banks'
  )));
  // S2R walk fix 3: `edit` cannot create bank 1, so the loadbang asks
  // live.banks how many banks it holds and sends `new 1 Performance …` when
  // the answer is one, before the edit lands (t b b fires right first).
  const bankNew = boxes.find((box) => box.id === 'obj-create-performance-bank');
  assert.equal(bankNew.text, PERFORMANCE_BANK_NEW_MESSAGE);
  assert.match(PERFORMANCE_BANK_NEW_MESSAGE, /^new 1 Performance - - Monitor - - - - - @buttons - "Hold Section" Continue "Restart Song" "Open Editor" Panic - -$/u);
  assert.equal(boxes.find((box) => box.id === 'obj-banks-trigger').text, 't b b');
  assert.equal(boxes.find((box) => box.id === 'obj-banks-getcount').text, 'getcount');
  assert.equal(boxes.find((box) => box.id === 'obj-banks-count').text, 'route count');
  assert.equal(boxes.find((box) => box.id === 'obj-banks-needs-performance').text, 'if $i1 < 2 then bang');
  const edge = (source, destination) => patchlines.some((line) => (
    line.source[0] === source[0] && line.source[1] === source[1]
    && line.destination[0] === destination[0] && line.destination[1] === destination[1]
  ));
  assert.ok(edge(['obj-delay-banks', 0], ['obj-banks-trigger', 0]));
  assert.ok(edge(['obj-banks-trigger', 1], ['obj-banks-getcount', 0]));
  assert.ok(edge(['obj-banks-getcount', 0], ['obj-banks', 0]));
  assert.ok(edge(['obj-banks', 0], ['obj-banks-count', 0]));
  assert.ok(edge(['obj-banks-count', 0], ['obj-banks-needs-performance', 0]));
  assert.ok(edge(['obj-banks-needs-performance', 0], ['obj-create-performance-bank', 0]));
  assert.ok(edge(['obj-create-performance-bank', 0], ['obj-banks', 0]));
  assert.ok(edge(['obj-banks-trigger', 0], ['obj-configure-banks', 0]));
  assert.equal(edge(['obj-delay-banks', 0], ['obj-configure-banks', 0]), false, 'the delay no longer bypasses the guard');
  const actions = ACTION_PARAMETER_SPECS.map((spec) => {
    const box = boxes.find((candidate) => candidate.id === `obj-control-${spec.id}`);
    assert.equal(box.maxclass, 'live.button');
    assert.equal(box.parameter_enable, 1);
    assert.notEqual(box.presentation, 1);
    assert.equal(box.saved_attribute_attributes.valueof.parameter_button_mode, 'Trigger');
    assert.equal(box.saved_attribute_attributes.valueof.parameter_longname, spec.name);
    assert.ok(patchlines.some(({ source, destination }) => (
      source[0] === `obj-control-${spec.id}`
      && destination[0] === `obj-message-${spec.id}`
    )));
    assert.ok(patchlines.some(({ source, destination }) => (
      source[0] === `obj-message-${spec.id}` && destination[0] === 'obj-node'
    )));
    // V7 (maintainer, 2026-09-07): "we don't need device buttons on the Max device
    // except Open Editor, since the web page and Push do everything." Every
    // labelled panel button is gone — including the secondary ones that used to
    // live here — and no action may reintroduce one. The parameter above is
    // untouched, which is the point: a panel button and a Push parameter were
    // always separate objects feeding one message, so dropping the panel half
    // costs Push nothing.
    assert.equal(
      boxes.find((candidate) => candidate.id === `obj-panel-${spec.id}`),
      undefined,
      `${spec.name} must not have a device panel button`,
    );
    return box.saved_attribute_attributes.valueof.parameter_longname;
  });
  // Panel compaction (maintainer, 2026-10-02): no live.dial survives — the Param
  // dials and their `controller_param` feed are gone from the device.
  assert.deepEqual(boxes.filter((box) => box.maxclass === 'live.dial'), []);
  assert.equal(boxes.some((box) => /controller_param/u.test(box.text ?? '')), false);
  // S2g: the Monitor menu on Performance encoder slot 2, fed to node.script
  // as `controller_monitor <index>` the way the dials feed `controller_param`.
  const menus = MENU_PARAMETER_SPECS.map((spec) => {
    const box = boxes.find((candidate) => candidate.id === `obj-control-${spec.id}`);
    assert.equal(box.maxclass, 'live.menu');
    assert.equal(box.parameter_enable, 1);
    assert.equal(box.saved_attribute_attributes.valueof.parameter_longname, spec.name);
    assert.deepEqual(box.saved_attribute_attributes.valueof.parameter_enum, [...spec.items]);
    assert.equal(boxes.find((candidate) => candidate.id === `obj-prepend-${spec.id}`)?.text, `prepend controller_${spec.verb}`);
    assert.ok(patchlines.some(({ source, destination }) => (
      source[0] === `obj-control-${spec.id}` && source[1] === 0 && destination[0] === `obj-prepend-${spec.id}`
    )));
    assert.ok(patchlines.some(({ source, destination }) => (
      source[0] === `obj-prepend-${spec.id}` && destination[0] === 'obj-node'
    )));
    assert.equal(PERFORMANCE_BANK.encoders[spec.slot], spec.name);
    assert.equal(TRANSPORT_BANK.encoders.includes(spec.name), false, `${spec.name} stays off the Transport bank`);
    return box.saved_attribute_attributes.valueof.parameter_longname;
  });
  assert.deepEqual(actions, ACTION_PARAMETER_SPECS.map(({ name }) => name));
  assert.deepEqual(menus, MENU_PARAMETER_SPECS.map(({ name }) => name));
  assert.deepEqual(patch.patcher.parameters.parameterbanks['0'], {
    index: 0,
    name: TRANSPORT_BANK.name,
    parameters: [...TRANSPORT_BANK.encoders],
    buttons: [...TRANSPORT_BANK.buttons],
  });
  assert.deepEqual(patch.patcher.parameters.parameterbanks['1'], {
    index: 1,
    name: PERFORMANCE_BANK.name,
    parameters: [...PERFORMANCE_BANK.encoders],
    buttons: [...PERFORMANCE_BANK.buttons],
  });
});

test('device front panel opens only the current authenticated editor URL', () => {
  assert.equal(boxes.find((box) => box.id === 'obj-open-editor').text, 'Open Editor');
  assert.equal(boxes.find((box) => box.id === 'obj-open-editor-message').text, 'open_editor');
  assert.equal(boxes.find((box) => box.id === 'obj-launch-browser').text, ';\rmax launchbrowser $1');
  assert.ok(patchlines.some(({ source, destination }) => (
    source[0] === 'obj-open-editor' && destination[0] === 'obj-open-editor-message'
  )));
  assert.ok(patchlines.some(({ source, destination }) => (
    source[0] === 'obj-open-editor-message' && destination[0] === 'obj-node'
  )));
  assert.ok(patchlines.some(({ source, destination }) => (
    source[0] === 'obj-route' && source[1] === 7 && destination[0] === 'obj-launch-browser'
  )));
});

test('F7R gate-write fast path: routing dictionaries are cached and gate read-back is compact', () => {
  assert.match(bridge, /const routingDictionaryCache = new Map\(\);/u);
  assert.match(bridge, /function cachedAvailableRouting\(track, api, property, source, direction\)/u);
  assert.match(bridge, /cachedAvailableRouting\(\s*track,\s*api,\s*'available_input_routing_types'/u);
  assert.match(bridge, /configureTrackForRecord\(resolveTrack\(trackName\), \{\n[^]*?\}, \{ compact: true \}\);/u);
  // Every track-cache invalidation clears the routing cache too.
  const invalidations = bridge.match(/provisionTrackCache = (?:undefined|trackRecords\(\));/gu) ?? [];
  const clears = bridge.match(/routingDictionaryCache\.clear\(\);/gu) ?? [];
  assert.equal(clears.length >= invalidations.length, true, 'routing cache must clear with the track cache');
});

// V1b. 32767 is 2^15-1, a Max message ceiling. On 2026-09-06 an inspectTracks
// envelope hit it exactly: truncation cut a %XX escape in half, decodeURIComponent
// threw "URI malformed", and a SIZE failure presented as an ENCODING fault, failing
// the ten-song gate as HTTP 422. A truncated response must never be sent at all.
test('the bridge refuses an oversized adapter envelope instead of letting Max truncate it', () => {
  const ceiling = bridge.match(/MAX_ADAPTER_ENVELOPE\s*=\s*(\d+)/u);
  assert.ok(ceiling, 'the bridge declares an adapter envelope ceiling');
  assert.ok(
    Number(ceiling[1]) < 32767,
    `the ceiling must sit below the Max message limit, got ${ceiling[1]}`,
  );
  assert.match(bridge, /adapter\.response_too_large/u);
  // The refusal must name the method and the measured size, or the next reader
  // learns only that something was too big.
  assert.match(bridge, /encodedLength/u);
  // The guard has to precede the send, not follow it.
  const guard = bridge.indexOf('adapter.response_too_large');
  const send = bridge.indexOf("report('adapter_result'", guard);
  assert.ok(guard > 0 && send > guard, 'the size guard precedes the adapter_result send');
});

// preflight.js, provision.js and binding.js inspect all 27 rig tracks and never
// read the routing lists; only the Source scan and the editor do. Shipping every
// available Live input routing name for every track is what crossed the ceiling.
test('bulk track read-back ships routing lists only when they are asked for', () => {
  assert.match(bridge, /function inspectTracks\(names, options\)/u);
  assert.match(bridge, /availableInputRoutings/u);
  const fn = bridge.slice(bridge.indexOf('function inspectTracks(names, options)'));
  assert.match(fn.slice(0, 2_000), /options && options\.routings/u);
});
