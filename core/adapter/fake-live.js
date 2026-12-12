import { AdapterError, assertLiveAdapter } from './adapter.js';
import { PITCH_CLASSES, isLiveScaleName, pitchClassName, rootNoteIndex } from '../model/key.js';
import { meterGridAtBeat, nextBarBeat } from './meter-grid.js';
import { MIDI_CAPTURE_CHANNELS, NO_INPUT_ROUTING } from '../setup/source-routing.js';

const EPSILON = 1e-9;

function slotState({ hasStopButton = true } = {}) {
  return {
    name: '',
    hasClip: false,
    hasStopButton,
    isRecording: false,
    isPlaying: false,
    isTriggered: false,
    lengthBeats: 0,
    filePath: '',
    // Series TV: a MIDI clip's notes, the shape the bridge reads them in.
    notes: [],
  };
}

function copySlot(slot) {
  const { notes, ...fields } = slot;
  return { ...fields };
}

// Series TV: a note as the bridge's get_notes_extended read reports it, with
// `start` in beats from the clip's start.
function copyNote(note) {
  return {
    pitch: note.pitch,
    start: note.start,
    duration: note.duration,
    velocity: note.velocity,
    mute: note.mute,
  };
}

// Bridge parity (spike-v8 addMidiNotes): the insertion shape is `startTime`;
// the read-back shape is `start`. Both are accepted here so core code that
// hands read-back notes straight to a build is not refused by the Fake.
function normalizeNote(note, index, context) {
  const pitch = Number(note?.pitch);
  const start = Number(note?.startTime ?? note?.start);
  const duration = Number(note?.duration);
  const velocity = note?.velocity === undefined ? 100 : Number(note.velocity);
  if (
    !Number.isInteger(pitch) || pitch < 0 || pitch > 127
    || !Number.isFinite(start) || start < 0
    || !Number.isFinite(duration) || duration <= 0
    || !Number.isFinite(velocity) || velocity < 0 || velocity > 127
  ) {
    throw new AdapterError('clip.note', 'MIDI note values are invalid', { ...context, index });
  }
  return { pitch, start, duration, velocity, mute: note?.mute === true || note?.mute === 1 };
}

function copyTrack(track) {
  return {
    name: track.name,
    type: track.type,
    armed: track.armed,
    thru: track.thru,
    monitoringState: track.monitoringState,
    inputRouting: track.inputRouting,
  };
}

function variationFields(variations, mappedMacros) {
  return {
    variations: variations.map((values) => [...values]),
    mappedMacros: [...mappedMacros],
    selectedVariationIndex: -1,
  };
}

// Bridge parity (spike-v8 drumRackIsKit, 2026-09-25): a Drum Rack is a
// chooser only when a pad receives All Notes; otherwise it is a kit and its
// pads are not chains to choose.
function drumRackIsKit(device) {
  return (device.inNotes ?? []).every((note) => Number.isInteger(note) && note >= 0 && note <= 127);
}

function choosableChains(device) {
  return device.className === 'DrumGroupDevice' && drumRackIsKit(device) ? [] : [...device.chains];
}

function copyDevice(device) {
  return {
    ...device,
    parameters: device.parameters.map((parameter) => ({ ...parameter })),
    ...(device.chains ? { chains: [...device.chains] } : {}),
    ...(device.inNotes ? { inNotes: [...device.inNotes] } : {}),
    ...(device.chainMutes ? { chainMutes: [...device.chainMutes] } : {}),
    ...(device.zones ? { zones: device.zones.map((zone) => [...zone]) } : {}),
    ...(device.selector ? { selector: { ...device.selector } } : {}),
  };
}

// S2R walk fix: the one non-ARR track a Rack write may land on — the canonical
// Set's fixture `Rack Host`, whose two chains are what the conformance suite
// selects between. Bridge parity (spike-v8 RACK_FIXTURE_HOST).
export const RACK_FIXTURE_HOST = 'Rack Host';
// K2: the one non-ARR track a variation recall may land on — the canonical
// Set's copy of the Drum Machine Selector Kit. Bridge parity (spike-v8
// KIT_FIXTURE_HOST).
export const KIT_FIXTURE_HOST = 'Kit Host';
// Bridge parity (spike-v8 RACK_CLASSES, widened 2026-09-20): the chain walk
// and the variation read take the first device of EITHER class, so a Drum
// Rack of kits is a chooser here as it is in Live, and the two lookups cannot
// pick different devices off one track.
const RACK_CLASSES = new Set(['InstrumentGroupDevice', 'DrumGroupDevice']);

// Bridge parity (spike-v8 requireArrangerName): a controlled write lands only
// on a track the Arranger owns.
function requireArrangerName(name) {
  if (typeof name !== 'string' || !name.startsWith('ARR-')) {
    throw new AdapterError('track.name', 'controlled track names must begin ARR-', { name });
  }
  return name;
}

function copyParam(param) {
  return {
    target: param.target,
    value: param.value,
    min: param.min,
    max: param.max,
    display: param.display,
  };
}

// The public calls that edit the Set. Transport, launches, reads and
// observation are not. PF2 counted these as undo entries; T2 (2026-09-10)
// dropped the undo model with the undo steps Live 12.4.5 does not have, and
// kept the count: "a reuse prepare edits nothing" is still worth asserting.
const FAKE_LIVE_MUTATIONS = Object.freeze([
  'createTrack',
  'ensureSceneCount',
  'configureTrack',
  'deleteTrackByName',
  'arm',
  'setThru',
  'setMonitor',
  'setInputGate',
  'setParam',
  'setDeviceOn',
  'ensureStockDevice',
  'setRackChain',
  'createReturnTrack',
  'deleteReturnTrackByName',
  'createAssetSlot',
  'setTempo',
  'setTimeSignature',
  'setSetScale',
  'deleteClip',
  'setClipName',
  'setSlotStopButton',
  'createMidiClip',
  'addMidiNotes',
  'buildTransposedClips',
]);

export class FakeLive {
  constructor({
    tempo = 120,
    sigNum = 4,
    sigDen = 4,
    directMonitoring = true,
    bulkTrackVolume = false,
    numericReadback = 'exact',
    topology = 'flat',
    // T2: the MIDI input routings Live enumerates on a MIDI track. Null keeps
    // the Fake's old silence (no list at all); the conformance fixtures pass
    // Live's baseline so the capture-route loop has something to exercise.
    midiInputRoutings = null,
    // K3: the open Set's file path; '' is a Set never saved.
    setFilePath = '',
  } = {}) {
    this.setFilePath = setFilePath;
    if (!(tempo > 0) || !Number.isInteger(sigNum) || !Number.isInteger(sigDen)) {
      throw new AdapterError('transport.config', 'invalid FakeLive transport configuration');
    }
    if (!['exact', 'float32'].includes(numericReadback)) {
      throw new AdapterError('adapter.numeric_readback', 'numeric read-back mode must be exact or float32');
    }
    this.transport = {
      isPlaying: false,
      tempo,
      sigNum,
      sigDen,
      beats: 0,
    };
    this.metronome = false;
    // S2d: the Set's scale as Live holds it — root_note (0–11, 0 = C),
    // scale_name, and the control bar's Scale toggle, untouched by a write.
    this.scale = { rootNote: 0, scale: 'Major', scaleMode: false };
    this.tracks = new Map();
    // S3c: Live's master mixer volume and the Set's return tracks, in order.
    this.mainVolume = 0.85;
    this.returnTracks = [];
    this.params = new Map();
    this.devices = new Map();
    this.assetSlots = new Map();
    this.capabilities = Object.freeze({
      directMonitoring,
      inputGating: true,
      bulkTrackVolume,
    });
    this.numericReadbackMode = numericReadback;
    this.midiInputRoutings = midiInputRoutings ? [...midiInputRoutings] : null;
    this.topology = Object.freeze({ mode: topology, groupsSupported: false });
    this.pending = [];
    this.stopWitnesses = [];
    this.stopAllClipsCalls = [];
    this.sequence = 0;
    this.sceneCount = 1;
    this.transportListeners = new Set();
    this.barListeners = new Set();
    this.assetInventoryListeners = new Set();
    this.timeline = [];
    // Series OD: Live's session record, the overdub switch (see
    // setSessionRecord). Off until the engine throws it.
    this.sessionRecord = false;
    // Set when an off is held to a bar line by a fresh take (sessionRecordAtBar).
    this.sessionRecordOffAt = null;
    // Each public mutation counts once: a nested call inside another mutation
    // (createResamplingTrack -> createAudioTrack -> createTrack) is one edit.
    this.edits = [];
    this.mutationDepth = 0;
    for (const method of FAKE_LIVE_MUTATIONS) {
      const original = this[method].bind(this);
      this[method] = (...args) => {
        const top = this.mutationDepth === 0;
        this.mutationDepth += 1;
        let pending;
        try {
          pending = original(...args);
        } finally {
          this.mutationDepth -= 1;
        }
        return Promise.resolve(pending).then((result) => {
          if (top) this.recordMutation(method);
          return result;
        });
      };
    }
    assertLiveAdapter(this);
  }

  recordMutation(kind) {
    this.edits.push(kind);
  }

  /** Fake-only: how many edits the Set has taken. */
  editCount() {
    return this.edits.length;
  }

  get barLengthBeats() {
    return this.transport.sigNum * 4 / this.transport.sigDen;
  }

  numericReadback(value) {
    return this.numericReadbackMode === 'float32' && Number.isFinite(value)
      ? Math.fround(value)
      : value;
  }

  transportReadback() {
    return {
      ...this.transport,
      tempo: this.numericReadback(this.transport.tempo),
      ...meterGridAtBeat(
        this.transport.beats,
        this.transport.sigNum,
        this.transport.sigDen,
      ),
    };
  }

  async getTransport() {
    return this.transportReadback();
  }

  async getMetronome() {
    return this.metronome;
  }

  async setMetronome(enabled) {
    if (typeof enabled !== 'boolean') {
      throw new AdapterError('metronome.enabled', 'metronome enabled value must be boolean');
    }
    this.metronome = enabled;
    this.timeline.push({ beat: this.transport.beats, kind: 'metronome', enabled });
    return this.getMetronome();
  }

  track(name) {
    const track = this.tracks.get(name);
    if (!track) throw new AdapterError('track.missing', `track does not exist: ${name}`, { track: name });
    return track;
  }

