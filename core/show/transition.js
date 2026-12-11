import { AdapterError, serializeError } from '../adapter/adapter.js';
import {
  TEMPO_READBACK_ABSOLUTE_TOLERANCE,
  numericReadbackMatches,
} from '../adapter/numeric-readback.js';
import { NO_INPUT_ROUTING, inputSubRoutingMatches } from '../setup/source-routing.js';
import { sameAssetMedia } from '../assets/media-identity.js';

function uniqueTracks(entries) {
  return [...new Map(entries.map((entry) => [entry.track, entry])).values()];
}

function usedSourceIds(bindings) {
  return new Set(Object.values(bindings?.sources ?? {}).map(({ sourceBankId }) => sourceBankId));
}

function usedLaneIds(bindings) {
  return new Set([
    ...Object.values(bindings?.sources ?? {}).flatMap(({ laneIds }) => laneIds),
    ...Object.values(bindings?.assets ?? {}).map(({ laneId }) => laneId),
  ]);
}

function assertTrackReadback(track, requested) {
  for (const property of [
    'inputRouting', 'inputSubRouting', 'outputRouting',
    'monitoringState', 'muted', 'volume',
  ]) {
    const key = property === 'monitoringState' ? 'monitorState' : property;
    let matches;
    if (property === 'inputSubRouting') {
      matches = inputSubRoutingMatches(track[property], requested[key]);
    } else if (typeof requested[key] === 'number') {
      matches = numericReadbackMatches(track[property], requested[key]);
    } else {
      matches = track[property] === requested[key];
    }
    if (requested[key] !== undefined && !matches) {
      throw new AdapterError('transition.readback', 'track preparation read-back did not match', {
        track: track.name,
        property,
        requested: requested[key],
        readback: track[property],
      });
    }
  }
}

function bulkBusVolume(adapter, incoming) {
  if (adapter.capabilities?.bulkTrackVolume !== true) return undefined;
  const bus = incoming.bindings.rig.songBus?.track;
  const target = incoming.bindings.params?.['Song Volume'];
  if (!bus || target !== `${bus}/Volume`) return undefined;
  return incoming.compiled.parts[0]?.entryState?.params?.['Song Volume'] ?? 1;
}

async function configureTrack(adapter, track, requested) {
  const readback = await adapter.configureTrack(track, requested);
  assertTrackReadback(readback, requested);
  return readback;
}

async function configureTracks(adapter, requests) {
  if (typeof adapter.configureTracks !== 'function') {
    return Promise.all(requests.map(({ name, ...requested }) => (
      configureTrack(adapter, name, requested)
    )));
  }
  const readbacks = await adapter.configureTracks(requests);
  if (!Array.isArray(readbacks) || readbacks.length !== requests.length) {
    throw new AdapterError('transition.readback', 'bulk track preparation returned wrong count', {
      expected: requests.length,
      actual: Array.isArray(readbacks) ? readbacks.length : undefined,
    });
  }
  readbacks.forEach((readback, index) => {
    const { name, ...requested } = requests[index];
    if (readback?.name !== name) {
      throw new AdapterError('transition.readback', 'bulk track preparation changed order', {
        expected: name,
        actual: readback?.name,
      });
    }
    assertTrackReadback(readback, requested);
  });
  return readbacks;
}

async function assertNoCapture(adapter, bindings) {
  const assignments = Object.values(bindings?.loops ?? {}).flatMap(Object.values);
  const slots = typeof adapter.getSlots === 'function'
    ? await adapter.getSlots(assignments.map(({ track, slot }) => ({ track, slot })))
    : await Promise.all(assignments.map(({ track, slot }) => adapter.getSlot(track, slot)));
  if (!Array.isArray(slots) || slots.length !== assignments.length) {
    throw new AdapterError(
      'transition.capture_readback',
      'capture-slot read-back count did not match the outgoing assignments',
    );
  }
  for (const [index, assignment] of assignments.entries()) {
    const slot = slots[index];
    // A triggered populated slot is a queued playback launch, not a capture.
    // It is safe—and necessary under UI lag—to supersede that launch with the
    // final reserved Stop Button. Only a recording already in progress or a
    // triggered empty mutable slot represents capture work at the boundary.
    if (slot.isRecording || (slot.isTriggered && !slot.hasClip)) {
      throw new AdapterError('transition.capture_active', 'song boundary has an active capture', {
        track: assignment.track,
        slot: assignment.slot,
      });
    }
  }
}

