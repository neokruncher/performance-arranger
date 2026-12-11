import { AdapterError } from '../adapter/adapter.js';
import { BINDING_STATUS, resolveBinding } from './binding.js';
import { classifyCaptureInputRoute } from './source-routing.js';
import { sameAssetMedia } from '../assets/media-identity.js';

function issue(code, message, details = {}) {
  return { code, message, details };
}

async function inspectTracks(adapter, names) {
  if (names.length === 0) return [];
  const tracks = typeof adapter.inspectTracks === 'function'
    ? await adapter.inspectTracks(names)
    : await Promise.all(names.map((name) => adapter.inspectTrack(name)));
  if (!Array.isArray(tracks) || tracks.length !== names.length) {
    throw new AdapterError('preflight.readback', 'bulk track read-back returned wrong track count', {
      expected: names.length,
      actual: Array.isArray(tracks) ? tracks.length : undefined,
    });
  }
  return tracks;
}

async function getSlots(adapter, requests) {
  if (requests.length === 0) return [];
  const slots = typeof adapter.getSlots === 'function'
    ? await adapter.getSlots(requests)
    : await Promise.all(requests.map(({ track, slot }) => adapter.getSlot(track, slot)));
  if (!Array.isArray(slots) || slots.length !== requests.length) {
    throw new AdapterError('preflight.readback', 'bulk slot read-back returned wrong slot count', {
      expected: requests.length,
      actual: Array.isArray(slots) ? slots.length : undefined,
    });
  }
  return slots;
}

function createBatchedReader(readMany, keyFor, initial = []) {
  const cache = new Map();
  for (const { request, value } of initial) {
    cache.set(keyFor(request), Promise.resolve(value));
  }
  let queued = new Map();
  let scheduled = false;
  const flush = async () => {
    scheduled = false;
    const batch = [...queued.values()];
    queued = new Map();
    try {
      const values = await readMany(batch.map(({ request }) => request));
      batch.forEach(({ resolve }, index) => resolve(values[index]));
    } catch (error) {
      batch.forEach(({ reject }) => reject(error));
    }
  };
  return (requests) => Promise.all(requests.map((request) => {
    const key = keyFor(request);
    if (!cache.has(key)) {
      let resolve;
      let reject;
      const promise = new Promise((resolvePromise, rejectPromise) => {
        resolve = resolvePromise;
        reject = rejectPromise;
      });
      cache.set(key, promise);
      queued.set(key, { request, resolve, reject });
      if (!scheduled) {
        scheduled = true;
        queueMicrotask(flush);
      }
    }
    return cache.get(key);
  }));
}

/** Share and batch immutable Live reads across one complete preflight. */
export function createPreflightReadCache(adapter, {
  tracks,
  slotReadbacks = [],
} = {}) {
  let tracksPromise = tracks ? Promise.resolve(tracks) : null;
  return {
    findTracks() {
      tracksPromise ??= adapter.findTracks();
      return tracksPromise;
    },
    inspectTracks: createBatchedReader(
      (names) => inspectTracks(adapter, names),
      (name) => name,
    ),
    getSlots: createBatchedReader(
      (requests) => getSlots(adapter, requests),
      ({ track, slot }) => `${track}\u0000${slot}`,
      slotReadbacks,
    ),
  };
}

function preflightReads(adapter, readCache) {
  return readCache ?? {
    findTracks: () => adapter.findTracks(),
    inspectTracks: (names) => inspectTracks(adapter, names),
    getSlots: (requests) => getSlots(adapter, requests),
  };
}

function findDevice(track, requirement) {
  return (track.devices ?? []).find((device) => (
    (!requirement.name || device.name === requirement.name)
    && (!requirement.className || device.className === requirement.className)
  ));
}

export async function proveConcurrentArm(adapter, trackNames) {
  const names = [...new Set(trackNames)];
  const before = new Map();
  try {
    for (const name of names) before.set(name, (await adapter.inspectTrack(name)).armed);
    for (const name of names) await adapter.arm(name, true);
    const readback = await Promise.all(names.map((name) => adapter.inspectTrack(name)));
    return {
      ok: readback.every(({ armed }) => armed),
      tracks: readback.map(({ name, armed }) => ({ name, armed })),
    };
  } finally {
    await Promise.all([...before].map(([name, armed]) => adapter.arm(name, armed).catch(() => {})));
  }
}

