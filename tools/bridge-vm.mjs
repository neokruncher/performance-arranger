// Load the REAL device/src/lom-bridge/spike-v8.js into a VM with a LiveAPI
// stub, so bridge logic is tested against the code that runs inside Max
// rather than a copy of it. Test-only.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const BRIDGE_FILE = path.join(REPO_ROOT, 'device', 'src', 'lom-bridge', 'spike-v8.js');
export const CAPABILITIES_FILE = path.join(REPO_ROOT, 'docs', 'platform-capabilities.md');

// T5 (2026-09-10): the LOM methods this stub models. Everything else the
// bridge calls is recorded in `unmodeledCalls`, never silently swallowed —
// the stub used to accept any call(), which is how PF2's begin_undo_step
// (absent from Live 12.4.5) passed every offline test.
const MODELED_CALLS = new Set(['insert_device', 'stop_all_clips', 'create_return_track', 'delete_return_track', 'recall_selected_variation', 'fire']);

/** Every LOM method name passed to `call()` in a bridge source, sorted. */
export function bridgeLomCalls(source) {
  const methods = new Set();
  for (const match of source.matchAll(/\.call\(([^,)]*)/gu)) {
    // A literal compared against (`type === 'audio' ? …`) is not a method.
    for (const literal of match[1].matchAll(/(?<![=!]==\s*)'([a-z_]+)'/gu)) methods.add(literal[1]);
  }
  return [...methods].sort();
}