  slot(trackName, slotIndex) {
    if (!Number.isInteger(slotIndex) || slotIndex < 0) {
      throw new AdapterError('slot.index', 'slot index must be a non-negative integer', { slot: slotIndex });
    }
    const track = this.track(trackName);
    if (!track.slots.has(slotIndex)) track.slots.set(slotIndex, slotState());
    return track.slots.get(slotIndex);
  }

  async createTrack(name, type, { index = -1 } = {}) {
    if (typeof name !== 'string' || name.length === 0) {
      throw new AdapterError('track.name', 'track name must be non-empty');
    }
    if (this.tracks.has(name)) {
      throw new AdapterError('track.duplicate', `track already exists: ${name}`, { track: name });
    }
    const existing = [...this.tracks.values()];
    if (!Number.isInteger(index) || index < -1 || index > existing.length) {
      throw new AdapterError('track.index', 'track insertion index is outside Live tracks', {
        track: name, index, trackCount: existing.length,
      });
    }
    // T2 (Live proof pending at the semantics gate): a track created at an
    // index lands before the track there and joins that track's group — the
    // way the conformance suite puts a disposable ARR- member into the
    // canonical Set's folded group.
    const displaced = index === -1 ? null : existing[index];
    this.tracks.set(name, {
      name,
      type,
      armed: false,
      thru: false,
      monitoringState: 'off',
      inputRouting: '',
      inputSubRouting: '',
      outputRouting: 'Main',
      muted: true,
      isFrozen: false,
      canBeArmed: true,
      devices: [],
      slots: new Map(),
      // PF5: group membership and fold state, as Live reports them.
      isFoldable: false,
      foldState: 0,
      groupTrack: displaced?.groupTrack ?? null,
    });
    if (displaced) {
      const created = this.tracks.get(name);
      this.tracks = new Map([
        ...existing.slice(0, index).map((track) => [track.name, track]),
        [name, created],
        ...existing.slice(index).map((track) => [track.name, track]),
      ]);
    }
    this.timeline.push({ beat: this.transport.beats, kind: 'trackCreated', track: name, type });
    return copyTrack(this.track(name));
  }

  async createAudioTrack(name) {
    return this.createTrack(name, 'audio');
  }

  // Bridge parity (spike-v8 insertAudioTrack): an audio track at a Live index.
  async insertAudioTrack(name, index) {
    return this.createTrack(name, 'audio', { index });
  }

  async createMidiTrack(name) {
    return this.createTrack(name, 'midi');
  }

  async ensureSceneCount(count) {
    if (!Number.isInteger(count) || count < 1) {
      throw new AdapterError('scene.count', 'scene count must be a positive integer');
    }
    this.sceneCount = Math.max(this.sceneCount, count);
    return this.sceneCount;
  }

  async configureTrack(name, {
    inputRouting,
    inputSubRouting,
    outputRouting,
    monitorState,
    muted,
    volume,
  } = {}) {
    const track = this.track(name);
    if (inputRouting !== undefined) {
      if (typeof inputRouting !== 'string' || inputRouting.length === 0) {
        throw new AdapterError('routing.input', 'input routing must be a non-empty string', { track: name });
      }
      track.inputRouting = inputRouting;
    }
    if (inputSubRouting !== undefined) {
      if (typeof inputSubRouting !== 'string' || inputSubRouting.length === 0) {
        throw new AdapterError('routing.input_sub', 'input sub-routing must be a non-empty string', {
          track: name,
        });
      }
      track.inputSubRouting = inputSubRouting;
    }
    if (outputRouting !== undefined) {
      if (typeof outputRouting !== 'string' || outputRouting.length === 0) {
        throw new AdapterError('routing.output', 'output routing must be a non-empty string', { track: name });
      }
      track.outputRouting = outputRouting;
    }
    if (muted !== undefined) {
      if (typeof muted !== 'boolean') {
        throw new AdapterError('track.mute', 'muted must be boolean', { track: name });
      }
      track.muted = muted;
    }
    if (monitorState !== undefined) await this.setMonitor(name, monitorState);
    let volumeReadback;
    if (volume !== undefined) volumeReadback = await this.setParam(`${name}/Volume`, volume);
    const descriptor = await this.inspectTrack(name);
    return volume === undefined ? descriptor : { ...descriptor, volume: volumeReadback };
  }

  async inspectTrack(name) {
    const track = this.track(name);
    const tracks = [...this.tracks.values()];
    return {
      ...copyTrack(track),
      index: tracks.indexOf(track),
      canBeArmed: track.canBeArmed,
      isFrozen: track.isFrozen,
      muted: track.muted,
      inputSubRouting: track.inputSubRouting,
      outputRouting: track.outputRouting,
      ...(track.type === 'midi' && this.midiInputRoutings
        ? {
          availableInputRoutings: [...this.midiInputRoutings],
          // Live lists channels only for the input the track holds now.
          availableInputSubRoutings: track.inputRouting && track.inputRouting !== NO_INPUT_ROUTING
            ? [...MIDI_CAPTURE_CHANNELS]
            : [],
        }
        : {}),
      devices: track.devices.map(copyDevice),
      clipSlots: [...track.slots.entries()]
        .sort(([left], [right]) => left - right)
        .map(([index, slot]) => ({ index, ...copySlot(slot) })),
    };
  }

  // T5 (2026-09-10): bridge parity for the bulk paths production takes. The
  // Fake used to implement neither, so every offline test of provisioning and
  // of a Song transition ran the per-track fallback Live never runs.
  //
  // spike-v8 provisionTracks: every missing track is created before any is
  // configured (Rig tracks route to peers in the same request), then each is
  // configured, armed and its Stop rows read; one result per spec.
  async provisionTracks(specs) {
    if (!Array.isArray(specs)) {
      throw new AdapterError('provision.specs', 'bulk provisioning requires a track specification array');
    }
    const names = new Set();
    for (const spec of specs) {
      if (!spec || typeof spec !== 'object') {
        throw new AdapterError('provision.spec', 'bulk provisioning track specification is invalid');
      }
      if (spec.type !== 'audio' && spec.type !== 'midi') {
        throw new AdapterError('track.type', 'provisioned track type must be audio or midi', {
          track: spec.name, type: spec.type,
        });
      }
      if (names.has(spec.name)) {
        throw new AdapterError('track.duplicate', `bulk provisioning name is repeated: ${spec.name}`, {
          track: spec.name,
        });
      }
      names.add(spec.name);
      const existing = this.tracks.get(spec.name);
      if (existing && existing.type !== spec.type) {
        throw new AdapterError('track.type', 'existing provisioned track has the wrong type', {
          track: spec.name, expected: spec.type, actual: existing.type,
        });
      }
    }
    const created = new Set();
    for (const spec of specs) {
      if (this.tracks.has(spec.name)) continue;
      await this.createTrack(spec.name, spec.type);
      created.add(spec.name);
    }
    const results = [];
    for (const spec of specs) {
      const configured = await this.configureTrack(spec.name, {
        ...(spec.inputRouting === undefined ? {} : { inputRouting: spec.inputRouting }),
        ...(spec.inputSubRouting === undefined ? {} : { inputSubRouting: spec.inputSubRouting }),
        ...(spec.outputRouting === undefined ? {} : { outputRouting: spec.outputRouting }),
        monitorState: spec.monitorState,
        muted: spec.muted,
      });
      const armed = await this.arm(spec.name, Boolean(spec.armed));
      const stopSlots = spec.stopSlots ?? (spec.stopSlot === undefined ? [] : [spec.stopSlot]);
      const slots = [];
      for (const stopSlot of stopSlots) slots.push(await this.getSlot(spec.name, stopSlot));
      results.push({
        created: created.has(spec.name),
        track: { ...configured, armed },
        slots,
        ...(slots.length === 1 ? { slot: slots[0] } : {}),
        ...(spec.thru === undefined ? {} : { thru: !configured.muted }),
      });
    }
    return results;
  }

  // spike-v8 configureTracks: the compact read-back, carrying only what was
  // requested (and `thru` as not-muted when a mute was written).
  async configureTracks(specs) {
    if (!Array.isArray(specs)) {
      throw new AdapterError('track.configurations', 'bulk track configuration requires an array');
    }
    const names = new Set();
    const readbacks = [];
    for (const spec of specs) {
      if (!spec || typeof spec !== 'object') {
        throw new AdapterError('track.configuration', 'bulk track configuration is invalid');
      }
      if (names.has(spec.name)) {
        throw new AdapterError('track.duplicate', `bulk track configuration repeats: ${spec.name}`, {
          track: spec.name,
        });
      }
      names.add(spec.name);
      const { name, ...requested } = spec;
      const full = await this.configureTrack(name, requested);
      const compact = { name };
      if (requested.inputRouting !== undefined) compact.inputRouting = full.inputRouting;
      if (requested.inputSubRouting !== undefined) compact.inputSubRouting = full.inputSubRouting;
      if (requested.outputRouting !== undefined) compact.outputRouting = full.outputRouting;
      if (requested.monitorState !== undefined) compact.monitoringState = full.monitoringState;
      if (requested.muted !== undefined) {
        compact.muted = full.muted;
        compact.thru = !full.muted;
      }
      if (requested.volume !== undefined) compact.volume = full.volume;
      readbacks.push(compact);
    }
    return readbacks;
  }

  // Bridge parity (spike-v8 inspectTracks): the bulk read the Source refresh
  // and preflight use. Routing lists are opt-in there, and here.
  async inspectTracks(names, { routings = false, variations = false } = {}) {
    if (!Array.isArray(names)) {
      throw new AdapterError('track.requests', 'bulk track read-back requires an array');
    }
    const descriptors = [];
    for (const name of names) {
      const descriptor = await this.inspectTrack(name);
      if (!routings) {
        delete descriptor.availableInputRoutings;
        delete descriptor.availableInputSubRoutings;
      }
      // K5: bridge parity (spike-v8 variationSummary).
      if (variations) {
        const rack = this.track(name).devices.some(({ className }) => RACK_CLASSES.has(className))
          ? await this.rackVariations(name)
          : null;
        const [first] = this.track(name).devices;
        descriptor.firstDevice = first ? { name: first.name, className: first.className } : null;
        descriptor.variations = rack && {
          device: rack.device,
          variationCount: rack.variationCount,
          selectedVariationIndex: rack.selectedVariationIndex,
          hasMacroMappings: rack.hasMacroMappings,
        };
      }
      descriptors.push(descriptor);
    }
    return descriptors;
  }