function bindingIssue(resolution) {
  const code = {
    [BINDING_STATUS.repairCandidate]: 'binding.repair_required',
    [BINDING_STATUS.ambiguous]: 'binding.ambiguous',
    [BINDING_STATUS.typeMismatch]: 'binding.type',
    [BINDING_STATUS.missing]: 'binding.missing',
  }[resolution.status] ?? 'binding.invalid';
  return issue(code, `binding ${resolution.binding.alias} is ${resolution.status}`, {
    binding: resolution.binding,
  });
}

function requireFixedSetup(setup) {
  if (
    setup?.plan?.kind !== 'fixed-rig'
    || !Array.isArray(setup.bindings)
    || !setup.slotBanks?.bySong
  ) {
    throw new AdapterError('preflight.setup', 'fixed-pool preflight requires Rig provisioning output');
  }
}

function expectedTrack(requirement, specs) {
  if (requirement.trackId) return specs.get(requirement.trackId)?.expectedName;
  return requirement.track;
}

async function inspectRequirementTrack(adapter, requirement, specs, inspected, issues) {
  const trackName = expectedTrack(requirement, specs);
  if (!trackName) {
    issues.push(issue('track.missing', 'required prepared track is not in the Rig Profile', {
      requirement,
    }));
    return null;
  }
  if (inspected.has(trackName)) return inspected.get(trackName);
  try {
    const track = await adapter.inspectTrack(trackName);
    inspected.set(trackName, track);
    return track;
  } catch (error) {
    issues.push(issue('track.missing', 'required prepared track is missing', {
      track: trackName,
      adapterCode: error?.code,
    }));
    return null;
  }
}