/** The documented LOM surface: the backticked names under the capability record's list. */
export function documentedLomSurface(markdown) {
  const section = markdown.split(/^## LOM methods the bridge calls$/mu)[1];
  if (!section) throw new Error('docs/platform-capabilities.md has no "## LOM methods the bridge calls" section');
  const body = section.split(/^## /mu)[0];
  return [...body.matchAll(/^- `([a-z_]+)`/gmu)].map((match) => match[1]).sort();
}

export async function flush() {
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
}

/**
 * @param {object} options
 * @param {number} [options.tempo]
 * @param {Array<string|object>} [options.tracks] track names, or records with
 *   `name`, `type`, `isFoldable`, `foldState`, `groupTrack` (a group name);
 *   `foldWritable: false` makes fold_state sets silently fail.
 *   `devices`: records with `name`, `className`, `classDisplayName`,
 *   `chains` (chain names, or `{ name, mute, muteWritable }` records,
 *   InstrumentGroupDevice only) and `selector` (`{ value, min, max }`);
 *   `selectorWritable: false` makes chain_selector value sets silently fail
 *   and `muteWritable: false` on a chain does the same for its mute.
 *   `insert_device` appends a stock device. `inputRouting`, `inputChannel`
 *   (`{ display_name, identifier }`), `availableInputRoutings` and
 *   `availableInputChannels` (arrays of those) answer the four routing
 *   properties as Live does: a JSON dictionary string keyed by the property.
 *   S3c: `volume`, `panning` and `sends` (one value per return) are the
 *   track's mixer_device; a device's `visibleMacroCount` and its parameters'
 *   `value` are writable as Live's are. K2: `variations` (one macro-value
 *   vector per stored variation, index 0 = Macro 1), `mappedMacros` (the macro
 *   indices a recall may move), `selectedVariationIndex` (default -1) and
 *   `selectedVariationWritable: false` (index sets silently fail).
 * @param {string[]} [options.returns] the Set's return track names, in order;
 *   read back with Live's letter (`A-<name>`).
 * @param {number} [options.mainVolume] the master track's mixer volume.
 */
export async function loadBridge({
  tempo = 120, tracks = ['Drums', 'ARR-Tone'], scale = {}, returns = [], mainVolume = 0.85,
  // K3: the open Set's file path as Live reports it; '' for a Set never saved.
  setFilePath = '',
  // Take traces (2026-09-19): a Max Task that honours its delay (setTimeout)
  // instead of a microtask, for a bridge loop that waits on the Song's beat
  // rather than on a wall-clock deadline. Off by default: the microtask Task
  // keeps every deadline-bound poll instant.
  realTimers = false,
} = {}) {
  const outlets = [];
  const objects = [];
  const unmodeledCalls = [];
  // Series CY4: every LiveAPI get, set, getcount and call the bridge makes,
  // in order, as `{ op, path, property }`, so a test can count what one
  // command costs Live (the bridge's own counters count objects, not reads).
  const liveCalls = [];
  const records = tracks.map((track) => (typeof track === 'string' ? { name: track } : { ...track }));
  for (const record of records) {
    record.type ??= 'audio';
    record.isFoldable ??= false;
    record.foldState ??= 0;
    record.groupTrack ??= null;
    record.foldWritable ??= true;
    // PFR: the track's launch state, as Live reports it. -1 = nothing fired,
    // -2 = a Stop Button fired; an unquantized stop_all_clips clears both.
    record.playingSlotIndex ??= -1;
    record.firedSlotIndex ??= -1;
    record.stopAllClipsCalls ??= 0;
    // 2026-09-19: the track's clip slots as Live reports them - `slots` is a
    // list of `{ isTriggered, hasClip, isRecording, isPlaying }` records; an
    // unquantized stop_all_clips clears every trigger (unless `stopClears`
    // is false). A record fired into an empty slot shows ONLY here.
    record.slots = (record.slots ?? []).map((slot) => ({
      isTriggered: false, hasClip: false, isRecording: false, isPlaying: false, ...slot,
    }));
    record.volume ??= 0.85;
    record.panning ??= 0;
    record.sends = [...(record.sends ?? returns.map(() => 0))];
    // S2b: the track's device chain as Live reports it.
    record.devices = (record.devices ?? []).map((device) => ({
      parameters: [],
      variations: [],
      mappedMacros: [],
      selectedVariationIndex: -1,
      selectedVariationWritable: true,
      selector: { value: 0, min: 0, max: 127 },
      selectorWritable: true,
      classDisplayName: device.name,
      className: device.name,
      ...device,
      // S2R walk fix: a chain is a name and a mute (0/1), as Live holds them.
      // 2026-09-25: and, on a Drum Rack, the note it receives (DrumChain.in_note);
      // by default each pad its own, from C1, as in a kit.
      chains: (device.chains ?? []).map((chain, index) => (typeof chain === 'string'
        ? { name: chain, mute: 0, muteWritable: true, inNote: 36 + index }
        : { mute: 0, muteWritable: true, inNote: 36 + index, ...chain })),
    }));
  }
  const stockDevice = (name) => (name === 'Instrument Rack'
    ? {
        name, className: 'InstrumentGroupDevice', classDisplayName: name,
        parameters: [], chains: [], selector: { value: 0, min: 0, max: 127 }, selectorWritable: true,
      }
    : {
        name, className: name, classDisplayName: name, parameters: [],
        chains: [], selector: null, selectorWritable: true,
      });
  // PFR: the Song's transport as a test shapes it (play read-back tests).
  const song = {
    isPlaying: () => false,
    isCountingIn: () => false,
    // Series CY3: Song.stop_all_clips(0), the Set-wide unquantized stop.
    stopAllClipsCalls: 0,
    // S2d: the Song's scale as Live holds it. `scaleNames` is the list Live
    // accepts (null = anything); a name outside it is kept unchanged, which
    // is how Live rejects one. T7: scale_mode is written with a key and read
    // back; `scaleModeWritable: false` makes the write silently fail.
    rootNote: scale.rootNote ?? 0,
    scaleName: scale.scaleName ?? 'Major',
    scaleMode: scale.scaleMode ?? false,
    scaleNames: scale.scaleNames ?? null,
    scaleModeWritable: scale.scaleModeWritable ?? true,
    scaleModeWrites: 0,
    // Take traces (2026-09-19): the Song's beat as a test moves it, for the
    // deferred hold's window loop and the diagnostics' `currentSongTime`.
    currentSongTime: 0,
    // Series CY4: the global launch quantization (4 = 1 bar, 7 = 1/4).
    clipTriggerQuantization: 4,
  };
  // S3c: the master track's mixer and the Set's return tracks.
  const master = { volume: mainVolume };
  const returnRecords = returns.map((name) => ({ name }));
  let nextId = 1;
  const trackIds = new Map(records.map((record, index) => [index, 100 + index]));
  // A mixer parameter path: the master volume, or a track's volume, panning
  // or one send. Null for any other path.
  const mixerByPath = (livePath) => {
    if (livePath === 'live_set master_track mixer_device volume') return { owner: master, key: 'volume' };
    const match = /^live_set tracks (\d+) mixer_device (volume|panning|sends (\d+))$/u.exec(livePath);
    const record = match ? records[Number(match[1])] : null;
    if (!record) return null;
    if (match[3] === undefined) return { owner: record, key: match[2] };
    const index = Number(match[3]);
    return index < record.sends.length ? { owner: record.sends, key: index } : null;
  };
  const returnByPath = (livePath) => {
    const match = /^live_set return_tracks (\d+)$/u.exec(livePath);
    return match ? returnRecords[Number(match[1])] ?? null : null;
  };
  const recordByPath = (livePath) => {
    const match = /^live_set tracks (\d+)$/u.exec(livePath);
    return match ? records[Number(match[1])] : null;
  };
  const slotByPath = (livePath) => {
    const match = /^live_set tracks (\d+) clip_slots (\d+)$/u.exec(livePath);
    if (!match) return null;
    return records[Number(match[1])]?.slots[Number(match[2])] ?? null;
  };
  // Series CY4: a slot's clip, present while the slot `hasClip`; `clip` on
  // the slot record carries `name`, `length`, `looping`.
  const clipByPath = (livePath) => {
    const match = /^(live_set tracks \d+ clip_slots \d+) clip$/u.exec(livePath);
    const slot = match ? slotByPath(match[1]) : null;
    return slot?.hasClip ? { name: '', length: 4, looping: true, ...slot.clip } : null;
  };
  // A device subtree path: the device, one of its chains, its chain selector
  // or one of its parameters. Null for any other path.
  const deviceByPath = (livePath) => {
    const match = /^live_set tracks (\d+) devices (\d+)(?: (chains|parameters) (\d+)| (chain_selector))?$/u
      .exec(livePath);
    if (!match) return null;
    const device = records[Number(match[1])]?.devices[Number(match[2])];
    if (!device) return null;
    if (match[5]) return device.selector ? { device, selector: device.selector } : null;
    if (match[3] === 'chains') {
      const chain = device.chains[Number(match[4])];
      return chain === undefined ? null : { device, chain };
    }
    if (match[3] === 'parameters') {
      const parameter = device.parameters[Number(match[4])];
      return parameter ? { device, parameter } : null;
    }
    return { device };
  };
  class LiveAPI {
    constructor(callback, livePath) {
      this.callback = callback;
      this.path = livePath;
      const record = recordByPath(livePath);
      const deviceNode = deviceByPath(livePath);
      const mixerNode = mixerByPath(livePath);
      this.valid = livePath !== 'invalid'
        && !(livePath.startsWith('live_set tracks') && !record && !deviceNode && !mixerNode
          && !slotByPath(livePath) && !clipByPath(livePath)
          && !/^live_set tracks \d+ mixer_device$/u.test(livePath))
        && !(livePath.startsWith('live_set return_tracks') && !returnByPath(livePath))
        && !(livePath.startsWith('live_set master_track') && !mixerNode
          && livePath !== 'live_set master_track' && livePath !== 'live_set master_track mixer_device');
      const index = records.indexOf(record);
      this.id = !this.valid ? 0 : record ? trackIds.get(index) : nextId++;
      this.property = '';
      objects.push(this);
    }

    // What Max reports as the object's current canonical path: a track that
    // moved reads back with its new index. The stub follows `movedTo` when a
    // test sets it on the record.
    get unquotedpath() {
      const record = recordByPath(this.path);
      if (record?.movedTo !== undefined) return `live_set tracks ${record.movedTo}`;
      return this.path;
    }

    get(property) {
      liveCalls.push({ op: 'get', path: this.path, property });
      const clipNode = clipByPath(this.path);
      if (clipNode) {
        if (property === 'name') return [clipNode.name];
        if (property === 'length') return [clipNode.length];
        if (property === 'looping') return [clipNode.looping ? 1 : 0];
        return [0];
      }
      const mixerNode = mixerByPath(this.path);
      if (mixerNode) {
        if (property === 'value') return [mixerNode.owner[mixerNode.key]];
        if (property === 'name') return [String(mixerNode.key)];
        return [0];
      }
      const returnRecord = returnByPath(this.path);
      // Live reads a return's name back with its letter: `C-<name>` (S3c boot 1).
      if (returnRecord) {
        const letter = String.fromCharCode(65 + returnRecords.indexOf(returnRecord));
        return property === 'name' ? [`${letter}-${returnRecord.name}`] : [0];
      }
      const record = recordByPath(this.path);
      const deviceNode = deviceByPath(this.path);
      if (deviceNode) {
        if (deviceNode.selector) {
          if (property === 'value') return [deviceNode.selector.value];
          if (property === 'min') return [deviceNode.selector.min];
          if (property === 'max') return [deviceNode.selector.max];
          if (property === 'name') return ['Chain Selector'];
        } else if (deviceNode.chain !== undefined) {
          if (property === 'name') return [deviceNode.chain.name];
          if (property === 'mute') return [deviceNode.chain.mute];
          if (property === 'in_note') return [deviceNode.chain.inNote];
        } else if (deviceNode.parameter) {
          if (property === 'name') return [deviceNode.parameter.name];
          if (property === 'original_name') return [deviceNode.parameter.originalName ?? deviceNode.parameter.name];
          if (property === 'value') return [deviceNode.parameter.value ?? 0];
        } else {
          if (property === 'name') return [deviceNode.device.name];
          if (property === 'class_name') return [deviceNode.device.className];
          if (property === 'class_display_name') return [deviceNode.device.classDisplayName];
          if (property === 'visible_macro_count') return [deviceNode.device.visibleMacroCount ?? 8];
          if (property === 'variation_count') return [deviceNode.device.variations?.length ?? 0];
          if (property === 'selected_variation_index') return [deviceNode.device.selectedVariationIndex ?? -1];
          if (property === 'has_macro_mappings') return [deviceNode.device.mappedMacros?.length ? 1 : 0];
        }
        return [0];
      }
      const slotNode = slotByPath(this.path);
      if (slotNode) {
        if (property === 'is_triggered') return [slotNode.isTriggered ? 1 : 0];
        if (property === 'has_clip') return [slotNode.hasClip ? 1 : 0];
        if (property === 'is_recording') return [slotNode.isRecording ? 1 : 0];
        if (property === 'is_playing') return [slotNode.isPlaying ? 1 : 0];
        if (property === 'has_stop_button') return [1];
        return [0];
      }
      if (property === 'tempo') return [tempo];
      if (property === 'file_path' && this.path === 'live_set') return [setFilePath];
      if (property === 'root_note') return [song.rootNote];
      if (property === 'scale_name') return [song.scaleName];
      if (property === 'scale_mode') return [song.scaleMode ? 1 : 0];
      if (property === 'is_playing') return [song.isPlaying() ? 1 : 0];
      if (property === 'is_counting_in') return [song.isCountingIn() ? 1 : 0];
      if (property === 'current_song_time') return [song.currentSongTime];
      if (property === 'clip_trigger_quantization') return [song.clipTriggerQuantization];
      if (record) {
        if (property === 'name') return [record.name];
        if (property === 'has_audio_input') return [record.type === 'audio' ? 1 : 0];
        if (property === 'has_midi_input') return [record.type === 'midi' ? 1 : 0];
        if (property === 'is_foldable') return [record.isFoldable ? 1 : 0];
        if (property === 'fold_state') return [record.foldState];
        if (property === 'playing_slot_index') return [record.playingSlotIndex];
        if (property === 'fired_slot_index') return [record.firedSlotIndex];
        if (property === 'input_routing_type') return [JSON.stringify({ input_routing_type: record.inputRouting ?? { display_name: 'No Input', identifier: 17 } })];
        if (property === 'input_routing_channel') return [JSON.stringify({ input_routing_channel: record.inputChannel ?? { identifier: 119 } })];
        if (property === 'available_input_routing_types') return [JSON.stringify({ available_input_routing_types: record.availableInputRoutings ?? [] })];
        if (property === 'available_input_routing_channels') return [JSON.stringify({ available_input_routing_channels: record.availableInputChannels ?? [] })];
        if (property === 'output_routing_type') return [JSON.stringify({ output_routing_type: record.outputRouting ?? { display_name: 'Master', identifier: 26 } })];
        if (property === 'group_track') {
          const groupIndex = records.findIndex(({ name }) => name === record.groupTrack);
          return ['id', groupIndex >= 0 ? trackIds.get(groupIndex) : 0];
        }
      }
      if (property === 'signature_numerator' || property === 'signature_denominator') return [4];
      return [0];
    }

    set(property, value) {
      liveCalls.push({ op: 'set', path: this.path, property });
      const mixerNode = mixerByPath(this.path);
      if (mixerNode && property === 'value') mixerNode.owner[mixerNode.key] = Number(value);
      const returnRecord = returnByPath(this.path);
      if (returnRecord && property === 'name') returnRecord.name = String(value);
      if (this.path === 'live_set') {
        if (property === 'clip_trigger_quantization') song.clipTriggerQuantization = Number(value);
        if (property === 'root_note') song.rootNote = Number(value);
        if (property === 'scale_name' && (!song.scaleNames || song.scaleNames.includes(String(value)))) {
          song.scaleName = String(value);
        }
        if (property === 'scale_mode') {
          song.scaleModeWrites += 1;
          if (song.scaleModeWritable !== false) song.scaleMode = Boolean(Number(value));
        }
      }
      const record = recordByPath(this.path);
      if (record && property === 'fold_state' && record.foldWritable) record.foldState = Number(value);
      const deviceNode = deviceByPath(this.path);
      if (deviceNode?.selector && property === 'value' && deviceNode.device.selectorWritable) {
        deviceNode.selector.value = Number(value);
      }
      if (deviceNode?.chain && property === 'mute' && deviceNode.chain.muteWritable) {
        deviceNode.chain.mute = Number(value) ? 1 : 0;
      }
      if (deviceNode?.parameter && property === 'value') deviceNode.parameter.value = Number(value);
      if (deviceNode && !deviceNode.parameter && !deviceNode.chain && !deviceNode.selector
        && property === 'selected_variation_index' && deviceNode.device.selectedVariationWritable) {
        deviceNode.device.selectedVariationIndex = Number(value);
      }
    }

    getcount(children) {
      liveCalls.push({ op: 'getcount', path: this.path, property: children });
      if (children === 'tracks') return records.length;
      if (children === 'return_tracks' && this.path === 'live_set') return returnRecords.length;
      const mixerTrack = /^live_set tracks (\d+) mixer_device$/u.exec(this.path);
      if (mixerTrack && children === 'sends') return records[Number(mixerTrack[1])]?.sends.length ?? 0;
      const record = recordByPath(this.path);
      if (record && children === 'devices') return record.devices.length;
      if (record && children === 'clip_slots') return record.slots.length;
      const deviceNode = deviceByPath(this.path);
      if (deviceNode && !deviceNode.chain && !deviceNode.selector && !deviceNode.parameter) {
        if (children === 'chains') return deviceNode.device.chains.length;
        if (children === 'parameters') return deviceNode.device.parameters.length;
      }
      return 0;
    }

    call(method, argument) {
      liveCalls.push({ op: 'call', path: this.path, property: method });
      if (!MODELED_CALLS.has(method)) unmodeledCalls.push({ path: this.path, method });
      // Series CY4: a fire queues the slot as Live shows it - a clip (or a
      // record into an empty slot) triggers the slot and names it fired; a
      // Stop Button (an empty slot fired without a record length) fires -2.
      const firedSlot = method === 'fire' ? slotByPath(this.path) : null;
      if (firedSlot) {
        const [, trackIndex, slotIndex] = /^live_set tracks (\d+) clip_slots (\d+)$/u.exec(this.path);
        const track = records[Number(trackIndex)];
        if (firedSlot.hasClip || argument !== undefined) {
          firedSlot.isTriggered = true;
          if (firedSlot.hasClip) track.firedSlotIndex = Number(slotIndex);
        } else {
          track.firedSlotIndex = -2;
        }
      }
      // S3c: a new return is appended, named as Live names it, and every
      // track gains a send for it; deleting one removes that send too.
      if (this.path === 'live_set' && method === 'create_return_track') {
        returnRecords.push({ name: 'Return' });
        for (const track of records) track.sends.push(0);
      }
      if (this.path === 'live_set' && method === 'delete_return_track') {
        const index = Number(argument);
        returnRecords.splice(index, 1);
        for (const track of records) track.sends.splice(index, 1);
      }
      // K2: a recall writes the selected variation's values into the MAPPED
      // macros only (bridge probe, 2026-09-15).
      const recallNode = deviceByPath(this.path);
      if (recallNode && !recallNode.parameter && !recallNode.chain && !recallNode.selector
        && method === 'recall_selected_variation') {
        const { device } = recallNode;
        const values = device.variations[device.selectedVariationIndex];
        for (const parameter of device.parameters) {
          const macro = /^Macro (\d+)$/u.exec(parameter.originalName ?? '');
          const index = macro ? Number(macro[1]) - 1 : -1;
          if (values && device.mappedMacros.includes(index)) parameter.value = values[index];
        }
      }
      // Series CY3: the Song-level stop clears every track the way the
      // Track-level one clears its own (unless that track's `stopClears` is
      // false).
      if (this.path === 'live_set' && method === 'stop_all_clips') {
        song.stopAllClipsCalls += 1;
        for (const track of records) {
          if (track.stopClears === false) continue;
          track.playingSlotIndex = -1;
          track.firedSlotIndex = -2;
          for (const slot of track.slots) slot.isTriggered = false;
        }
      }
      const record = recordByPath(this.path);
      if (record && method === 'insert_device') record.devices.push(stockDevice(String(argument)));
      if (record && method === 'stop_all_clips') {
        record.stopAllClipsCalls += 1;
        if (record.stopClears !== false) {
          record.playingSlotIndex = -1;
          record.firedSlotIndex = -2;
          for (const slot of record.slots) slot.isTriggered = false;
        }
      }
    }
  }
  class Task {
    constructor(callback) { this.callback = callback; }

    schedule(milliseconds) {
      if (realTimers) setTimeout(() => this.callback(), Math.max(0, Number(milliseconds) || 0));
      else queueMicrotask(() => this.callback());
    }

    cancel() {}

    freepeer() {}
  }
  const host = {};
  const context = vm.createContext({
    LiveAPI,
    Task,
    outlet: (index, ...values) => outlets.push(values),
  });
  const source = await readFile(BRIDGE_FILE, 'utf8');
  new vm.Script(`(function () {\n${source}\n})`, { filename: 'spike-v8.js' })
    .runInContext(context)
    .call(host);
  let sequence = 0;
  const command = async (method, args = []) => {
    sequence += 1;
    const requestId = String(sequence);
    host.adapter_command(requestId, encodeURIComponent(JSON.stringify({ method, args })));
    await flush();
    const result = outlets.find(([kind, id]) => kind === 'adapter_result' && id === requestId);
    assert.ok(result, `no adapter_result for ${method}`);
    return JSON.parse(decodeURIComponent(result[2]));
  };
  const alive = () => objects.filter(({ id }) => id !== 0).length;
  return {
    host, outlets, objects, records, song, master, returns: returnRecords, command, alive, unmodeledCalls,
    liveCalls,
  };
}