  defineDevice(trackName, {
    name,
    className = name,
    parameters = [],
  }) {
    if (typeof name !== 'string' || name.length === 0) {
      throw new AdapterError('device.name', 'device name must be non-empty');
    }
    const track = this.track(trackName);
    const descriptor = {
      name,
      className,
      parameters: parameters.map((parameter) => ({
        name: parameter.name ?? parameter.originalName,
        originalName: parameter.originalName ?? parameter.name,
        value: parameter.value,
      })),
    };
    track.devices.push(descriptor);
    return {
      ...descriptor,
      parameters: descriptor.parameters.map((parameter) => ({ ...parameter })),
    };
  }

  /**
   * Fake-only: an Instrument Rack on a track, as the bridge reads one
   * (spike-v8 rackChains): class `InstrumentGroupDevice`, its chains by name,
   * each chain's mute, and a chain selector at 0 over Live's 0..127 ruler.
   * `zones` is what the bridge cannot read: each chain's Chain Select zone as
   * `[min, max]`, Live's default `[0, 0]` (the maintainer's Racks, 2026-09-09). A chain
   * sounds only when it is unmuted AND its zone holds the selector — see
   * `audibleChains`, the Fake's ear. Writing the selector to a chain's index
   * (the S2b mechanism) therefore silences every chain but the first here,
   * as it did on the rig.
   */
  defineInstrumentRack(trackName, {
    name = 'Instrument Rack', chains = [], muted, zones,
    // S3c: a Rack's macros by their current names, all visible by default.
    macros = Array.from({ length: 8 }, (_, index) => `Macro ${index + 1}`),
    visibleMacroCount = macros.length,
    // K2: stored variations (one macro-value vector each) and the macro
    // indices a recall may move.
    variations = [], mappedMacros = [],
  } = {}) {
    if (!Array.isArray(chains) || chains.some((chain) => typeof chain !== 'string' || !chain)) {
      throw new AdapterError('rack.chains', 'rack chains must be non-empty strings');
    }
    const track = this.track(trackName);
    const descriptor = {
      name,
      className: 'InstrumentGroupDevice',
      classDisplayName: 'Instrument Rack',
      parameters: [],
      chains: [...chains],
      chainMutes: chains.map((_, index) => Boolean(muted?.[index])),
      zones: chains.map((_, index) => [...(zones?.[index] ?? [0, 0])]),
      selector: { value: 0, min: 0, max: 127 },
      macros: macros.map((macroName) => ({ name: macroName, value: 0 })),
      visibleMacroCount,
      ...variationFields(variations, mappedMacros),
    };
    track.devices.push(descriptor);
    return { ...descriptor, chains: [...descriptor.chains], selector: { ...descriptor.selector } };
  }

  /**
   * Fake-only (K2): a Drum Rack as the variation read sees one — class
   * `DrumGroupDevice`, its macros by name, stored variations as macro-value
   * vectors and the macros they are mapped to. Live recalls only mapped
   * macros (bridge probe, 2026-09-15).
   */
  defineDrumRack(trackName, {
    name = 'Drum Rack',
    macros = Array.from({ length: 16 }, (_, index) => `Macro ${index + 1}`),
    visibleMacroCount = macros.length,
    variations = [], mappedMacros = [],
    // 2026-09-20: a Drum Rack's branches are chains carrying `Chain.mute`, so
    // a Rack of whole kits is a chooser (the maintainer's rig). Chains are optional
    // because the K2 variation tests model a kit with none.
    chains = [], muted, zones,
    // 2026-09-25: the note each pad receives (DrumChain.in_note), each its own
    // from C1 by default, as in a kit. `allNotes` sets every pad to All Notes,
    // which is what makes a chooser (bridge parity: spike-v8 drumRackIsKit).
    allNotes = false,
    inNotes = chains.map((_, index) => (allNotes ? -1 : 36 + index)),
  } = {}) {
    if (!Array.isArray(chains) || chains.some((chain) => typeof chain !== 'string' || !chain)) {
      throw new AdapterError('rack.chains', 'rack chains must be non-empty strings');
    }
    const track = this.track(trackName);
    const descriptor = {
      name,
      className: 'DrumGroupDevice',
      classDisplayName: 'Drum Rack',
      parameters: [],
      chains: [...chains],
      inNotes: [...inNotes],
      chainMutes: chains.map((_, index) => Boolean(muted?.[index])),
      zones: chains.map((_, index) => [...(zones?.[index] ?? [0, 0])]),
      selector: { value: 0, min: 0, max: 127 },
      macros: macros.map((macroName) => ({ name: macroName, value: 0 })),
      visibleMacroCount,
      ...variationFields(variations, mappedMacros),
    };
    track.devices.push(descriptor);
    return copyDevice(descriptor);
  }

  variationRack(trackName) {
    const track = this.track(trackName);
    const index = track.devices.findIndex(({ className }) => RACK_CLASSES.has(className));
    if (index < 0) {
      throw new AdapterError('rack.missing', `track holds no Instrument or Drum Rack: ${trackName}`, {
        track: trackName,
        devices: track.devices.map(({ name, className }) => ({ name, className })),
      });
    }
    return { index, device: track.devices[index] };
  }

  async rackVariations(trackName) {
    const { index, device } = this.variationRack(trackName);
    return {
      track: trackName,
      device: { index, name: device.name, className: device.className },
      variationCount: device.variations.length,
      selectedVariationIndex: device.selectedVariationIndex,
      hasMacroMappings: device.mappedMacros.length > 0,
      macros: device.macros.slice(0, device.visibleMacroCount)
        .map(({ name, value }, macroIndex) => ({ index: macroIndex, name, value })),
    };
  }

  // Bridge parity (spike-v8 recallRackVariation): select, read back, recall
  // the mapped macros, read the macros.
  async recallRackVariation(trackName, index) {
    if (trackName !== KIT_FIXTURE_HOST) requireArrangerName(trackName);
    const { device } = this.variationRack(trackName);
    if (!Number.isInteger(index) || index < 0 || index >= device.variations.length) {
      throw new AdapterError('rack.variation_missing', `${trackName} has no variation ${index}`, {
        track: trackName, index, variationCount: device.variations.length,
      });
    }
    device.selectedVariationIndex = index;
    device.macros.forEach((macro, macroIndex) => {
      if (device.mappedMacros.includes(macroIndex)) macro.value = device.variations[index][macroIndex] ?? macro.value;
    });
    this.timeline.push({ beat: this.transport.beats, kind: 'rackVariation', track: trackName, index });
    return { index, ...await this.rackVariations(trackName) };
  }

  /**
   * Fake-only ear: the chains that would sound — unmuted, with the selector
   * inside their Chain Select zone. Real Live has no read for this; it is
   * what the rig walk's ear judged (G4 `soundPerSong`).
   */
  audibleChains(trackName) {
    const { device } = this.rack(trackName);
    const value = device.selector.value;
    return device.chains.filter((_, index) => (
      !device.chainMutes[index] && device.zones[index][0] <= value && value <= device.zones[index][1]
    ));
  }

  /**
   * Fake-only track-level ear (T5, 2026-09-10), beside `audibleChains`: the
   * tracks whose sound would reach the output. Real Live has no read for it;
   * the acceptance gate measures it by printing Main. Written from what Live
   * 12.4.5 printed (harness/live/rack-chain-probe.mjs): a track sounds only
   * unmuted; monitoring In sounds its INPUT — an input route that is not
   * `No Input`, through an instrument on a MIDI track — and silences its own
   * clips; any other monitoring sounds a playing clip. A MIDI track needs an
   * instrument either way. Routing is not judged: every Fake track outputs
   * somewhere audible unless a test says otherwise.
   */
  audibleTracks() {
    return [...this.tracks.values()].filter((track) => {
      if (track.muted || track.type === 'other') return false;
      if (track.type === 'midi' && track.devices.length === 0) return false;
      if (track.monitoringState === 'in') {
        return Boolean(track.inputRouting) && track.inputRouting !== NO_INPUT_ROUTING;
      }
      return [...track.slots.values()].some(({ isPlaying }) => isPlaying);
    }).map(({ name }) => name);
  }

  // Bridge parity (spike-v8 ensureStockDevice): insert a stock device by
  // its display name unless the track already holds one, and say which.
  async ensureStockDevice(trackName, deviceName) {
    requireArrangerName(trackName);
    if (typeof deviceName !== 'string' || !deviceName) {
      throw new AdapterError('device.name', 'stock device name must be non-empty', { track: trackName });
    }
    const track = this.track(trackName);
    const existing = track.devices.find((device) => (
      device.classDisplayName === deviceName || device.name === deviceName
    ));
    if (existing) return { ...copyDevice(existing), inserted: false };
    const inserted = deviceName === 'Instrument Rack'
      ? this.defineInstrumentRack(trackName)
      : this.defineDevice(trackName, { name: deviceName, className: deviceName });
    this.timeline.push({ beat: this.transport.beats, kind: 'deviceInserted', track: trackName, device: deviceName });
    return { classDisplayName: deviceName, ...inserted, inserted: true };
  }

  rack(trackName) {
    const track = this.track(trackName);
    const index = track.devices.findIndex(({ className }) => RACK_CLASSES.has(className));
    if (index < 0) {
      throw new AdapterError('rack.missing', `track holds no Instrument or Drum Rack: ${trackName}`, {
        track: trackName,
        devices: track.devices.map(({ name, className }) => ({ name, className })),
      });
    }
    return { index, device: track.devices[index] };
  }

  async rackChains(trackName) {
    const { index, device } = this.rack(trackName);
    const chains = choosableChains(device);
    return {
      track: trackName,
      device: { index, name: device.name, className: device.className },
      chains,
      chainStates: chains.map((name, chainIndex) => ({ name, muted: device.chainMutes[chainIndex] })),
      selector: { ...device.selector },
      ...(device.className === 'DrumGroupDevice' ? { kit: drumRackIsKit(device) } : {}),
    };
  }