/** Validate the physical fixed rig independently of any selected song. */
export async function preflightRig(adapter, setup, {
  requiredDevices = [],
  requiredParameters = [],
  checkConcurrentArm = false,
  readCache,
} = {}) {
  requireFixedSetup(setup);
  const reads = preflightReads(adapter, readCache);
  const issues = [];
  if (setup.plan.topology !== 'flat') {
    issues.push(issue('topology.unsupported', 'only the M0A-proven flat topology is supported', {
      topology: setup.plan.topology,
    }));
  }
  const tracks = await reads.findTracks();
  const specs = new Map(setup.plan.tracks.map((spec) => [spec.alias, spec]));
  const resolutions = setup.bindings.map((binding) => resolveBinding(binding, tracks));
  const inspected = new Map();
  const boundResolutions = resolutions.filter(({ status }) => status === BINDING_STATUS.bound);
  const inspectedTracks = await reads.inspectTracks(boundResolutions.map(({ track }) => track.name));
  boundResolutions.forEach((resolution, index) => {
    inspected.set(resolution.track.name, inspectedTracks[index]);
  });
  const stopRequests = [];
  const stopSpecs = [];

  for (const resolution of resolutions) {
    if (resolution.status !== BINDING_STATUS.bound) {
      issues.push(bindingIssue(resolution));
      continue;
    }
    const spec = specs.get(resolution.binding.alias);
    const track = inspected.get(resolution.track.name);
    if (spec.role === 'Loop' && !track.canBeArmed) {
      issues.push(issue('track.unarmable', 'prepared capture lane cannot be armed', {
        track: track.name,
        role: spec.role,
      }));
    }
    if (track.isFrozen) {
      issues.push(issue('track.frozen', 'prepared Rig track is frozen', { track: track.name }));
    }
    if (track.muted !== spec.muted) {
      issues.push(issue('track.mute', 'Rig track mute state differs from its prepared state', {
        track: track.name,
        expected: spec.muted,
        actual: track.muted,
      }));
    }
    if (track.monitoringState !== spec.monitorState) {
      issues.push(issue('track.monitor', 'Rig track monitor state differs from its prepared state', {
        track: track.name,
        expected: spec.monitorState,
        actual: track.monitoringState,
      }));
    }
    for (const [property, code] of [
      ['inputRouting', 'routing.input'],
      ['inputSubRouting', 'routing.input_sub'],
      ['outputRouting', 'routing.output'],
    ]) {
      if (spec[property] && track[property] !== spec[property]) {
        issues.push(issue(code, 'Rig track routing differs from its prepared state', {
          track: track.name,
          expected: spec[property],
          actual: track[property],
        }));
      }
    }
    if (spec.role === 'Source' && track.thru !== false) {
      issues.push(issue('source.active', 'prepared Source Bank entry is not idle', {
        track: track.name,
        thru: track.thru,
      }));
    }
    for (const stopSlot of spec.stopSlots) {
      stopRequests.push({ track: track.name, slot: stopSlot });
      stopSpecs.push({ track: track.name, slot: stopSlot });
    }
  }

  const stopReadbacks = await reads.getSlots(stopRequests);
  stopReadbacks.forEach((slot, index) => {
    const expected = stopSpecs[index];
    if (slot.hasClip || !slot.hasStopButton) {
      issues.push(issue('slot.stop_button', 'reserved Stop Button row is unavailable', expected));
    }
  });

  const detailedRequirements = [...requiredDevices, ...requiredParameters];
  for (const requirement of detailedRequirements) {
    const trackName = expectedTrack(requirement, specs);
    if (trackName && inspected.has(trackName) && !inspected.get(trackName).devices) {
      inspected.set(trackName, await adapter.inspectTrack(trackName));
    }
  }

  for (const requirement of requiredDevices) {
    const track = await inspectRequirementTrack(adapter, requirement, specs, inspected, issues);
    if (track && !findDevice(track, requirement)) {
      issues.push(issue('device.missing', 'required prepared device/plugin is missing', { requirement }));
    }
  }
  for (const requirement of requiredParameters) {
    const track = await inspectRequirementTrack(adapter, requirement, specs, inspected, issues);
    if (!track) continue;
    const device = findDevice(track, requirement);
    const parameter = device?.parameters?.find(({ originalName }) => (
      originalName === requirement.originalName
    ));
    if (!parameter) {
      issues.push(issue('param.missing', 'required prepared instance parameter is missing', {
        requirement,
      }));
    }
  }

  if (checkConcurrentArm) {
    const armTracks = setup.plan.tracks
      .filter(({ role }) => role === 'Loop')
      .map(({ expectedName }) => expectedName);
    try {
      const proof = await proveConcurrentArm(adapter, armTracks);
      if (!proof.ok) issues.push(issue('arm.concurrent', 'Loop Lanes cannot remain armed', proof));
    } catch (error) {
      issues.push(issue('arm.concurrent', 'concurrent-arm proof failed', {
        adapterCode: error?.code,
        message: error?.message,
      }));
    }
  }

  issues.sort((left, right) => left.code.localeCompare(right.code));
  return {
    ok: issues.length === 0,
    topology: setup.plan.topology,
    resolutions,
    issues,
  };
}

function usedRigIds(compiled) {
  return [...new Set([
    ...Object.values(compiled.sourceBindings ?? {}).flatMap(({ sourceBankId, laneIds }) => (
      [sourceBankId, ...laneIds]
    )),
    ...Object.values(compiled.assetBindings ?? {}).map(({ laneId }) => laneId),
  ])];
}