function outgoingLanes(bindings) {
  if (!bindings) return [];
  const activeLaneIds = usedLaneIds(bindings);
  return uniqueTracks([...bindings.rig.loopLanes, ...bindings.rig.assetLanes]
    .filter(({ id }) => activeLaneIds.has(id)));
}

async function queueOutgoingStop(adapter, bindings) {
  const lanes = outgoingLanes(bindings);
  if (lanes.length === 0) return [];
  const stops = lanes.map(({ track, stopSlot }) => ({
    track,
    slot: stopSlot,
    options: { quantization: 'bar' },
  }));
  if (typeof adapter.queueStopTracks === 'function') return adapter.queueStopTracks(stops);
  return Promise.all(stops.map(({ track, slot, options }) => (
    adapter.queueStopTrack(track, slot, options)
  )));
}

async function disarmOutgoing(adapter, bindings) {
  const lanes = outgoingLanes(bindings);
  const trackNames = lanes.map(({ track }) => track);
  if (typeof adapter.armTracks === 'function') {
    const arms = await adapter.armTracks(trackNames, false);
    if (
      !Array.isArray(arms)
      || arms.length !== trackNames.length
      || arms.some(({ track, armed }, index) => track !== trackNames[index] || armed !== false)
    ) {
      throw new AdapterError('transition.arm_readback', 'bulk lane disarm read-back did not match');
    }
  } else {
    await Promise.all(trackNames.map((track) => adapter.arm(track, false)));
  }
}

async function stopOutgoing(adapter, bindings, prequeuedStop, stopIssued = undefined) {
  if (!bindings) return;
  const issued = stopIssued ?? (prequeuedStop ? await prequeuedStop.issued : false);
  if (issued) return;
  // A finite capture can remain active throughout the lookahead and close on
  // the final boundary itself. That exceptional path cannot safely prequeue a
  // Stop Button while recording, so use the proven immediate fallback only
  // after the boundary capture guard succeeds. Ordinary transitions return
  // above and stay entirely on their reserved Stop Button rows.
  const lanes = outgoingLanes(bindings);
  await disarmOutgoing(adapter, bindings);
  await Promise.all(lanes.map(({ track }) => adapter.stopTrackNow(track)));
}

async function verifyIncomingSlots(adapter, bindings, allowedOccupiedSlots = new Set()) {
  const checks = [];
  for (const slot of [
    ...bindings.bank.captureSlots, ...(bindings.bank.variantSlots ?? []), ...(bindings.bank.rerecordSlots ?? []),
  ]) {
    const track = bindings.rig.loopLanes.find(({ id }) => id === slot.laneId)?.track;
    checks.push({ kind: 'capture', track, slot: slot.slot, laneId: slot.laneId });
  }
  for (const asset of Object.values(bindings.assets)) {
    checks.push({ kind: 'asset', ...asset });
  }
  const activeLaneIds = usedLaneIds(bindings);
  for (const lane of [...bindings.rig.loopLanes, ...bindings.rig.assetLanes]
    .filter(({ id }) => activeLaneIds.has(id))) {
    checks.push({ kind: 'stop', ...lane });
  }
  const requests = checks.map(({ track, slot, stopSlot, kind }) => ({
    track,
    slot: kind === 'stop' ? stopSlot : slot,
  }));
  const readbacks = typeof adapter.getSlots === 'function'
    ? await adapter.getSlots(requests)
    : await Promise.all(requests.map(({ track, slot }) => adapter.getSlot(track, slot)));
  if (!Array.isArray(readbacks) || readbacks.length !== checks.length) {
    throw new AdapterError('transition.slot_readback', 'bulk slot verification returned wrong count', {
      expected: checks.length,
      actual: Array.isArray(readbacks) ? readbacks.length : undefined,
    });
  }
  checks.forEach((check, index) => {
    const readback = readbacks[index];
    if (
      check.kind === 'capture'
      && readback.hasClip
      && !allowedOccupiedSlots.has(`${check.laneId}:${check.slot}`)
    ) {
      throw new AdapterError('transition.capture_occupied', 'incoming mutable slot is occupied', {
        songId: bindings.songId,
        laneId: check.laneId,
        track: check.track,
        slot: check.slot,
      });
    }
    if (check.kind === 'asset' && !readback.hasClip) {
      throw new AdapterError('transition.asset_missing', 'incoming Clip clip is missing', {
        songId: bindings.songId,
        track: check.track,
        slot: check.slot,
      });
    }
    if (
      check.kind === 'asset'
      && check.fileIdentity !== undefined
      && !sameAssetMedia(check.fileIdentity, readback.filePath)
    ) {
      throw new AdapterError('transition.asset_changed', 'incoming Clip media fingerprint changed', {
        songId: bindings.songId,
        preparedId: check.preparedId,
        track: check.track,
        slot: check.slot,
        expected: check.fileIdentity,
        actual: readback.filePath,
      });
    }
    if (check.kind === 'stop' && (readback.hasClip || !readback.hasStopButton)) {
      throw new AdapterError('transition.stop_button', 'incoming Stop Button row is unavailable', {
        songId: bindings.songId,
        track: check.track,
        slot: check.stopSlot,
      });
    }
  });
}