  // Bridge parity (spike-v8 insertRackChain, T3): a named chain appended to an
  // ARR- track's Rack, optionally holding one stock device, unmuted, with
  // Live's default zone.
  async insertRackChain(trackName, chainName, deviceName) {
    requireArrangerName(trackName);
    if (typeof chainName !== 'string' || !chainName) {
      throw new AdapterError('rack.chain', 'a new chain needs a name', { track: trackName });
    }
    const { device } = this.rack(trackName);
    device.chains.push(chainName);
    device.chainMutes.push(false);
    device.zones.push([0, 0]);
    device.inNotes?.push(36 + device.inNotes.length);
    device.chainDevices ??= {};
    device.chainDevices[chainName] = deviceName ? [deviceName] : [];
    this.timeline.push({ beat: this.transport.beats, kind: 'rackChainInserted', track: trackName, chain: chainName });
    return { chain: chainName, devices: [...device.chainDevices[chainName]], ...await this.rackChains(trackName) };
  }

  // S2R walk fix (2026-09-09): a sound is the one chain left unmuted. Every
  // other chain is muted, each mute read back, and the selector is parked at
  // 0 where Live's default zones live — the S2b selector write reached every
  // chain at 0 and no chain anywhere else on the maintainer's Racks. `null` unmutes
  // every chain (a Rack left alone, and the conformance suite's restore).
  async setRackChain(trackName, chain) {
    if (trackName !== RACK_FIXTURE_HOST) requireArrangerName(trackName);
    const { device } = this.rack(trackName);
    if (chain !== null && typeof chain !== 'string') {
      throw new AdapterError('rack.chain', 'rack chain must be a chain name or null', {
        track: trackName,
        chain,
      });
    }
    const chains = choosableChains(device);
    const index = chain === null ? -1 : chains.indexOf(chain);
    if (chain !== null && index < 0) {
      throw new AdapterError('rack.chain_missing', `the Rack holds no chain named ${chain}`, {
        track: trackName,
        chain,
        chains,
      });
    }
    // A kit lists no chains, so its pads' mutes are never written.
    device.chainMutes = device.chains.map((_, chainIndex) => (
      chainIndex < chains.length ? chain !== null && chainIndex !== index : device.chainMutes[chainIndex]
    ));
    device.selector.value = 0;
    const muted = [...device.chainMutes];
    this.timeline.push({
      beat: this.transport.beats, kind: 'rackChain', track: trackName, chain, muted, selector: 0,
    });
    return {
      track: trackName,
      chain,
      chains,
      muted: muted.slice(0, chains.length),
      selector: device.selector.value,
    };
  }

  setTrackFrozen(name, frozen) {
    if (typeof frozen !== 'boolean') {
      throw new AdapterError('track.frozen', 'frozen state must be boolean');
    }
    this.track(name).isFrozen = frozen;
    return this.track(name).isFrozen;
  }

  async deleteTrackByName(name) {
    this.track(name);
    this.pending = this.pending.filter((pending) => pending.track !== name);
    this.tracks.delete(name);
    this.timeline.push({ beat: this.transport.beats, kind: 'trackDeleted', track: name });
    return !this.tracks.has(name);
  }

  async findTracks() {
    return [...this.tracks.values()].map(copyTrack);
  }

  async createResamplingTrack(name = 'ARR-Print') {
    const created = await this.createAudioTrack(name);
    const track = this.track(name);
    track.inputRouting = 'Resampling';
    // Parity with the frozen bridge (spike-v8 createResamplingTrack): a print
    // track is created silent and unmonitored — Live flips its finished
    // fixed-length record into looping playback, and an audible print track
    // replays the whole song over the master bus (the maintainer's F8R smoke).
    track.monitoringState = 'off';
    track.muted = true;
    this.timeline.push({ beat: this.transport.beats, kind: 'resamplingTrack', track: name });
    return { ...created, inputRouting: track.inputRouting, muted: track.muted };
  }

  async arm(name, armed) {
    if (typeof armed !== 'boolean') throw new AdapterError('track.arm', 'arm value must be boolean');
    if (!this.track(name).canBeArmed) {
      throw new AdapterError('track.unarmable', 'track cannot be armed', { track: name });
    }
    this.track(name).armed = armed;
    this.timeline.push({ beat: this.transport.beats, kind: 'arm', track: name, armed });
    return this.track(name).armed;
  }

  // Series OD (2026-09-30), modelled from the spike on Live 12.4.6: while
  // session record is on, every ARMED track whose slot plays is overdubbing
  // (reads `isRecording`), and takes what reaches its input. The feed is the
  // track its `inputRouting` names (the conformance block routes one in with
  // `Pre FX`): at the off, that track's playing clip's notes land in the
  // overdubbing clip at their positions folded onto its length — enough for
  // the same assertions to run here and on Live. The on/off is immediate.
  async getSessionRecord() {
    return this.sessionRecord;
  }

  // ODR walk two (2026-10-01): a track already recording its own clip (the
  // whole-song print) is no session-record hazard and is not reported, so
  // the window leaves its arm alone.
  async armedTracks() {
    return [...this.tracks.values()]
      .filter((track) => track.canBeArmed && track.armed
        && ![...track.slots.values()].some((slot) => slot.isRecording))
      .map(({ name }) => name);
  }

  // 2026-10-01 night, modelled from the spike and the maintainer's rig: under the
  // switch an armed track with no clip playing and MIDI arriving at its input
  // starts a FRESH clip at the next bar line, and while one records Live
  // holds an off to the bar line after the request (the write reads back
  // unchanged, then applies itself there). Pinned in conformance.
  sessionRecordAtBar(beat) {
    if (this.sessionRecordOffAt !== null && beat + EPSILON >= this.sessionRecordOffAt) {
      this.applySessionRecordOff(beat);
      return;
    }
    if (!this.sessionRecord) return;
    for (const [name, track] of this.tracks) {
      if (!track.armed || [...track.slots.values()].some((slot) => slot.isPlaying || slot.isRecording)) continue;
      const feed = this.tracks.get(track.inputRouting);
      const feeding = feed && [...feed.slots.values()].some((slot) => slot.hasClip && slot.isPlaying && slot.notes?.length > 0);
      if (!feeding) continue;
      let index = 0;
      while (track.slots.get(index)?.hasClip) index += 1;
      const slot = this.slot(name, index);
      Object.assign(slot, { hasClip: true, hasStopButton: false, isRecording: true, isPlaying: false, freshSessionTake: true });
      this.timeline.push({ beat, kind: 'sessionRecordFreshClip', track: name, slot: index });
    }
  }

  applySessionRecordOff(beat) {
    for (const [name, track] of this.tracks) {
      for (const slot of track.slots.values()) {
        if (!slot.freshSessionTake) continue;
        delete slot.freshSessionTake;
        slot.isRecording = false;
        slot.isPlaying = true;
      }
      if (!track.armed) continue;
      const playing = [...track.slots.values()].find((slot) => slot.hasClip && slot.isPlaying);
      if (!playing) continue;
      const feed = this.tracks.get(track.inputRouting);
      const feedClip = feed ? [...feed.slots.values()].find((slot) => slot.hasClip && slot.isPlaying) : null;
      if (!feedClip || !Array.isArray(feedClip.notes) || feedClip.notes.length === 0) continue;
      const length = playing.lengthBeats > 0 ? playing.lengthBeats : feedClip.lengthBeats;
      playing.notes.push(...feedClip.notes.map((note) => ({ ...note, start: length > 0 ? note.start % length : note.start })));
      this.timeline.push({ beat, kind: 'overdubNotes', track: name, count: feedClip.notes.length });
    }
    this.sessionRecord = false;
    this.sessionRecordOffAt = null;
    this.timeline.push({ beat, kind: 'sessionRecord', enabled: false });
  }

  async setSessionRecord(enabled) {
    if (typeof enabled !== 'boolean') throw new AdapterError('session_record.enabled', 'session record enabled must be boolean');
    const beat = this.transport.beats;
    const fresh = [...this.tracks].filter(([, track]) => [...track.slots.values()].some((slot) => slot.freshSessionTake));
    if (this.sessionRecord && !enabled && fresh.length > 0) {
      this.sessionRecordOffAt ??= nextBarBeat(this.transportReadback());
      throw new AdapterError('session_record.readback', 'Live rejected or clamped a requested value', {
        polls: 25,
        expected: false,
        actual: true,
        recording: [...this.tracks].filter(([, track]) => [...track.slots.values()].some((slot) => (
          slot.isRecording || (track.armed && slot.hasClip && slot.isPlaying)
        ))).map(([name]) => name),
      });
    }
    if (this.sessionRecord && !enabled) {
      this.applySessionRecordOff(beat);
      return {
        enabled, polls: 0, settleMs: 0, beatAtWrite: beat, beatAtReadback: beat, recordMode: false,
      };
    }
    if (enabled) this.sessionRecordOffAt = null;
    if (enabled && !this.sessionRecord) {
      for (const [name, track] of this.tracks) {
        if (track.armed && [...track.slots.values()].some((slot) => slot.hasClip && slot.isPlaying)) {
          this.timeline.push({ beat, kind: 'overdubRecording', track: name });
        }
      }
    }
    this.sessionRecord = enabled;
    this.timeline.push({ beat, kind: 'sessionRecord', enabled });
    return {
      enabled, polls: 0, settleMs: 0, beatAtWrite: beat, beatAtReadback: beat, recordMode: false,
    };
  }

  async armTracks(names, armed) {
    return Promise.all(names.map(async (name) => ({
      track: name,
      armed: await this.arm(name, armed),
    })));
  }

  async armAndFireSlot(track, slot, options) {
    const armed = await this.arm(track, true);
    return { ...await this.fireSlot(track, slot, options), armed };
  }

  async armAndFireSlots(requests) {
    const tracks = requests.map(({ track }) => track);
    if (new Set(tracks).size !== tracks.length) {
      throw new AdapterError('track.duplicate', 'bulk recording launch repeats a track name');
    }
    await Promise.all(requests.map(({ track }) => this.arm(track, true)));
    return Promise.all(requests.map(async ({ track, slot, options }) => ({
      ...await this.fireSlot(track, slot, options),
      armed: true,
    })));
  }

  async setThru(name, enabled) {
    if (typeof enabled !== 'boolean') throw new AdapterError('track.thru', 'thru value must be boolean');
    this.track(name).thru = enabled;
    const readback = this.track(name).thru;
    this.timeline.push({ beat: this.transport.beats, kind: 'thru', track: name, enabled: readback });
    return readback;
  }