function validateSongRigReferences(compiled, specs, issues) {
  for (const source of compiled?.song?.sources ?? []) {
    const binding = compiled.sourceBindings?.[source.alias];
    const sourceSpec = specs.get(binding?.sourceBankId);
    if (!sourceSpec || sourceSpec.role !== 'Source') {
      issues.push(issue('source.missing', 'Source selects a missing prepared Source Bank entry', {
        source: source.alias,
        sourceBankId: binding?.sourceBankId,
      }));
    } else if (sourceSpec.type !== source.type) {
      issues.push(issue('source.type', 'Source Bank type is incompatible with the Source', {
        source: source.alias,
        expected: source.type,
        actual: sourceSpec.type,
      }));
    }
    const needsCaptureInput = (compiled.parts ?? []).some((part) => part.events.some((event) => (
      event.source === source.alias
      && ['recordLoop', 'monitorOn'].includes(event.kind)
    )));
    if (needsCaptureInput && !sourceSpec?.captureInputRouting) {
      issues.push(issue(
        'capture.routing_missing',
        'Source requires a prepared capture input route',
        { source: source.alias, sourceBankId: binding?.sourceBankId },
      ));
    } else if (
      needsCaptureInput
      && classifyCaptureInputRoute(sourceSpec.captureInputRouting).knownIncompatible
    ) {
      issues.push(issue(
        'capture.routing_incompatible',
        'Source capture input route is known to be incompatible',
        {
          source: source.alias,
          sourceBankId: binding?.sourceBankId,
          inputRouting: sourceSpec.captureInputRouting,
        },
      ));
    }
    for (const laneId of binding?.laneIds ?? []) {
      const lane = specs.get(laneId);
      if (!lane || lane.role !== 'Loop') {
        issues.push(issue('lane.missing', 'Source selects a missing Loop Lane', {
          source: source.alias,
          laneId,
        }));
      } else if (lane.type !== source.type) {
        issues.push(issue('lane.type', 'Loop Lane type is incompatible with the Source', {
          source: source.alias,
          laneId,
          expected: source.type,
          actual: lane.type,
        }));
      }
    }
  }
  for (const asset of compiled?.song?.assets ?? []) {
    const slot = compiled.assetBindings?.[asset.alias];
    const lane = specs.get(slot?.laneId);
    if (!lane || lane.role !== 'Asset') {
      issues.push(issue('asset.lane_missing', 'Clip selects a missing prerecorded Clip Lane', {
        asset: asset.alias,
        laneId: slot?.laneId,
      }));
    }
  }
}

// S2c: a Source whose sound the Rack no longer holds is marked the way a
// vanished capture route is (capture.routing_missing above): the issue names
// the track and the chain so the failure panel can print both. A track with
// no Instrument Rack at all holds no chain either.
async function preflightSounds(adapter, compiled, boundNames, issues) {
  for (const { source, sound } of compiled?.song?.sounds ?? []) {
    // K7: no sound set writes nothing, so there is nothing to check.
    if (sound === null) continue;
    const sourceBankId = compiled.sourceBindings?.[source]?.sourceBankId;
    const track = boundNames.get(sourceBankId);
    if (!track) continue;
    let chains = [];
    try {
      ({ chains } = await adapter.rackChains(track));
    } catch (error) {
      if (error?.code !== 'rack.missing') throw error;
    }
    if (!chains.includes(sound)) {
      issues.push(issue('sound_missing', 'the Rack on the Source track holds no chain by this name', {
        source, sourceBankId, track, sound, chains: [...chains],
      }));
    }
  }
}

// K4: a Song's variation must be an index the Source's Rack holds, and the
// Rack must map its macros to something (a recall moves only mapped macros).
// Worded and shaped the way sound_missing is.
async function preflightVariations(adapter, compiled, boundNames, issues) {
  for (const { source, variation } of compiled?.song?.variations ?? []) {
    const sourceBankId = compiled.sourceBindings?.[source]?.sourceBankId;
    const track = boundNames.get(sourceBankId);
    if (!track) continue;
    let rack = { variationCount: 0, hasMacroMappings: false };
    try {
      rack = await adapter.rackVariations(track);
    } catch (error) {
      if (error?.code !== 'rack.missing') throw error;
    }
    const details = { source, sourceBankId, track, variation, variationCount: rack.variationCount };
    if (variation >= rack.variationCount) {
      issues.push(issue('variation_missing', 'the Rack on the Source track has no variation at this index', details));
    }
    if (rack.variationCount > 0 && !rack.hasMacroMappings) {
      issues.push(issue('variation_unmapped', 'the Rack on the Source track maps no macro, so a variation recalls nothing', details));
    }
  }
}