// S2f: `performerOpen` is the performer's monitor overlay (Source Bank ids)
// — effective = planned OR performer, so the incoming Song's own first gate
// writes never close a Source the rail holds open. The engine's controller is
// seeded with the same set, so nothing rewrites the bank afterwards. The same
// OR governs the mute (maintainer at the rig, 2026-09-09): a held Source is
// unmuted like a used one, so a Song that does not use it cannot silence it.
async function prepareRouting(adapter, incoming, outgoing, performerOpen = new Set()) {
  const bindings = incoming.bindings;
  const bus = bindings.rig.songBus?.track;
  const activeSources = new Map();
  for (const [logical, source] of Object.entries(bindings.sources)) {
    if (!activeSources.has(source.sourceBankId)) activeSources.set(source.sourceBankId, []);
    activeSources.get(source.sourceBankId).push({ logical, ...source });
  }
  const relevantSourceIds = new Set([
    ...usedSourceIds(bindings),
    ...usedSourceIds(outgoing?.bindings),
  ]);
  const relevantLaneIds = new Set([
    ...usedLaneIds(bindings),
    ...usedLaneIds(outgoing?.bindings),
  ]);
  const entryState = incoming.compiled.parts[0]?.entryState;
  const requests = [];
  for (const source of bindings.rig.sourceBank.filter(({ id }) => relevantSourceIds.has(id))) {
    const logicalSources = activeSources.get(source.id) ?? [];
    const active = logicalSources.length > 0;
    const inputEnabled = logicalSources.some(({ logical }) => (
      entryState?.sources?.[logical]?.monitor === true
    )) || performerOpen.has(source.id);
    const captureInputRouting = logicalSources[0]?.captureInputRouting
      ?? source.captureInputRouting;
    const captureInputSubRouting = logicalSources[0]?.captureInputSubRouting
      ?? source.captureInputSubRouting;
    const idleInputRouting = logicalSources[0]?.idleInputRouting
      ?? source.idleInputRouting
      ?? 'No Input';
    if (inputEnabled && !captureInputRouting) {
      throw new AdapterError('transition.capture_route', 'Monitor On requires a prepared capture input', {
        sourceBankId: source.id,
        logicalSources: logicalSources.map(({ logical }) => logical),
      });
    }
    requests.push({ name: source.track,
      ...(bus && active ? { outputRouting: bus } : {}),
      inputRouting: inputEnabled ? captureInputRouting : idleInputRouting,
      ...(inputEnabled && captureInputSubRouting ? { inputSubRouting: captureInputSubRouting } : {}),
      monitorState: 'in',
      muted: !(active || performerOpen.has(source.id)),
    });
  }
  const laneSources = new Map();
  for (const source of Object.values(bindings.sources)) {
    for (const laneId of source.laneIds) laneSources.set(laneId, source);
  }
  for (const lane of bindings.rig.loopLanes.filter(({ id }) => relevantLaneIds.has(id))) {
    const source = laneSources.get(lane.id);
    if (source && !source.captureInputRouting) {
      throw new AdapterError('transition.capture_route', 'Loop Lane requires a prepared capture input', {
        laneId: lane.id,
        sourceBankId: source.sourceBankId,
      });
    }
    requests.push({ name: lane.track,
      ...(source ? {
        inputRouting: source.captureInputRouting,
        ...(source.captureInputSubRouting
          ? { inputSubRouting: source.captureInputSubRouting }
          : {}),
        outputRouting: source.track,
      } : {
        // C11 F6-6: an unbound lane must not retain a stale capture route.
        inputRouting: NO_INPUT_ROUTING,
      }),
      monitorState: 'off',
      muted: !source,
    });
  }
  const activeAssets = new Set(Object.values(bindings.assets).map(({ laneId }) => laneId));
  for (const lane of bindings.rig.assetLanes.filter(({ id }) => relevantLaneIds.has(id))) {
    requests.push({ name: lane.track,
      ...(bus ? { outputRouting: bus } : {}),
      monitorState: 'off',
      muted: !activeAssets.has(lane.id),
    });
  }
  if (bus) {
    const volume = bulkBusVolume(adapter, incoming);
    requests.push({
      name: bus,
      inputRouting: 'No Input',
      monitorState: 'in',
      muted: false,
      ...(volume === undefined ? {} : { volume }),
    });
  }
  await configureTracks(adapter, requests);
}