  async setMonitor(name, state) {
    if (!['in', 'auto', 'off'].includes(state)) {
      throw new AdapterError('track.monitor', 'monitor state must be in, auto, or off');
    }
    this.track(name).monitoringState = state;
    this.timeline.push({ beat: this.transport.beats, kind: 'monitor', track: name, state });
    return this.track(name).monitoringState;
  }

  async setInputGate(name, {
    enabled,
    captureInputRouting,
    captureInputSubRouting,
    idleInputRouting = NO_INPUT_ROUTING,
  } = {}) {
    if (typeof enabled !== 'boolean') {
      throw new AdapterError('input_gate.enabled', 'input gate enabled value must be boolean');
    }
    if (enabled && (typeof captureInputRouting !== 'string' || !captureInputRouting)) {
      throw new AdapterError('input_gate.route', 'enabled input gate requires a capture input route', {
        track: name,
      });
    }
    const requested = enabled ? captureInputRouting : idleInputRouting;
    const readback = await this.configureTrack(name, {
      inputRouting: requested,
      ...(enabled && captureInputSubRouting ? { inputSubRouting: captureInputSubRouting } : {}),
      monitorState: 'in',
    });
    this.timeline.push({
      beat: this.transport.beats,
      kind: 'inputGate',
      track: name,
      enabled,
      inputRouting: readback.inputRouting,
    });
    return {
      track: name,
      enabled,
      inputRouting: readback.inputRouting,
      inputSubRouting: readback.inputSubRouting,
      monitoringState: readback.monitoringState,
    };
  }

  /** S3c: a return track the Set already holds (Live names it; any name). */
  defineReturnTrack(name) {
    if (typeof name !== 'string' || !name) throw new AdapterError('return.name', 'a return track needs a name');
    this.returnTracks.push(name);
    return { name, index: this.returnTracks.length - 1 };
  }

  // Bridge parity (spike-v8 createReturnTrack / deleteReturnTrackByName, S3c):
  // the conformance suite's own ARR- return, made and removed by name.
  async createReturnTrack(name) {
    requireArrangerName(name);
    return this.defineReturnTrack(name);
  }

  async deleteReturnTrackByName(name) {
    requireArrangerName(name);
    const index = this.returnTracks.indexOf(name);
    if (index < 0 || this.returnTracks.lastIndexOf(name) !== index) {
      throw new AdapterError('return.missing', `no single return track named ${name}`, { name });
    }
    this.returnTracks.splice(index, 1);
    for (const track of this.tracks.values()) delete track.sends?.[name];
    return true;
  }

  // Bridge parity (spike-v8 resolveParameter, S3c): Main's volume, a track's
  // send named by a return, and a Rack macro named as the performer named it.
  // Null for every other target, which the generic parameter map answers.
  automationSlot(target) {
    const parts = typeof target === 'string' ? target.split('/') : [];
    if (parts.length === 2 && parts[0] === 'Main' && parts[1].toLowerCase() === 'volume') {
      return { read: () => this.mainVolume, write: (value) => { this.mainVolume = value; } };
    }
    if (parts.length >= 3 && parts[1] === 'send') {
      const track = this.track(parts[0]);
      const returnName = parts.slice(2).join('/');
      if (!this.returnTracks.includes(returnName)) {
        throw new AdapterError(
          'param.missing',
          `${parts[0]} · Send · ${returnName}: the Set has no return named ${returnName}`,
          { track: parts[0], send: returnName },
        );
      }
      track.sends ??= {};
      return {
        read: () => track.sends[returnName] ?? 0,
        write: (value) => { track.sends[returnName] = value; },
      };
    }
    if (parts.length >= 3 && parts[1] === 'macro') {
      const macroName = parts.slice(2).join('/');
      const macro = this.visibleMacros(parts[0]).find(({ name }) => name === macroName);
      if (!macro) {
        throw new AdapterError(
          'param.missing',
          `${parts[0]} · Macro · ${macroName}: the Rack has no macro named ${macroName}`,
          { track: parts[0], macro: macroName },
        );
      }
      return { read: () => macro.value, write: (value) => { macro.value = value; } };
    }
    return null;
  }

  visibleMacros(trackName) {
    const track = this.track(trackName);
    const device = track.devices.find(({ className }) => className === 'InstrumentGroupDevice');
    return device ? device.macros.slice(0, device.visibleMacroCount) : [];
  }

  async automationTargets(trackName) {
    if (trackName === 'Main') {
      return { track: 'Main', volume: { target: 'Main/volume', value: this.numericReadback(this.mainVolume) } };
    }
    const track = this.track(trackName);
    const mixer = (control, fallback) => this.numericReadback(
      this.params.get(`${trackName}/${control}`)?.value ?? fallback,
    );
    return {
      track: trackName,
      volume: { target: `${trackName}/volume`, value: mixer('Volume', 0.85) },
      pan: { target: `${trackName}/pan`, value: mixer('Pan', 0) },
      sends: this.returnTracks.map((name) => ({
        name, target: `${trackName}/send/${name}`, value: this.numericReadback(track.sends?.[name] ?? 0),
      })),
      macros: this.visibleMacros(trackName).map(({ name, value }) => ({
        name, target: `${trackName}/macro/${name}`, value: this.numericReadback(value),
      })),
    };
  }

  defineParam(target, {
    value = 0,
    min = 0,
    max = 1,
    display = (current) => String(current),
  } = {}) {
    if (typeof target !== 'string' || target.length === 0) {
      throw new AdapterError('param.target', 'parameter target must be non-empty');
    }
    if (
      typeof value !== 'number' || !Number.isFinite(value)
      || typeof min !== 'number' || !Number.isFinite(min)
      || typeof max !== 'number' || !Number.isFinite(max)
      || min > max || value < min || value > max
    ) {
      throw new AdapterError('param.range', 'parameter definition must have finite ordered bounds and value');
    }
    const format = typeof display === 'function' ? display : () => String(display);
    const param = { target, value, min, max, format, display: format(value) };
    this.params.set(target, param);
    return copyParam(param);
  }

  async setParam(target, value) {
    if (typeof target !== 'string' || target.length === 0) {
      throw new AdapterError('param.target', 'parameter target must be non-empty');
    }
    if (
      !['number', 'string', 'boolean'].includes(typeof value)
      || (typeof value === 'number' && !Number.isFinite(value))
    ) {
      throw new AdapterError('param.value', 'parameter value must be finite, string, or boolean', {
        target,
        value,
      });
    }
    const slot = this.automationSlot(target);
    if (slot) {
      if (typeof value !== 'number' || !Number.isFinite(value)) {
        throw new AdapterError('param.value', 'Live parameters require a finite numeric value', { target, value });
      }
      slot.write(value);
      const readback = this.numericReadback(slot.read());
      this.timeline.push({ beat: this.transport.beats, kind: 'param', target, value: readback });
      return readback;
    }
    if (!this.params.has(target)) {
      const numeric = typeof value === 'number' && Number.isFinite(value);
      const param = {
        target,
        value,
        min: numeric ? Number.NEGATIVE_INFINITY : undefined,
        max: numeric ? Number.POSITIVE_INFINITY : undefined,
        format: (current) => String(current),
        display: String(value),
      };
      this.params.set(target, param);
    } else {
      const param = this.params.get(target);
      if (typeof param.value === 'number') {
        if (typeof value !== 'number' || !Number.isFinite(value)) {
          throw new AdapterError('param.value', 'numeric parameter value must be finite', { target, value });
        }
        param.value = Math.max(param.min, Math.min(param.max, value));
      } else {
        param.value = value;
      }
      param.display = param.format(param.value);
    }
    const readback = await this.getParam(target);
    this.timeline.push({ beat: this.transport.beats, kind: 'param', target, value: readback });
    return this.getParam(target);
  }

  async getParam(target) {
    const slot = this.automationSlot(target);
    if (slot) return this.numericReadback(slot.read());
    if (!this.params.has(target)) {
      throw new AdapterError('param.missing', `parameter does not exist: ${target}`, { target });
    }
    return this.numericReadback(this.params.get(target).value);
  }

  async getParamInfo(target) {
    if (!this.params.has(target)) {
      throw new AdapterError('param.missing', `parameter does not exist: ${target}`, { target });
    }
    const param = copyParam(this.params.get(target));
    return { ...param, value: this.numericReadback(param.value) };
  }

  async setDeviceOn(target, enabled) {
    if (typeof enabled !== 'boolean') throw new AdapterError('device.enabled', 'device state must be boolean');
    this.devices.set(target, enabled);
    const readback = this.devices.get(target);
    this.timeline.push({ beat: this.transport.beats, kind: 'device', target, enabled: readback });
    return readback;
  }

  async getDeviceOn(target) {
    if (!this.devices.has(target)) {
      throw new AdapterError('device.missing', `device does not exist: ${target}`, { target });
    }
    return this.devices.get(target);
  }

  async createAssetSlot(alias, {
    track = `ARR-Asset-${alias}`,
    slot = 0,
    kind = 'clip',
    quantization = kind === 'oneShot' ? 'beat' : 'bar',
    lengthBeats = 0,
    filePath = '',
  } = {}) {
    if (typeof alias !== 'string' || alias.length === 0) {
      throw new AdapterError('asset.alias', 'asset alias must be non-empty');
    }
    if (this.assetSlots.has(alias)) {
      throw new AdapterError('asset.duplicate', `asset already exists: ${alias}`, { asset: alias });
    }
    if (!['clip', 'oneShot'].includes(kind) || !['bar', 'beat'].includes(quantization)) {
      throw new AdapterError('asset.config', 'asset kind or quantization is invalid', { asset: alias });
    }
    if (!this.tracks.has(track)) await this.createAudioTrack(track);
    const clip = this.slot(track, slot);
    clip.hasClip = true;
    clip.hasStopButton = false;
    clip.lengthBeats = lengthBeats;
    clip.filePath = filePath;
    const descriptor = { alias, track, slot, kind, quantization };
    this.assetSlots.set(alias, descriptor);
    this.timeline.push({ beat: this.transport.beats, kind: 'assetSlotCreated', ...descriptor });
    await this.emitAssetInventoryChange('added', track, slot);
    return this.getAssetSlot(alias);
  }