// S3c: a target the Set does not have is refused at drop, and flagged here if
// it disappears later (a return renamed or deleted, a macro renamed). Every
// automation target in the S3c shapes — `<Source alias>/…`, `Song Bus/volume`,
// `Main/volume` — is read through the adapter on the track its Source is
// bound to, and a missing one is named by the Source, in words.
async function preflightAutomation(adapter, compiled, setup, boundNames, issues) {
  const aliases = Object.keys(compiled?.sourceBindings ?? {}).sort((left, right) => right.length - left.length);
  const songBus = setup.plan.tracks.find(({ role }) => role === 'Song-Bus')?.expectedName;
  const targets = new Set((compiled?.parts ?? []).flatMap(({ events }) => events)
    .filter(({ kind, target }) => ['setParam', 'rampParam'].includes(kind) && typeof target === 'string')
    .map(({ target }) => target));
  for (const target of targets) {
    const alias = aliases.find((candidate) => target.startsWith(`${candidate}/`));
    let resolved;
    if (target === 'Main/volume') resolved = target;
    else if (target === 'Song Bus/volume' && songBus) resolved = `${songBus}/volume`;
    else if (alias) {
      const track = boundNames.get(compiled.sourceBindings[alias].sourceBankId);
      if (!track) continue;
      resolved = `${track}${target.slice(alias.length)}`;
    } else continue;
    try {
      await adapter.getParam(resolved);
    } catch (error) {
      if (error?.code !== 'param.missing' && error?.code !== 'rack.missing') throw error;
      const [, kind, ...rest] = target.split('/');
      const name = rest.join('/');
      const message = kind === 'send'
        ? `${alias} · Send · ${name}: the Set has no return named ${name}`
        : kind === 'macro'
          ? `${alias} · Macro · ${name}: the Rack has no macro named ${name}`
          : `${target}: ${error.message}`;
      issues.push(issue('param.missing', message, { target, resolvedTarget: resolved, ...(alias ? { source: alias } : {}) }));
    }
  }
}