async function prepareEntryAutomation(adapter, incoming) {
  const entryState = incoming.compiled.parts[0]?.entryState;
  for (const [logical, target] of Object.entries(incoming.bindings.params ?? {})) {
    if (logical === 'Song Volume' && bulkBusVolume(adapter, incoming) !== undefined) continue;
    const requested = entryState?.params?.[logical] ?? (logical === 'Song Volume' ? 1 : undefined);
    if (requested === undefined) continue;
    const readback = await adapter.setParam(target, requested);
    const matches = typeof requested === 'number'
      ? numericReadbackMatches(readback, requested)
      : readback === requested;
    if (!matches) {
      throw new AdapterError('transition.param_readback', 'entry parameter read-back did not match', {
        logical,
        target,
        requested,
        readback,
      });
    }
  }
}

// S2c: a Song's sound is the Rack chain its MIDI Source plays. The compiler
// emits one write per Source (compiled.song.sounds); it lands here, with the
// Song's other per-transition Live writes, before the count-in so the first
// note is already the new sound. S2R walk fix (2026-09-09): the chain is the
// one left unmuted — the bridge mutes the others and reads every mute back —
// with the selector parked at 0. A read-back naming another chain, or a mute
// pattern that is not exactly one unmuted chain at the sound's index, is an
// adapter error the transition reports the way it reports a failed route.
// K7 (maintainer, 2026-09-15: "Current selection"): `sound: null` is a Source with
// no sound set, and the transition writes nothing to its Rack. The T6 ruling
// (2026-09-10) played the Rack's first chain instead, which muted a layered
// Rack's layers: Live exposes no chain zones to tell layers from alternatives.
async function prepareSounds(adapter, incoming) {
  for (const { source, sound: authored } of incoming.compiled.song.sounds ?? []) {
    const track = incoming.bindings.sources?.[source]?.track;
    if (authored === null) continue;
    if (!track) {
      throw new AdapterError('transition.sound_binding', 'Source with a sound has no bound track', {
        songId: incoming.songId,
        source,
        sound: authored,
      });
    }
    const sound = authored;
    const readback = await adapter.setRackChain(track, sound);
    const chainIndex = readback?.chains?.indexOf(sound) ?? -1;
    const mutesSelectSound = Array.isArray(readback?.muted)
      && chainIndex >= 0
      && readback.muted.every((muted, index) => muted === (index !== chainIndex));
    if (readback?.chain !== sound || !mutesSelectSound || readback.selector !== 0) {
      throw new AdapterError('transition.sound_readback', 'Rack chain read-back did not match', {
        songId: incoming.songId,
        source,
        track,
        sound,
        readback,
      });
    }
  }
}