  async getAssetSlot(alias) {
    const descriptor = this.assetSlots.get(alias);
    if (!descriptor) throw new AdapterError('asset.missing', `asset does not exist: ${alias}`, { asset: alias });
    return { ...descriptor, state: await this.getSlot(descriptor.track, descriptor.slot) };
  }

  async setTempo(tempo) {
    if (typeof tempo !== 'number' || !Number.isFinite(tempo) || tempo <= 0) {
      throw new AdapterError('transport.tempo', 'tempo must be a positive finite number');
    }
    this.transport.tempo = tempo;
    this.timeline.push({ beat: this.transport.beats, kind: 'tempo', value: tempo });
    return (await this.getTransport()).tempo;
  }

  async setTimeSignature(sigNum, sigDen) {
    if (!Number.isInteger(sigNum) || sigNum < 1 || !Number.isInteger(sigDen) || sigDen < 1) {
      throw new AdapterError('transport.meter', 'time signature values must be positive integers');
    }
    this.transport.sigNum = sigNum;
    this.transport.sigDen = sigDen;
    this.timeline.push({
      beat: this.transport.beats,
      kind: 'meter',
      sigNum,
      sigDen,
    });
    const readback = await this.getTransport();
    return { sigNum: readback.sigNum, sigDen: readback.sigDen };
  }

  scaleReadback() {
    return {
      root: pitchClassName(this.scale.rootNote),
      rootNote: this.scale.rootNote,
      scale: this.scale.scale,
      scaleMode: this.scale.scaleMode,
    };
  }

  async getSetFilePath() {
    return this.setFilePath;
  }

  async getSetScale() {
    return this.scaleReadback();
  }

  // S2d: a key is `Root Scale` as Live's control bar shows it. The root and
  // the scale are Live's own names (core/model/key.js); anything else is
  // refused before the write, as the adapter base refuses it for real Live,
  // so the Set is left as it was.
  async setSetScale(key) {
    if (!key || typeof key !== 'object' || Array.isArray(key)) {
      throw new AdapterError('scale.key', 'a key is an object with root and scale', { key });
    }
    const rootNote = rootNoteIndex(key.root);
    if (rootNote < 0) {
      throw new AdapterError('scale.root_invalid', 'root must be one of the twelve pitch classes as Live names them', {
        root: key.root,
        roots: [...PITCH_CLASSES],
      });
    }
    if (!isLiveScaleName(key.scale)) {
      throw new AdapterError('scale.name_invalid', 'scale must be one of Live 12\'s scale names', {
        scale: key.scale,
      });
    }
    const scaleMode = key.scaleMode ?? true;
    if (typeof scaleMode !== 'boolean') {
      throw new AdapterError('scale.mode', 'scaleMode must be boolean when present', { scaleMode });
    }
    this.scale.rootNote = rootNote;
    this.scale.scale = key.scale;
    // T7: a key write turns the control bar's Scale toggle on (Push follows it).
    this.scale.scaleMode = scaleMode;
    this.timeline.push({ beat: this.transport.beats, kind: 'setScale', rootNote, scale: key.scale, scaleMode });
    return this.scaleReadback();
  }

  async play() {
    this.transport.isPlaying = true;
    this.timeline.push({ beat: this.transport.beats, kind: 'transportPlay' });
    return (await this.getTransport()).isPlaying;
  }

  async continuePlaying() {
    this.transport.isPlaying = true;
    this.timeline.push({ beat: this.transport.beats, kind: 'transportContinue' });
    return (await this.getTransport()).isPlaying;
  }

  async stop() {
    this.transport.isPlaying = false;
    this.timeline.push({ beat: this.transport.beats, kind: 'transportStop' });
    return (await this.getTransport()).isPlaying;
  }

  quantizedBeat(quantization) {
    const size = quantization === 'bar'
      ? this.barLengthBeats
      : quantization === 'beat' ? 1 : 0;
    if (!size) throw new AdapterError('quantization.unsupported', 'quantization must be bar or beat');
    if (quantization === 'bar') return nextBarBeat(this.transportReadback());
    return (Math.floor((this.transport.beats + EPSILON) / size) + 1) * size;
  }

  schedule(task) {
    this.pending.push({ ...task, sequence: this.sequence });
    this.sequence += 1;
    this.pending.sort((left, right) => left.at - right.at || left.sequence - right.sequence);
  }

  stopSlots(trackName) {
    const track = this.track(trackName);
    for (const slot of track.slots.values()) {
      slot.isRecording = false;
      slot.isPlaying = false;
      slot.isTriggered = false;
    }
    this.settleStopWitnesses(trackName);
  }

  // Bridge parity (spike-v8 witnessSlotStop): resolve every witness whose slot
  // just stopped playing, stamped with the beat the stop was performed at.
  settleStopWitnesses(trackName) {
    if (this.stopWitnesses.length === 0) return;
    const remaining = [];
    for (const witness of this.stopWitnesses) {
      const slot = witness.track === trackName ? this.slot(witness.track, witness.slot) : undefined;
      if (!slot || slot.isPlaying || slot.isRecording) {
        remaining.push(witness);
        continue;
      }
      clearTimeout(witness.timer);
      witness.resolve({
        ...copySlot(slot),
        alreadyStopped: false,
        armedAtBeat: witness.armedAtBeat,
        stoppedAtBeat: this.transport.beats,
        observedAtUnixMs: Date.now(),
        waitedMs: Date.now() - witness.startedAtMs,
      });
    }
    this.stopWitnesses = remaining;
  }

  async witnessSlotStop(trackName, slotIndex, { timeoutMs } = {}) {
    const slot = this.slot(trackName, slotIndex);
    const armedAtBeat = this.transport.beats;
    if (!slot.isPlaying) {
      return {
        ...copySlot(slot),
        alreadyStopped: true,
        armedAtBeat,
        stoppedAtBeat: undefined,
        observedAtUnixMs: Date.now(),
        waitedMs: 0,
      };
    }
    return new Promise((resolve, reject) => {
      const witness = { track: trackName, slot: slotIndex, armedAtBeat, startedAtMs: Date.now(), resolve };
      const budget = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 5_000;
      witness.timer = setTimeout(() => {
        this.stopWitnesses = this.stopWitnesses.filter((open) => open !== witness);
        reject(new AdapterError('slot.stop_witness_timeout', 'the slot did not stop before the witness timeout', {
          track: trackName,
          slot: slotIndex,
          timeoutMs: budget,
        }));
      }, budget);
      witness.timer.unref?.();
      this.stopWitnesses.push(witness);
    });
  }

  replaceQueuedTrackAction(trackName) {
    const replaced = this.pending.filter(({ kind, track }) => (
      track === trackName && ['clipStart', 'recordStart', 'trackStop'].includes(kind)
    ));
    if (replaced.length === 0) return [];
    this.pending = this.pending.filter((task) => !replaced.includes(task));
    for (const task of replaced) this.slot(trackName, task.slot).isTriggered = false;
    this.timeline.push({
      beat: this.transport.beats,
      kind: 'queuedTrackActionReplaced',
      track: trackName,
      slots: replaced.map(({ slot }) => slot),
    });
    return replaced;
  }

  assertLaunchGuard(trackName, { targetBeat, previousLaunch } = {}) {
    if (targetBeat === undefined && previousLaunch === undefined) return undefined;
    if (!Number.isFinite(targetBeat)) {
      throw new AdapterError('slot.launch_target', 'guarded launch requires a finite target beat', {
        track: trackName,
        targetBeat,
      });
    }
    const observedAtBeat = this.transport.beats;
    if (observedAtBeat + EPSILON >= targetBeat) {
      throw new AdapterError(
        'slot.launch_boundary_missed',
        'guarded launch reached Live at or after its target boundary',
        { track: trackName, targetBeat, observedAtBeat },
      );
    }
    if (!previousLaunch) return { targetBeat, observedAtBeat };
    if (!Number.isInteger(previousLaunch.slot) || previousLaunch.slot < 0) {
      throw new AdapterError('slot.previous_launch', 'previous launch guard has an invalid slot', {
        track: trackName,
        previousLaunch,
      });
    }
    const previous = this.slot(trackName, previousLaunch.slot);
    const stillQueued = this.pending.some(({ kind, track, slot }) => (
      track === trackName
      && slot === previousLaunch.slot
      && ['clipStart', 'recordStart'].includes(kind)
    ));
    const active = previous.isPlaying || previous.isRecording;
    // A declared same-track stop between the two launches legitimately makes
    // the predecessor slot inactive before its successor's launch window, so
    // only such a proven stopped predecessor may be accepted while inactive.
    const interveningStop = previousLaunch.interveningStop;
    const confirmed = previousLaunch.kind === 'triggerOneShot'
      ? active || !stillQueued
      : active || (interveningStop !== undefined && !stillQueued);
    if (!confirmed) {
      throw new AdapterError(
        'slot.previous_launch_unconfirmed',
        'previous same-track launch is not playing immediately before its successor',
        {
          track: trackName,
          targetBeat,
          observedAtBeat,
          previousLaunch,
          previous: copySlot(previous),
          stillQueued,
        },
      );
    }
    return {
      targetBeat,
      observedAtBeat,
      previousSlot: previousLaunch.slot,
      previousPlaying: active,
      previousStillQueued: stillQueued,
      ...(interveningStop ? { interveningStopActionId: interveningStop.actionId } : {}),
    };
  }

  async fireSlot(trackName, slotIndex, options = {}) {
    const { recordLengthBeats, quantization } = options;
    const track = this.track(trackName);
    const slot = this.slot(trackName, slotIndex);
    const requestedAtBeat = this.transport.beats;
    const recording = recordLengthBeats !== undefined;
    if (recording && (!(recordLengthBeats > 0) || !Number.isFinite(recordLengthBeats))) {
      throw new AdapterError('record.length', 'record length must be positive and finite');
    }
    if (recording && !track.armed) {
      throw new AdapterError('record.unarmed', 'track must be armed before recording', { track: trackName });
    }
    if (!recording && !slot.hasClip) {
      throw new AdapterError('slot.empty', 'cannot play an empty clip slot', { track: trackName, slot: slotIndex });
    }
    const launchGuard = this.assertLaunchGuard(trackName, options);
    if (!recording && options.idempotentIfPlaying === true && slot.isPlaying) {
      return {
        ...await this.getSlot(trackName, slotIndex),
        requestedAtBeat,
        launchAccepted: false,
        alreadyPlaying: true,
        acceptedVia: 'already-playing',
        acceptedAtBeat: requestedAtBeat,
        ...(launchGuard ? { launchGuard } : {}),
      };
    }
    const at = this.quantizedBeat(quantization);
    this.replaceQueuedTrackAction(trackName);
    slot.isTriggered = true;
    this.schedule({
      at,
      track: trackName,
      slot: slotIndex,
      kind: recording ? 'recordStart' : 'clipStart',
      recordLengthBeats,
    });
    this.timeline.push({
      beat: this.transport.beats,
      kind: 'slotQueued',
      track: trackName,
      slot: slotIndex,
      at,
      quantization,
    });
    return {
      ...await this.getSlot(trackName, slotIndex),
      requestedAtBeat,
      acceptedAtBeat: this.transport.beats,
      acceptedVia: 'queued',
      ...(launchGuard ? { launchGuard } : {}),
    };
  }