async function preflightFixedSong(adapter, compiled, setup, {
  requiredAssets = [],
  expectedRoutes = {},
  requireNextSong = false,
  nextSongId,
  cachedSongIds = setup.slotBanks.songOrder,
  allowOccupiedCaptureSlots = false,
  readCache,
} = {}) {
  requireFixedSetup(setup);
  const reads = preflightReads(adapter, readCache);
  const issues = (compiled?.errors ?? []).map((error) => (
    issue('plan.invalid', error.message, { error })
  ));
  const bank = setup.slotBanks.bySong[compiled?.song?.id];
  if (!bank) {
    issues.push(issue('slot_bank.missing', 'selected song has no cached Session-row bank', {
      songId: compiled?.song?.id,
    }));
  }
  const specs = new Map(setup.plan.tracks.map((spec) => [spec.alias, spec]));
  validateSongRigReferences(compiled, specs, issues);
  const tracks = await reads.findTracks();
  const resolutions = [];
  const boundNames = new Map();
  const occupiedCaptures = [];
  for (const rigId of usedRigIds(compiled ?? {})) {
    const binding = setup.bindings.find(({ alias }) => alias === rigId)
      ?? setup.bindingTable?.[rigId];
    if (!binding) {
      issues.push(issue('binding.missing', 'song references a Rig entry with no cached binding', { rigId }));
      continue;
    }
    const resolution = resolveBinding(binding, tracks);
    resolutions.push(resolution);
    if (resolution.status !== BINDING_STATUS.bound) issues.push(bindingIssue(resolution));
    else boundNames.set(rigId, resolution.track.name);
  }

  if (bank) {
    const slotChecks = [];
    for (const capture of [...bank.captureSlots, ...(bank.variantSlots ?? []), ...bank.rerecordSlots]) {
      const track = boundNames.get(capture.laneId);
      if (!track) continue;
      slotChecks.push({ kind: 'capture', track, slot: capture.slot, capture });
    }
    const requirements = new Map(requiredAssets.map((asset) => [asset.asset ?? asset.alias, asset]));
    for (const [alias, asset] of Object.entries(compiled.assetBindings ?? {})) {
      const track = boundNames.get(asset.laneId);
      if (!track) continue;
      slotChecks.push({
        kind: 'asset',
        track,
        slot: asset.slot,
        asset: { ...asset, asset: alias },
        requirement: requirements.get(alias) ?? {},
      });
    }
    for (const [laneId, stopSlot] of Object.entries(bank.stopSlots)) {
      const binding = setup.bindings.find(({ alias }) => alias === laneId)
        ?? setup.bindingTable?.[laneId];
      if (!binding) continue;
      const resolution = resolveBinding(binding, tracks);
      if (resolution.status !== BINDING_STATUS.bound) continue;
      slotChecks.push({
        kind: 'stop',
        laneId,
        track: resolution.track.name,
        slot: stopSlot,
      });
    }
    const slotReadbacks = await reads.getSlots(
      slotChecks.map(({ track, slot }) => ({ track, slot })),
    );
    slotReadbacks.forEach((slot, index) => {
      const check = slotChecks[index];
      if (check.kind === 'capture' && slot.hasClip) {
        occupiedCaptures.push({
          ...check.capture,
          track: check.track,
          slot: check.slot,
        });
      }
      if (check.kind === 'capture' && slot.hasClip && !allowOccupiedCaptureSlots) {
        issues.push(issue('slot.capture_occupied', 'mutable capture slot is not empty', {
          songId: bank.songId,
          source: check.capture.source,
          ...(check.capture.loop ? { loop: check.capture.loop } : { rerecord: true }),
          track: check.track,
          slot: check.slot,
        }));
      } else if (check.kind === 'asset' && !slot.hasClip) {
        issues.push(issue('clip.missing', 'required prerecorded clip is missing', {
          asset: check.asset.asset,
          track: check.track,
          slot: check.slot,
        }));
      } else if (
        check.kind === 'asset'
        && check.requirement.name
        && slot.name !== check.requirement.name
      ) {
        issues.push(issue('clip.name', 'prerecorded clip has the wrong name', {
          asset: check.asset.asset,
          expected: check.requirement.name,
          actual: slot.name,
        }));
      } else if (
        check.kind === 'asset'
        && check.requirement.filePath
        && slot.filePath !== check.requirement.filePath
      ) {
        issues.push(issue('clip.file', 'prerecorded clip has the wrong file', {
          asset: check.asset.asset,
          expected: check.requirement.filePath,
          actual: slot.filePath,
        }));
      } else if (
        check.kind === 'asset'
        && check.asset.fileIdentity !== undefined
        && !sameAssetMedia(check.asset.fileIdentity, slot.filePath)
      ) {
        issues.push(issue('asset.changed', 'prerecorded Clip contains different media', {
          asset: check.asset.asset,
          preparedId: check.asset.preparedId,
          expected: check.asset.fileIdentity,
          actual: slot.filePath,
        }));
      } else if (check.kind === 'stop' && (slot.hasClip || !slot.hasStopButton)) {
        issues.push(issue('slot.stop_button', 'song Stop Button row is unavailable', {
          laneId: check.laneId,
          track: check.track,
          slot: check.slot,
        }));
      }
    });
  }

  await preflightSounds(adapter, compiled, boundNames, issues);
  await preflightVariations(adapter, compiled, boundNames, issues);
  await preflightAutomation(adapter, compiled, setup, boundNames, issues);

  for (const [rigId, route] of Object.entries(expectedRoutes)) {
    let trackName = boundNames.get(rigId);
    if (!trackName) {
      const binding = setup.bindings.find(({ alias }) => alias === rigId)
        ?? setup.bindingTable?.[rigId];
      if (binding) {
        const resolution = resolveBinding(binding, tracks);
        if (resolution.status === BINDING_STATUS.bound) trackName = resolution.track.name;
      }
    }
    if (!trackName) continue;
    const [track] = await reads.inspectTracks([trackName]);
    for (const [property, code] of [
      ['inputRouting', 'routing.input'],
      ['inputSubRouting', 'routing.input_sub'],
      ['outputRouting', 'routing.output'],
      ['monitoringState', 'track.monitor'],
      ['muted', 'track.mute'],
    ]) {
      const requested = property === 'monitoringState' ? route.monitorState : route[property];
      if (requested !== undefined && track[property] !== requested) {
        issues.push(issue(code, 'song route does not match its cached preparation', {
          rigId,
          track: trackName,
          expected: requested,
          actual: track[property],
        }));
      }
    }
  }

  if (requireNextSong) {
    const cached = new Set(cachedSongIds);
    if (!nextSongId || !setup.slotBanks.bySong[nextSongId] || !cached.has(nextSongId)) {
      issues.push(issue('next_song.missing', 'next song is not compiled, banked, and cached', {
        nextSongId,
      }));
    }
  }

  issues.sort((left, right) => left.code.localeCompare(right.code));
  return { ok: issues.length === 0, bank, resolutions, issues, occupiedCaptures };
}