// K4 (Series K; the maintainer's worked examples, 2026-09-15): a Song's variation is a
// Rack macro variation recalled on the Source's track after the sounds (so a
// variation that moves a Chain-Selector-mapped macro cannot undo the chain
// choice) and before the key. The index is read back. Live exposes no
// snapshot values, so when the saved Set holds exactly as many variations as
// Live reports, every macro it shows mapped must equal that variation's saved
// value; otherwise (never saved, or saved before the Rack changed) the index
// alone is the proof. A Source with no variation compiles to nothing and the
// Rack keeps whatever the last Song left.
async function prepareVariations(adapter, incoming, savedVariations) {
  const recalls = incoming.compiled.song.variations ?? [];
  if (recalls.length === 0) return;
  const tracks = recalls.map(({ source, variation }) => {
    const track = incoming.bindings.sources?.[source]?.track;
    if (!track) {
      throw new AdapterError('transition.variation_binding', 'Source with a variation has no bound track', {
        songId: incoming.songId, source, variation,
      });
    }
    return track;
  });
  const saved = savedVariations ? await savedVariations([...new Set(tracks)]) : new Map();
  for (const [index, { source, variation }] of recalls.entries()) {
    const track = tracks[index];
    const readback = await adapter.recallRackVariation(track, variation);
    const failed = (details) => new AdapterError('transition.variation_readback', 'Rack variation read-back did not match', {
      songId: incoming.songId, source, track, variation, ...details,
    });
    if (readback?.index !== variation || readback?.selectedVariationIndex !== variation) {
      throw failed({ selectedVariationIndex: readback?.selectedVariationIndex });
    }
    const savedRack = saved.get(track);
    if (!savedRack || savedRack.variations.length !== readback.variationCount) continue;
    const values = savedRack.variations[variation].macroValues;
    const mismatched = readback.macros
      .filter(({ index: macro, value }) => savedRack.mappedMacros.includes(macro)
        && values[macro] !== undefined && !numericReadbackMatches(value, values[macro]))
      .map(({ index: macro, value }) => ({ index: macro, expected: values[macro], actual: value }));
    if (mismatched.length > 0) throw failed({ mismatched });
  }
}

// S2d: a Song's key is the Set's scale, `Root Scale` as the control bar
// shows it (compiled.song.key). It lands here after the sounds and before the
// count-in so Push's pads are in the right key before the first note; a Song
// with no key leaves the Set alone. The bridge reads root_note and
// scale_name back; a read-back on another key fails the transition the way a
// failed route write does.
async function prepareKey(adapter, incoming) {
  const key = incoming.compiled.song.key;
  if (!key) return;
  const readback = await adapter.setSetScale({ root: key.root, scale: key.scale });
  // T7: and Scale mode on, read back, or Push's pads are not in the key.
  if (readback?.root !== key.root || readback?.scale !== key.scale || readback?.scaleMode !== true) {
    throw new AdapterError('transition.key_readback', 'Set scale read-back did not match', {
      songId: incoming.songId,
      key: { root: key.root, scale: key.scale },
      readback,
    });
  }
}

async function applyTransport(adapter, incoming, hud, beat) {
  if (typeof adapter.setTimeSignature === 'function') {
    const requested = incoming.compiled.song.timeSig;
    const meter = await adapter.setTimeSignature(requested.num, requested.den);
    if (meter.sigNum !== requested.num || meter.sigDen !== requested.den) {
      throw new AdapterError('transition.meter_readback', 'time-signature read-back did not match', {
        requested,
        readback: meter,
      });
    }
  }
  const tempo = await adapter.setTempo(incoming.compiled.song.bpm);
  if (!numericReadbackMatches(
    tempo,
    incoming.compiled.song.bpm,
    TEMPO_READBACK_ABSOLUTE_TOLERANCE,
  )) {
    throw new AdapterError('transition.tempo_readback', 'tempo read-back did not match', {
      requested: incoming.compiled.song.bpm,
      readback: tempo,
    });
  }
  hud.emit('transitionTempo', { songId: incoming.songId, tempo }, beat);
}

async function rollback(adapter, bindings) {
  const errors = [];
  const attempt = async (operation) => {
    try { await operation(); } catch (error) { errors.push(error); }
  };
  for (const source of bindings?.rig?.sourceBank ?? []) {
    await attempt(() => configureTrack(adapter, source.track, {
      inputRouting: source.idleInputRouting ?? 'No Input',
      monitorState: 'in',
      muted: true,
    }));
  }
  for (const lane of [
    ...(bindings?.rig?.loopLanes ?? []),
    ...(bindings?.rig?.assetLanes ?? []),
  ]) {
    await attempt(() => adapter.stopTrackNow(lane.track));
    await attempt(() => adapter.arm(lane.track, false));
  }
  if (bindings?.rig?.songBus?.track) {
    await attempt(() => configureTrack(adapter, bindings.rig.songBus.track, {
      inputRouting: 'No Input',
      monitorState: 'in',
      muted: true,
    }));
  }
  await attempt(() => adapter.setMetronome(false));
  return errors.map((error) => serializeError(error, {
    defaultCode: 'transition.rollback',
    defaultMessage: 'Transition rollback failed',
  }));
}