  async fireSlots(requests) {
    if (!Array.isArray(requests) || requests.length === 0) {
      throw new AdapterError('slot.requests', 'bulk slot launch requires a non-empty request array');
    }
    const tracks = requests.map(({ track }) => track);
    if (new Set(tracks).size !== tracks.length) {
      throw new AdapterError('track.duplicate', 'bulk slot launch repeats a track name');
    }
    return Promise.all(requests.map(({ track, slot, options }) => (
      this.fireSlot(track, slot, options)
    )));
  }

  async queueStopTrack(trackName, stopSlot, { quantization } = {}) {
    const track = this.track(trackName);
    const slot = this.slot(trackName, stopSlot);
    if (!slot.hasStopButton || slot.hasClip) {
      throw new AdapterError('slot.stop_button', 'slot does not contain a Stop Button');
    }
    // Bridge parity (spike-v8 queueStopTrack): every read-back carries the
    // transport beat the stop was requested at — assetStopQueued HUD events
    // are beat-stamped from it.
    const requestedAtBeat = this.transport.beats;
    const active = [...track.slots.values()].some(({ isPlaying, isRecording, isTriggered }) => (
      isPlaying || isRecording || isTriggered
    ));
    if (!active) {
      return {
        ...await this.getSlot(trackName, stopSlot),
        requestedAtBeat,
        launchAccepted: false,
        alreadyStopped: true,
        stopped: true,
      };
    }
    const at = this.quantizedBeat(quantization);
    this.replaceQueuedTrackAction(trackName);
    slot.isTriggered = true;
    this.schedule({ at, track: trackName, slot: stopSlot, kind: 'trackStop' });
    this.timeline.push({ beat: this.transport.beats, kind: 'stopQueued', track: trackName, slot: stopSlot, at });
    return { ...await this.getSlot(trackName, stopSlot), requestedAtBeat };
  }

  async queueStopTracks(requests) {
    return Promise.all(requests.map(({ track, slot, options }) => (
      this.queueStopTrack(track, slot, options)
    )));
  }

  async stopTrackNow(trackName) {
    this.track(trackName);
    this.pending = this.pending.filter((pending) => pending.track !== trackName);
    this.stopSlots(trackName);
    this.timeline.push({ beat: this.transport.beats, kind: 'trackStoppedNow', track: trackName });
    const playingSlots = [];
    for (const [slotIndex, slot] of this.track(trackName).slots) {
      if (slot.isPlaying || slot.isRecording || slot.isTriggered) playingSlots.push(slotIndex);
    }
    return { track: trackName, stopped: playingSlots.length === 0, playingSlots };
  }

  // Bridge parity (spike-v8 stopTracksNow, T5): Panic's one immediate stop.
  async stopTracksNow(trackNames) {
    if (!Array.isArray(trackNames)) {
      throw new AdapterError('track.requests', 'bulk stop requires an array of track names');
    }
    const results = [];
    for (const track of trackNames) results.push({ ...await this.stopTrackNow(track) });
    return results;
  }

  // Bridge parity (spike-v8 stopAllClipsNow, Series CY3): Panic and Stop's
  // one Set-wide stop. Every track stops, queued launches and shown triggers
  // included, then the named tracks and slots are read back. Fake-only:
  // `stopAllClipsCalls` records each call, so a test can count one, not N.
  async stopAllClipsNow(requests) {
    const valid = Array.isArray(requests) && requests.every((request) => (
      request && typeof request.track === 'string' && Array.isArray(request.slots)
      && request.slots.every((slot) => Number.isInteger(slot) && slot >= 0)
    ));
    if (!valid) {
      throw new AdapterError('track.requests', 'Set-wide stop requires [{ track, slots: [n, ...] }] requests');
    }
    for (const { track } of requests) this.track(track);
    this.stopAllClipsCalls.push(requests.map(({ track, slots }) => ({ track, slots: [...slots] })));
    this.pending = [];
    for (const trackName of this.tracks.keys()) this.stopSlots(trackName);
    this.timeline.push({ beat: this.transport.beats, kind: 'allClipsStoppedNow', tracks: requests.map(({ track }) => track) });
    return requests.map(({ track, slots }) => {
      const playingSlots = [];
      for (const [slotIndex, slot] of this.track(track).slots) {
        if (slot.isPlaying || slot.isRecording || (slots.includes(slotIndex) && slot.isTriggered)) {
          playingSlots.push(slotIndex);
        }
      }
      return { track, stopped: playingSlots.length === 0, playingSlots };
    });
  }

  async getSlot(trackName, slotIndex) {
    const copy = copySlot(this.slot(trackName, slotIndex));
    // Series OD: an armed, playing slot reads as recording while the switch is on.
    if (this.sessionRecord && this.track(trackName).armed && copy.hasClip && copy.isPlaying) copy.isRecording = true;
    return copy;
  }

  async getSlots(requests) {
    if (!Array.isArray(requests)) {
      throw new AdapterError('slot.requests', 'bulk slot read-back requires an array');
    }
    return Promise.all(requests.map(({ track, slot }) => this.getSlot(track, slot)));
  }

  async emitAssetInventoryChange(reason, track, slot) {
    const event = {
      reason,
      track,
      slot,
      state: await this.getSlot(track, slot),
    };
    await Promise.all([...this.assetInventoryListeners].map((listener) => listener(event)));
    return event;
  }

  /**
   * Fake-only: a group track, which the object model cannot create. Members
   * are existing tracks; a folded group refuses to select them, which is the
   * rule that produced the 2026-09-08 "Push did not follow" toast.
   */
  defineGroupTrack(name, members = [], { folded = false } = {}) {
    if (this.tracks.has(name)) {
      throw new AdapterError('track.duplicate', `track already exists: ${name}`, { track: name });
    }
    for (const member of members) this.track(member).groupTrack = name;
    this.tracks.set(name, {
      name,
      type: 'other',
      armed: false,
      thru: false,
      monitoringState: 'off',
      inputRouting: '',
      inputSubRouting: '',
      outputRouting: 'Main',
      muted: false,
      isFrozen: false,
      canBeArmed: false,
      devices: [],
      slots: new Map(),
      isFoldable: true,
      foldState: folded ? 1 : 0,
      groupTrack: null,
    });
    return copyTrack(this.track(name));
  }

  async findGroupTracks() {
    const names = [...this.tracks.keys()];
    return [...this.tracks.values()]
      .filter(({ isFoldable }) => isFoldable)
      .map((group) => ({
        name: group.name,
        index: names.indexOf(group.name),
        foldState: group.foldState,
        members: [...this.tracks.values()]
          .filter(({ groupTrack }) => groupTrack === group.name)
          .map(({ name }) => name),
      }));
  }

  async unfoldGroupTracks() {
    const groups = await this.findGroupTracks();
    const unfolded = [];
    for (const group of groups) {
      if (group.foldState === 0) continue;
      this.track(group.name).foldState = 0;
      unfolded.push(group.name);
    }
    this.timeline.push({ beat: this.transport.beats, kind: 'groupsUnfolded', tracks: unfolded });
    return { unfolded, groups: groups.map(({ name }) => name) };
  }

  async selectTrack(trackName) {
    const track = this.track(trackName);
    const group = track.groupTrack ? this.tracks.get(track.groupTrack) : null;
    if (group?.foldState === 1) {
      // Live keeps the selection where it was; the read-back disagrees.
      throw new AdapterError('track.select_readback', 'selected track did not read back', {
        track: trackName,
        group: group.name,
        expected: trackName,
        actual: this.selectedTrack ?? null,
      });
    }
    this.selectedTrack = trackName;
    this.timeline.push({ beat: this.transport.beats, kind: 'trackSelected', track: trackName });
    return trackName;
  }

  async setSlotStopButton(trackName, slotIndex, present) {
    const slot = this.slot(trackName, slotIndex);
    if (slot.hasClip) {
      throw new AdapterError('slot.occupied', 'cannot change the stop button of an occupied slot', {
        track: trackName,
        slot: slotIndex,
      });
    }
    slot.hasStopButton = Boolean(present);
    return this.getSlot(trackName, slotIndex);
  }

  async deleteClip(trackName, slotIndex) {
    const track = this.track(trackName);
    const slot = this.slot(trackName, slotIndex);
    this.pending = this.pending.filter((pending) => (
      pending.track !== trackName || pending.slot !== slotIndex
    ));
    // A slot keeps its stop-button state through clip deletion (worst-case
    // Live model): a stop row that hosted a stray clip stays button-less
    // until explicitly repaired.
    track.slots.set(slotIndex, slotState({ hasStopButton: slot.hasStopButton }));
    this.timeline.push({ beat: this.transport.beats, kind: 'clipDeleted', track: trackName, slot: slotIndex });
    await this.emitAssetInventoryChange('removed', trackName, slotIndex);
    return this.getSlot(trackName, slotIndex);
  }