/** Validate one Song against its prepared fixed Rig and Session-row bank. */
export async function preflightSong(adapter, compiled, setup, options = {}) {
  return preflightFixedSong(adapter, compiled, setup, options);
}

/** Delete only the selected song's declared mutable capture slots. */
export async function resetSong(adapter, compiled, setup, { mode = 'Idle' } = {}) {
  requireFixedSetup(setup);
  if (mode !== 'Idle') {
    throw new AdapterError('reset.mode', 'Reset Song is allowed only while Idle', { mode });
  }
  if (typeof adapter?.deleteClip !== 'function') {
    throw new AdapterError('adapter.method_missing', 'setup adapter is missing deleteClip', {
      method: 'deleteClip',
    });
  }
  const bank = setup.slotBanks.bySong[compiled?.song?.id];
  if (!bank) {
    throw new AdapterError('slot_bank.missing', 'selected song has no cached Session-row bank', {
      songId: compiled?.song?.id,
    });
  }
  const tracks = await adapter.findTracks();
  const deleted = [];
  for (const capture of [...bank.captureSlots, ...(bank.variantSlots ?? []), ...bank.rerecordSlots]) {
    const binding = setup.bindings.find(({ alias }) => alias === capture.laneId)
      ?? setup.bindingTable?.[capture.laneId];
    if (!binding) {
      throw new AdapterError('binding.missing', 'mutable capture lane has no cached binding', {
        laneId: capture.laneId,
      });
    }
    const resolution = resolveBinding(binding, tracks);
    if (resolution.status !== BINDING_STATUS.bound) {
      throw new AdapterError(
        resolution.status === BINDING_STATUS.repairCandidate
          ? 'binding.repair_required'
          : 'binding.invalid',
        'Reset Song requires an exact current lane binding',
        { laneId: capture.laneId, status: resolution.status },
      );
    }
    const before = await adapter.getSlot(resolution.track.name, capture.slot);
    // The maintainer's rig walk, 2026-09-19: a record trigger left on an empty slot by
    // a Stop right after its fire recorded the lane from beat 0 of the next
    // run. Restart clears it here and reads it back gone, the way it does a
    // take, so a fresh take starts on an empty AND quiet slot.
    if (before.isTriggered && typeof adapter.stopTrackNow === 'function') {
      await adapter.stopTrackNow(resolution.track.name);
      const quiet = await adapter.getSlot(resolution.track.name, capture.slot);
      if (quiet.isTriggered) {
        throw new AdapterError('reset.trigger_readback', 'a queued record launch did not clear', {
          track: resolution.track.name,
          slot: capture.slot,
        });
      }
      deleted.push({
        source: capture.source,
        ...(capture.loop ? { loop: capture.loop } : { rerecord: true }),
        laneId: capture.laneId,
        track: resolution.track.name,
        slot: capture.slot,
        clearedTrigger: true,
      });
      if (!quiet.hasClip) continue;
    } else if (!before.hasClip) continue;
    const after = await adapter.deleteClip(resolution.track.name, capture.slot);
    if (after.hasClip || !after.hasStopButton) {
      throw new AdapterError('reset.readback', 'mutable clip deletion did not read back empty', {
        track: resolution.track.name,
        slot: capture.slot,
      });
    }
    deleted.push({
      source: capture.source,
      ...(capture.loop ? { loop: capture.loop } : { rerecord: true }),
      laneId: capture.laneId,
      track: resolution.track.name,
      slot: capture.slot,
    });
  }
  return { songId: bank.songId, deleted };
}