export class TransitionCoordinator {
  constructor({ adapter, hud, savedVariations }) {
    this.adapter = adapter;
    this.hud = hud;
    // K4: (trackNames) => Map<track, saved Rack variations | null>, read from
    // the saved Set on every recall; absent means the index alone is the proof.
    this.savedVariations = savedVariations;
    this.lastMetrics = undefined;
    this.prequeuedStops = new Map();
    this.finishPhase = null;
  }

  prequeueStop(bindings, incoming, allowedOccupiedSlots = new Set()) {
    if (!bindings?.songId) return Promise.resolve([]);
    if (!this.prequeuedStops.has(bindings.songId)) {
      let resolveIssued;
      let rejectIssued;
      const issued = new Promise((resolve, reject) => {
        resolveIssued = resolve;
        rejectIssued = reject;
      });
      const readback = (async () => {
        try {
          await assertNoCapture(this.adapter, bindings);
        } catch (error) {
          if (error?.code === 'transition.capture_active') {
            resolveIssued(false);
            return null;
          }
          rejectIssued(error);
          throw error;
        }
        try {
          await disarmOutgoing(this.adapter, bindings);
          const result = await queueOutgoingStop(this.adapter, bindings);
          resolveIssued(true);
          return result;
        } catch (error) {
          rejectIssued(error);
          throw error;
        }
      })();
      const slotVerification = incoming?.bindingStatus === 'ready'
        ? issued.then((stopWasIssued) => (
          stopWasIssued
            ? verifyIncomingSlots(this.adapter, incoming.bindings, allowedOccupiedSlots)
            : undefined
        ))
        : undefined;
      const pending = {
        issued,
        readback,
        incomingSongId: incoming?.songId,
        slotVerification,
      };
      this.prequeuedStops.set(bindings.songId, pending);
      void issued.catch(() => {});
      void slotVerification?.catch(() => {});
      void readback.then((result) => {
        if (result === null && this.prequeuedStops.get(bindings.songId) === pending) {
          this.prequeuedStops.delete(bindings.songId);
        }
      }).catch(() => {});
    }
    // The final-boundary callback needs to know that capture was clear, lanes
    // were disarmed, and the Stop Buttons were issued. Its lifecycle must not
    // inherit the later polling promise: by then an incoming song may already
    // be playing on the same fixed lanes, making the old acknowledgement both
    // obsolete and actively misleading.
    return this.prequeuedStops.get(bindings.songId).issued;
  }

