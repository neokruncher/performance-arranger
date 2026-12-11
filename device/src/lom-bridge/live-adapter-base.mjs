import { AdapterError, assertLiveAdapter } from '../../../core/adapter/adapter.js';
import { meterGridAtBeat } from '../../../core/adapter/meter-grid.js';
import {
  PITCH_CLASSES,
  isLiveScaleName,
  pitchClassName,
  rootNoteIndex,
} from '../../../core/model/key.js';

const PROVISION_ROUTE_SETTLE_MS = 1_000;
// A one-track command is the proven safe Live/Max mutation size. Peer-routed
// rigs still create every track in a scaffold phase before configuring routes.
const PROVISION_BATCH_SIZE = 1;
const SLOT_READBACK_BATCH_SIZE = 4;

function scaleReadback(readback) {
  return {
    root: pitchClassName(readback?.rootNote),
    rootNote: readback?.rootNote,
    scale: readback?.scaleName,
    scaleMode: Boolean(readback?.scaleMode),
  };
}

export function delay(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

function hasPeerRouting(specs) {
  const names = new Set(specs.map(({ name }) => name));
  return specs.some(({ inputRouting, outputRouting }) => (
    names.has(inputRouting) || names.has(outputRouting)
  ));
}

function provisioningSkeleton(spec) {
  const {
    inputRouting: _inputRouting,
    inputSubRouting: _inputSubRouting,
    outputRouting: _outputRouting,
    ...skeleton
  } = spec;
  return skeleton;
}

export function transportAtBeat(snapshot, beats) {
  return {
    ...snapshot,
    beats,
    ...meterGridAtBeat(beats, snapshot.sigNum, snapshot.sigDen),
  };
}

export class LiveAdapterBase {
  constructor({ pollMs = 30, slotTimeoutMs = 30_000 } = {}) {
    this.pollMs = pollMs;
    this.slotTimeoutMs = slotTimeoutMs;
    this.capabilities = {
      directMonitoring: true,
      deferredBarRecordLaunch: true,
      inputGating: true,
      bulkTrackVolume: true,
      topology: 'flat',
    };
    this.transportListeners = new Set();
    this.transportSnapshot = null;
    assertLiveAdapter(this);
  }

  async getTransport() {
    const transport = await this.command('getTransport');
    this.transportSnapshot = { ...transport };
    return transport;
  }

  async setTempo(tempo) {
    const readback = await this.command('setTempo', tempo);
    if (this.transportSnapshot) this.transportSnapshot.tempo = readback;
    return readback;
  }

  getMetronome() { return this.command('getMetronome'); }
  setMetronome(enabled) { return this.command('setMetronome', enabled); }

  async setTimeSignature(sigNum, sigDen) {
    const readback = await this.command('setTimeSignature', sigNum, sigDen);
    if (this.transportSnapshot) Object.assign(this.transportSnapshot, readback);
    return readback;
  }

  async setSongTime(beats) {
    const readback = await this.command('setSongTime', beats);
    if (this.transportSnapshot) Object.assign(
      this.transportSnapshot,
      transportAtBeat(this.transportSnapshot, readback),
    );
    return readback;
  }

  async play() {
    const readback = await this.command('play');
    if (this.transportSnapshot) this.transportSnapshot.isPlaying = readback;
    return readback;
  }

  async continuePlaying() {
    const readback = await this.command('continuePlaying');
    if (this.transportSnapshot) this.transportSnapshot.isPlaying = readback;
    return readback;
  }

  async stop() {
    const readback = await this.command('stop');
    if (this.transportSnapshot) this.transportSnapshot.isPlaying = readback;
    return readback;
  }

  fireSlot(track, slot, options) { return this.command('fireSlot', track, slot, options); }
  armAndFireSlot(track, slot, options) {
    return this.command('armAndFireSlot', track, slot, options);
  }
  armAndFireSlots(requests) { return this.command('armAndFireSlots', requests); }
  fireSlots(requests) { return this.command('fireSlots', requests); }
  queueStopTrack(track, slot, options) {
    return this.command('queueStopTrack', track, slot, options);
  }
  queueStopTracks(requests) { return this.command('queueStopTracks', requests); }
  stopTrackNow(track) { return this.command('stopTrackNow', track); }
  getSlot(track, slot) { return this.command('getSlot', track, slot); }
  witnessSlotStop(track, slot, options) {
    return this.command('witnessSlotStop', track, slot, options);
  }

  async getSlots(requests) {
    if (!Array.isArray(requests)) {
      throw new AdapterError('slot.requests', 'bulk slot read-back requires an array');
    }
    const batches = [];
    for (let index = 0; index < requests.length; index += SLOT_READBACK_BATCH_SIZE) {
      batches.push(this.command(
        'getSlots',
        requests.slice(index, index + SLOT_READBACK_BATCH_SIZE),
      ));
    }
    return (await Promise.all(batches)).flat();
  }

  startAssetInventoryObservation(requests) {
    return this.command('startAssetInventoryObservation', requests);
  }
  stopAssetInventoryObservation() { return this.command('stopAssetInventoryObservation'); }
  resetObservation() { return this.command('resetObservation'); }
  deleteClip(track, slot) { return this.command('deleteClip', track, slot); }
  setSlotStopButton(track, slot, present) {
    return this.command('setSlotStopButton', track, slot, present);
  }
  selectTrack(track) { return this.command('selectTrack', track); }
  createMidiClip(track, slot, options) {
    return this.command('createMidiClip', track, slot, options);
  }
  setClipName(track, slot, name) { return this.command('setClipName', track, slot, name); }
  arm(track, armed) { return this.command('arm', track, armed); }
  armTracks(tracks, armed) { return this.command('armTracks', tracks, armed); }
  setThru(source, enabled) { return this.command('setThru', source, enabled); }
  setTracksThru(tracks, enabled) { return this.command('setTracksThru', tracks, enabled); }
  setMonitor(track, state) { return this.command('setMonitor', track, state); }
  setInputGate(track, options) { return this.command('setInputGate', track, options); }
  setParam(target, value) { return this.command('setParam', target, value); }
  getParam(target) { return this.command('getParam', target); }
  setDeviceOn(target, enabled) { return this.command('setDeviceOn', target, enabled); }
  // S2b: a sound is a Rack chain chosen by the chain selector, read back.
  rackChains(track) { return this.command('rackChains', track); }
  setRackChain(track, chain) { return this.command('setRackChain', track, chain); }
  // K2: a Rack's macro variations, read and recalled with read-back.
  rackVariations(track) { return this.command('rackVariations', track); }
  recallRackVariation(track, index) { return this.command('recallRackVariation', track, index); }
  // K3: the open Set's file path, for the saved Set's variation names.
  getSetFilePath() { return this.command('getSetFilePath'); }
  stopTracksNow(tracks) { return this.command('stopTracksNow', tracks); }
  // Series CY3: Panic and Stop's one Set-wide stop, read back on the named slots.
  stopAllClipsNow(requests) { return this.command('stopAllClipsNow', requests); }
  insertRackChain(track, chain, device) { return this.command('insertRackChain', track, chain, device); }
  // S3c: automation targets (Main, sends by return name, Rack macros) and the
  // conformance suite's own probe return, made and removed by name.
  automationTargets(track) { return this.command('automationTargets', track); }
  createReturnTrack(name) { return this.command('createReturnTrack', name); }
  deleteReturnTrackByName(name) { return this.command('deleteReturnTrackByName', name); }

  // S2d: a key is `Root Scale` as Live's control bar shows it. The bridge
  // speaks root_note integers and scale_name; this side speaks pitch-class
  // names both ways, and owns the name check — core/model/key.js is the one
  // list and the bridge cannot import it — so a root or scale Live does not
  // name is refused here as scale.root_invalid / scale.name_invalid before
  // anything reaches Live. The bridge's own read-back mismatch is
  // scale.readback.
  // Series OD: Live's session record, the overdub switch (polled read-back in the bridge).
  getSessionRecord() { return this.command('getSessionRecord'); }
  armedTracks() { return this.command('armedTracks'); }
  setSessionRecord(enabled) { return this.command('setSessionRecord', enabled); }

  async getSetScale() {
    return scaleReadback(await this.command('getSetScale'));
  }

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
    // T7: a key write turns the Scale toggle on, unless the caller restores
    // a Set's own setting (the conformance suite does).
    const scaleMode = key.scaleMode ?? true;
    if (typeof scaleMode !== 'boolean') {
      throw new AdapterError('scale.mode', 'scaleMode must be boolean when present', { scaleMode });
    }
    return scaleReadback(await this.command('setSetScale', rootNote, key.scale, scaleMode));
  }
  createAudioTrack(name) { return this.command('createAudioTrack', name); }
  createMidiTrack(name) { return this.command('createMidiTrack', name); }
  insertAudioTrack(name, index) { return this.command('insertAudioTrack', name, index); }
  ensureSceneCount(count) { return this.command('ensureSceneCount', count); }
  configureTrack(name, options) { return this.command('configureTrack', name, options); }
  configureTracks(specs) { return this.command('configureTracks', specs); }

  async provisionTracks(specs) {
    if (!Array.isArray(specs)) {
      throw new AdapterError('provision.specs', 'bulk provisioning requires a track specification array');
    }
    const dispatch = async (requested) => {
      const results = [];
      for (let index = 0; index < requested.length; index += PROVISION_BATCH_SIZE) {
        results.push(...await this.command(
          'provisionTracks',
          requested.slice(index, index + PROVISION_BATCH_SIZE),
        ));
      }
      return results;
    };
    if (!hasPeerRouting(specs)) return dispatch(specs);
    const scaffold = await dispatch(specs.map(provisioningSkeleton));
    await delay(PROVISION_ROUTE_SETTLE_MS);
    const configured = await dispatch(specs);
    return configured.map((result, index) => ({
      ...result,
      created: Boolean(scaffold[index]?.created || result.created),
    }));
  }

  inspectTrack(name) { return this.command('inspectTrack', name); }
  // V1b: `routings` opts into the per-track available-input-routing lists.
  // Off by default because preflight, provisioning and binding inspect all 27
  // rig tracks and never read them; shipping them every time crossed the Max
  // message ceiling on 2026-09-06.
  inspectTracks(names, options) { return this.command('inspectTracks', names, options); }
  configureAudioTrack(name, source) { return this.command('configureAudioTrack', name, source); }
  deleteTrackByName(name) { return this.command('deleteTrackByName', name); }
  findTracks() { return this.command('findTracks'); }
  // PF5: group tracks; preflight unfolds them so Push can follow a Source
  // inside one (Live refuses to select a track in a folded group).
  findGroupTracks() { return this.command('findGroupTracks'); }
  unfoldGroupTracks() { return this.command('unfoldGroupTracks'); }
  // Take traces (2026-09-19): read-only diagnostics the runtime's tracer samples.
  getLaunchDiagnostics() { return this.command('getLaunchDiagnostics'); }
  getDeferredHolds() { return this.command('getDeferredHolds'); }
  getTrackMeters(trackNames) { return this.command('getTrackMeters', trackNames); }
  getClipNotes(track, slot, options) { return this.command('getClipNotes', track, slot, options); }
  // Series TV: the full note read and the one composite build after a take.
  addMidiNotes(track, slot, notes) { return this.command('addMidiNotes', track, slot, notes); }
  getClipNotesAll(track, slot) { return this.command('getClipNotesAll', track, slot); }
  buildTransposedClips(track, sourceSlot, variants) {
    return this.command('buildTransposedClips', track, sourceSlot, variants);
  }
  revokeDeferredHolds(reason) { return this.command('revokeDeferredHolds', reason); }
  createResamplingTrack(name) { return this.command('createResamplingTrack', name); }

  notifyTransportListeners(transport) {
    for (const current of this.transportListeners) {
      if (current.busy) continue;
      current.busy = true;
      void Promise.resolve()
        .then(() => current.listener({ ...transport }))
        .catch(() => {})
        .finally(() => { current.busy = false; });
    }
  }

  async onBar(listener) {
    let lastBar;
    return this.onTransportTick(async (transport) => {
      if (lastBar === undefined) {
        lastBar = transport.bar;
      } else if (transport.bar !== lastBar) {
        lastBar = transport.bar;
        await listener(transport);
      }
    });
  }

  async waitForSlot(track, slot, predicate, { timeoutMs } = {}) {
    const deadline = Date.now() + (timeoutMs ?? this.slotTimeoutMs);
    let current;
    while (Date.now() < deadline) {
      current = await this.getSlot(track, slot);
      if (predicate(current)) return current;
      await delay(this.pollMs);
    }
    throw new AdapterError('slot.timeout', 'clip slot did not reach the expected state', {
      track,
      slot,
      current,
    });
  }
}