  // Series TV: the Fake's notes model, shaped like the bridge's
  // (spike-v8 createMidiClip, addMidiNotes, getClipNotes) so the engine's
  // variant build runs unchanged against either.
  async createMidiClip(trackName, slotIndex, options = {}) {
    requireArrangerName(trackName);
    const track = this.track(trackName);
    const slot = this.slot(trackName, slotIndex);
    const lengthBeats = Number(options.lengthBeats);
    if (!(Number.isFinite(lengthBeats) && lengthBeats > 0)) {
      throw new AdapterError('clip.length', 'MIDI clip length must be a positive finite number', {
        track: trackName, slot: slotIndex, lengthBeats: options.lengthBeats,
      });
    }
    if (track.type !== 'midi') {
      throw new AdapterError('clip.track_type', 'MIDI clips require a MIDI track', { track: trackName });
    }
    if (slot.hasClip) {
      throw new AdapterError('clip.occupied', 'MIDI clip creation requires an empty slot', {
        track: trackName, slot: slotIndex,
      });
    }
    if (options.name !== undefined && (typeof options.name !== 'string' || !options.name)) {
      throw new AdapterError('clip.name', 'clip name must be non-empty', { track: trackName, slot: slotIndex });
    }
    slot.hasClip = true;
    slot.lengthBeats = lengthBeats;
    slot.name = options.name ?? '';
    slot.notes = [];
    this.timeline.push({ beat: this.transport.beats, kind: 'clipCreated', track: trackName, slot: slotIndex, lengthBeats });
    return this.getSlot(trackName, slotIndex);
  }

  async addMidiNotes(trackName, slotIndex, notes) {
    requireArrangerName(trackName);
    if (!Array.isArray(notes) || notes.length === 0) {
      throw new AdapterError('clip.notes', 'MIDI note insertion requires a non-empty note array', {
        track: trackName, slot: slotIndex,
      });
    }
    const track = this.track(trackName);
    const slot = this.slot(trackName, slotIndex);
    if (track.type !== 'midi') {
      throw new AdapterError('clip.track_type', 'MIDI note insertion requires a MIDI track', {
        track: trackName, slot: slotIndex,
      });
    }
    if (!slot.hasClip) {
      throw new AdapterError('clip.missing', 'MIDI note insertion requires an existing clip', {
        track: trackName, slot: slotIndex,
      });
    }
    const context = { track: trackName, slot: slotIndex };
    const normalized = notes.map((note, index) => normalizeNote(note, index, context));
    slot.notes.push(...normalized);
    this.timeline.push({ beat: this.transport.beats, kind: 'notesAdded', track: trackName, slot: slotIndex, count: normalized.length });
    return { addedCount: normalized.length, noteCount: slot.notes.length };
  }

  sortedNotes(slot) {
    return [...slot.notes].sort((a, b) => a.start - b.start || a.pitch - b.pitch).map(copyNote);
  }

  // The trace read (spike-v8 getClipNotes): a count, the first and last
  // starts, and a bounded sample as `[pitch, start, duration]` triples.
  async getClipNotes(trackName, slotIndex, options = {}) {
    const slot = this.slot(trackName, slotIndex);
    if (!slot.hasClip) return { track: trackName, slot: slotIndex, hasClip: false, count: 0, notes: [] };
    const limit = Math.max(1, Math.min(64, Number(options?.limit) || 24));
    const notes = this.sortedNotes(slot);
    return {
      track: trackName,
      slot: slotIndex,
      hasClip: true,
      name: slot.name,
      lengthBeats: slot.lengthBeats,
      count: notes.length,
      first: notes[0]?.start ?? null,
      last: notes.at(-1)?.start ?? null,
      notes: notes.slice(0, limit).map(({ pitch, start, duration }) => [pitch, start, duration]),
    };
  }

  // Series TV: every note, in the shape core/model/transpose.js takes.
  async getClipNotesAll(trackName, slotIndex) {
    const slot = this.slot(trackName, slotIndex);
    if (!slot.hasClip) return { track: trackName, slot: slotIndex, hasClip: false, count: 0, notes: [] };
    const notes = this.sortedNotes(slot);
    return {
      track: trackName,
      slot: slotIndex,
      hasClip: true,
      name: slot.name,
      lengthBeats: slot.lengthBeats,
      count: notes.length,
      notes,
    };
  }

  // Series TV, decision 8: one composite call after the take. Each variant
  // is a clip of the base clip's length in its own slot, named, holding the
  // notes core already transposed; every write reads back. A target slot
  // holding a clip is refused (`clip.occupied`): the engine deletes first
  // on a rebuild. Bridge parity: spike-v8 buildTransposedClips (TV3).
  async buildTransposedClips(trackName, sourceSlot, variants) {
    requireArrangerName(trackName);
    if (!Array.isArray(variants) || variants.length === 0) {
      throw new AdapterError('clip.variants', 'a variant build requires a non-empty variant array', {
        track: trackName, slot: sourceSlot,
      });
    }
    const track = this.track(trackName);
    const base = this.slot(trackName, sourceSlot);
    if (track.type !== 'midi') {
      throw new AdapterError('clip.track_type', 'transposed variants require a MIDI track', { track: trackName });
    }
    if (!base.hasClip || !(base.lengthBeats > 0)) {
      throw new AdapterError('clip.missing', 'a variant build requires a recorded base clip', {
        track: trackName, slot: sourceSlot,
      });
    }
    for (const variant of variants) {
      if (!Number.isInteger(variant?.slot) || variant.slot < 0 || variant.slot === sourceSlot) {
        throw new AdapterError('clip.variant_slot', 'a variant needs its own slot index', {
          track: trackName, slot: variant?.slot,
        });
      }
      if (this.slot(trackName, variant.slot).hasClip) {
        throw new AdapterError('clip.occupied', 'a variant slot already holds a clip', {
          track: trackName, slot: variant.slot,
        });
      }
    }
    const results = [];
    for (const variant of variants) {
      await this.createMidiClip(trackName, variant.slot, { lengthBeats: base.lengthBeats, name: variant.name });
      if (Array.isArray(variant.notes) && variant.notes.length > 0) {
        await this.addMidiNotes(trackName, variant.slot, variant.notes);
      }
      const readback = await this.getClipNotesAll(trackName, variant.slot);
      const expected = Array.isArray(variant.notes) ? variant.notes : [];
      const pitchesMatch = expected.every((note) => readback.notes.some((actual) => actual.pitch === note.pitch));
      if (readback.count !== expected.length || !pitchesMatch) {
        throw new AdapterError('clip.variant_readback', 'a variant clip did not read back its notes', {
          track: trackName, slot: variant.slot, expected: expected.length, actual: readback.count,
        });
      }
      results.push({
        slot: variant.slot,
        hasClip: true,
        name: readback.name,
        lengthBeats: readback.lengthBeats,
        looping: true,
        noteCount: readback.count,
        dropped: Number.isInteger(variant.dropped) ? variant.dropped : 0,
      });
    }
    this.timeline.push({
      beat: this.transport.beats, kind: 'variantsBuilt', track: trackName, slot: sourceSlot, slots: results.map(({ slot }) => slot),
    });
    return results;
  }

  async setClipName(trackName, slotIndex, name) {
    if (typeof name !== 'string' || name.length === 0) {
      throw new AdapterError('clip.name', 'clip name must be non-empty');
    }
    const slot = this.slot(trackName, slotIndex);
    slot.name = name;
    this.timeline.push({ beat: this.transport.beats, kind: 'clipNamed', track: trackName, slot: slotIndex, name });
    await this.emitAssetInventoryChange('renamed', trackName, slotIndex);
    return slot.name;
  }

  executePendingAt(beat) {
    const ready = this.pending.filter((pending) => Math.abs(pending.at - beat) < EPSILON);
    this.pending = this.pending.filter((pending) => Math.abs(pending.at - beat) >= EPSILON);
    for (const task of ready) {
      const track = this.track(task.track);
      const slot = this.slot(task.track, task.slot);
      if (task.kind === 'recordStart') {
        for (const other of track.slots.values()) other.isPlaying = false;
        slot.hasClip = true;
        slot.hasStopButton = false;
        slot.isTriggered = false;
        slot.isRecording = true;
        slot.isPlaying = false;
        slot.lengthBeats = task.recordLengthBeats;
        this.schedule({
          at: beat + task.recordLengthBeats,
          track: task.track,
          slot: task.slot,
          kind: 'recordComplete',
        });
      } else if (task.kind === 'recordComplete') {
        slot.isRecording = false;
        slot.isPlaying = true;
      } else if (task.kind === 'clipStart') {
        for (const other of track.slots.values()) other.isPlaying = false;
        slot.isTriggered = false;
        slot.isPlaying = true;
        this.settleStopWitnesses(task.track);
      } else if (task.kind === 'trackStop') {
        this.stopSlots(task.track);
      }
      this.timeline.push({ beat, kind: task.kind, track: task.track, slot: task.slot });
    }
  }

  async emitTransport({ barBoundary = false } = {}) {
    const readback = await this.getTransport();
    await Promise.all([...this.transportListeners].map((listener) => listener({ ...readback })));
    if (barBoundary) {
      await Promise.all([...this.barListeners].map((listener) => listener({ ...readback })));
    }
  }

  /** Test-controlled clock. Production adapters use Live's transport instead. */
  async advanceBeats(delta) {
    if (typeof delta !== 'number' || !Number.isFinite(delta) || delta < 0) {
      throw new AdapterError('clock.delta', 'beat delta must be finite and non-negative');
    }
    if (!this.transport.isPlaying || delta === 0) return this.getTransport();
    const target = this.transport.beats + delta;
    while (this.transport.beats + EPSILON < target) {
      const nextPending = this.pending[0]?.at ?? Number.POSITIVE_INFINITY;
      const nextBar = nextBarBeat(this.transportReadback());
      const next = Math.min(target, nextPending, nextBar);
      this.transport.beats = next;
      this.executePendingAt(next);
      if (Math.abs(next - nextBar) < EPSILON) this.sessionRecordAtBar(next);
      await this.emitTransport({ barBoundary: Math.abs(next - nextBar) < EPSILON });
    }
    return this.getTransport();
  }

  async onTransportTick(listener) {
    if (typeof listener !== 'function') throw new AdapterError('observer.listener', 'listener must be a function');
    this.transportListeners.add(listener);
    return () => this.transportListeners.delete(listener);
  }

  async onBar(listener) {
    if (typeof listener !== 'function') throw new AdapterError('observer.listener', 'listener must be a function');
    this.barListeners.add(listener);
    return () => this.barListeners.delete(listener);
  }

  async onAssetInventoryChange(listener) {
    if (typeof listener !== 'function') {
      throw new AdapterError('observer.listener', 'listener must be a function');
    }
    this.assetInventoryListeners.add(listener);
    return () => this.assetInventoryListeners.delete(listener);
  }
}