  async execute({
    outgoing,
    incoming,
    startIncoming,
    beat: observedBeat,
    allowedOccupiedSlots = new Set(),
    performerOpen = new Set(),
  }) {
    if (incoming?.bindings?.mode !== 'fixed') {
      throw new AdapterError(
        'transition.binding_mode',
        'song transition requires cached fixed-Rig bindings',
        { songId: incoming?.songId, mode: incoming?.bindings?.mode },
      );
    }
    const phases = {};
    const measure = async (name, operation) => {
      const startedAt = performance.now();
      try {
        return await operation();
      } finally {
        phases[name] = performance.now() - startedAt;
      }
    };
    const startedAt = performance.now();
    let preparationMs;
    const beat = Number.isFinite(observedBeat)
      ? observedBeat
      : (await measure('transportRead', () => this.adapter.getTransport())).beats;
    this.hud.emit('songTransition', {
      from: outgoing?.songId ?? null,
      to: incoming.songId,
    }, beat);
    try {
      if (incoming.bindingStatus !== 'ready') {
        throw new AdapterError('transition.binding', 'incoming song bindings are not cached and ready', {
          songId: incoming.songId,
          status: incoming.bindingStatus,
        });
      }
      const prequeuedStop = outgoing?.bindings
        ? this.prequeuedStops.get(outgoing.bindings.songId)
        : undefined;
      let stopIssued = false;
      if (outgoing?.bindings) {
        stopIssued = prequeuedStop
          ? await measure('captureGuard', () => prequeuedStop.issued)
          : await measure('captureGuard', async () => {
            await assertNoCapture(this.adapter, outgoing.bindings);
            return false;
          });
      }
      const prequeuedSlotVerification = (
        stopIssued
        && prequeuedStop?.incomingSongId === incoming.songId
      ) ? prequeuedStop.slotVerification : undefined;
      await measure('stopOutgoing', () => stopOutgoing(
        this.adapter,
        outgoing?.bindings,
        prequeuedStop,
        stopIssued,
      ));
      if (outgoing?.bindings) this.prequeuedStops.delete(outgoing.bindings.songId);
      await Promise.all([
        measure('routing', () => prepareRouting(this.adapter, incoming, outgoing, performerOpen)),
        measure('transportApply', () => applyTransport(this.adapter, incoming, this.hud, beat)),
        measure('slotVerify', () => (
          prequeuedSlotVerification
          ?? verifyIncomingSlots(this.adapter, incoming.bindings, allowedOccupiedSlots)
        )),
      ]);
      await measure('automation', () => prepareEntryAutomation(this.adapter, incoming));
      await measure('sounds', () => prepareSounds(this.adapter, incoming));
      await measure('variations', () => prepareVariations(this.adapter, incoming, this.savedVariations));
      await measure('key', () => prepareKey(this.adapter, incoming));
      this.hud.emit('transitionPrepared', { songId: incoming.songId }, beat);
      preparationMs = performance.now() - startedAt;
      const result = await measure('startIncoming', startIncoming);
      this.lastMetrics = {
        totalMs: performance.now() - startedAt,
        preparationMs,
        phases,
      };
      return result;
    } catch (cause) {
      preparationMs ??= performance.now() - startedAt;
      const rollbackErrors = await measure('rollback', () => rollback(this.adapter, incoming.bindings));
      this.lastMetrics = {
        totalMs: performance.now() - startedAt,
        preparationMs,
        phases,
        failed: true,
      };
      throw new AdapterError('transition.failed', 'song transition rolled back safely', {
        cause: serializeError(cause, {
          defaultCode: 'transition.cause',
          defaultMessage: 'Transition preparation failed',
        }),
        rollbackErrors,
        from: outgoing?.songId ?? null,
        to: incoming.songId,
      });
    }
  }

  async finish(bindings, { stopped = false, performerBanks = [], incomingBindings } = {}) {
    if (stopped) {
      // Series CY3, decision 6: ShowEngine.stop() ran Panic first — one
      // Set-wide stop, every lane disarmed — so the capture guard, the
      // per-lane stop and the disarm are not repeated, and only the Source
      // Bank entries the Song used (plus any the performer holds) are
      // rewritten, not all twelve. A Stop inside a transition also idles the
      // incoming Song's Sources, which its routing pass may have opened.
      const used = new Set([bindings, incomingBindings]
        .flatMap((songBindings) => Object.values(songBindings?.sources ?? {}))
        .map(({ track }) => track));
      const held = new Set(performerBanks);
      this.finishPhase = 'source-monitoring';
      await configureTracks(this.adapter, bindings.rig.sourceBank
        .filter(({ id, track }) => used.has(track) || held.has(id))
        .map((source) => ({
          name: source.track,
          inputRouting: source.idleInputRouting ?? 'No Input',
          monitorState: 'in',
          muted: true,
        })));
      this.finishPhase = 'complete';
      return;
    }
    this.finishPhase = 'capture-guard';
    const prequeuedStop = this.prequeuedStops.get(bindings.songId);
    const stopIssued = prequeuedStop ? await prequeuedStop.issued : false;
    if (!stopIssued) await assertNoCapture(this.adapter, bindings);
    this.finishPhase = 'stop-outgoing';
    await stopOutgoing(this.adapter, bindings, prequeuedStop, stopIssued);
    this.prequeuedStops.delete(bindings.songId);
    this.finishPhase = 'source-monitoring';
    await configureTracks(this.adapter, bindings.rig.sourceBank.map((source) => ({
      name: source.track,
      inputRouting: source.idleInputRouting ?? 'No Input',
      monitorState: 'in',
      muted: true,
    })));
    this.finishPhase = 'complete';
  }
}
