import { AdapterError } from '../adapter/adapter.js';
import { createBinding, createBindingTable } from './binding.js';
import { buildRigTopology } from './rig-profile.js';
import { allocateSongSlotBanks } from './slot-banks.js';
import {
  captureInputRoute,
  idleInputRoute,
  NO_INPUT_ROUTING,
} from './source-routing.js';

function requireSetupAdapter(adapter) {
  for (const method of [
    'findTracks',
    'createAudioTrack',
    'createMidiTrack',
    'configureTrack',
    'inspectTrack',
    'arm',
    'getSlot',
  ]) {
    if (typeof adapter?.[method] !== 'function') {
      throw new AdapterError('adapter.method_missing', `setup adapter is missing ${method}`, { method });
    }
  }
}

function rigEntries(rig, printEnabled) {
  // C11 F5 (finding 6a / design note §12.1): Control leads, Sources and
  // Assets follow (the tracks a performer actually inspects), and the fixed
  // Loop lanes come last.
  return [
    { ...rig.control, role: 'Control' },
    ...(rig.sourceBank ?? []).map((entry) => ({ ...entry, role: 'Source' })),
    ...(rig.assetLanes ?? []).map((entry) => ({ ...entry, role: 'Asset' })),
    { ...rig.songBus, role: 'Song-Bus' },
    ...(printEnabled && rig.showPrint ? [{ ...rig.showPrint, role: 'Show-Print' }] : []),
    ...(rig.loopLanes ?? []).map((entry) => ({ ...entry, role: 'Loop' })),
  ];
}

function rigTrackSpec(entry, slotBanks, routes, defaultRoutes, assetStopSlot) {
  const routeOverride = {
    ...(routes[entry.trackAlias] ?? {}),
    ...(routes[entry.id] ?? {}),
  };
  const route = {
    ...entry,
    ...routeOverride,
  };
  const sourceCapture = entry.role === 'Source'
    ? captureInputRoute({
      ...route,
      ...(routeOverride.inputRouting !== undefined
        && routeOverride.captureInputRouting === undefined
        ? { captureInputRouting: routeOverride.inputRouting }
        : {}),
      ...(routeOverride.inputSubRouting !== undefined
        && routeOverride.captureInputSubRouting === undefined
        ? { captureInputSubRouting: routeOverride.inputSubRouting }
        : {}),
    })
    : {};
  const defaultOutputRouting = defaultRoutes[entry.role];
  const preparedOutputRouting = route.outputRouting ?? defaultOutputRouting;
  // C11 F6-6: Asset lanes never take live input — declare 'No Input'
  // explicitly so read-back and preflight enforce it. Loop lanes must stay
  // armable at prepare time (Live removes the arm switch on a No-Input
  // track — proven live in F7R), so they prepare on Live's armable default
  // input instead; song-entry routing parks the unbound ones at 'No Input'.
  const preparedInputRouting = ['Source', 'Song-Bus'].includes(entry.role)
    ? idleInputRoute(route)
    : route.inputRouting
      ?? (entry.role === 'Asset'
        ? NO_INPUT_ROUTING
        : entry.role === 'Loop'
          ? (entry.type === 'midi' ? 'All Ins' : 'Ext. In')
          : undefined);
  const preparedMonitorState = ['Source', 'Song-Bus'].includes(entry.role)
    ? 'in'
    : route.monitorState ?? 'off';
  const songStopSlots = entry.role === 'Loop'
    ? slotBanks.songOrder.map((songId) => slotBanks.bySong[songId].stopRow)
    : [];
  const stopSlots = [...new Set([
    ...songStopSlots,
    ...(entry.role === 'Asset' ? [assetStopSlot] : []),
  ])].sort((left, right) => left - right);
  return {
    alias: entry.id,
    rigTrackId: entry.id,
    expectedName: entry.trackAlias,
    role: entry.role,
    type: entry.type,
    stopSlots,
    mutableSlots: slotBanks.songOrder.flatMap((songId) => (
      [
        ...slotBanks.bySong[songId].captureSlots,
        ...(slotBanks.bySong[songId].variantSlots ?? []),
        ...slotBanks.bySong[songId].rerecordSlots,
      ]
        .filter(({ laneId }) => laneId === entry.id)
        .map(({ slot }) => slot)
    )),
    assetSlots: slotBanks.songOrder.flatMap((songId) => (
      slotBanks.bySong[songId].assetSlots
        .filter(({ laneId }) => laneId === entry.id)
        .map(({ slot }) => slot)
    )),
    monitorState: preparedMonitorState,
    // Sources are muted (their sound reaches the room through monitoring,
    // not the mixer) and so is Show-Print: Live flips a finished
    // fixed-length record into looping playback, and an audible print
    // track replays the whole song over the master bus at the end of it
    // (the maintainer's F8R smoke). A print is an archive, never a voice.
    muted: route.muted ?? ['Source', 'Show-Print'].includes(entry.role),
    ...(preparedInputRouting ? { inputRouting: preparedInputRouting } : {}),
    ...(!['Source', 'Song-Bus'].includes(entry.role) && route.inputSubRouting
      ? { inputSubRouting: route.inputSubRouting }
      : {}),
    ...(preparedOutputRouting
      ? { outputRouting: preparedOutputRouting }
      : {}),
    ...(sourceCapture.inputRouting
      ? { captureInputRouting: sourceCapture.inputRouting }
      : {}),
    ...(sourceCapture.inputSubRouting
      ? { captureInputSubRouting: sourceCapture.inputSubRouting }
      : {}),
    ...(entry.role === 'Source' ? { idleInputRouting: NO_INPUT_ROUTING } : {}),
    ...(route.preparedState ? { preparedState: route.preparedState } : {}),
    ...(route.optionalGroup ? { optionalGroup: route.optionalGroup } : {}),
  };
}

/** Build the one-time physical track and Session-row plan for a fixed rig. */
export function buildRigProvisioningPlan(rig, compiledSongs, {
  routes = {},
  topology = 'flat',
  printEnabled = true,
} = {}) {
  if (topology !== 'flat') {
    throw new AdapterError('topology.unsupported', 'only the M0A-proven flat topology is supported', {
      topology,
    });
  }
  const topologyProof = buildRigTopology(rig, { printEnabled });
  const slotBanks = allocateSongSlotBanks(compiledSongs, { rig });
  const defaultRoutes = {
    Source: rig.songBus.trackAlias,
    Asset: rig.songBus.trackAlias,
    'Song-Bus': 'Main',
  };
  const tracks = rigEntries(rig, printEnabled).map((entry) => (
    rigTrackSpec(entry, slotBanks, routes, defaultRoutes, topologyProof.assetStopSlot)
  ));
  if (tracks.length !== topologyProof.tracks.length) {
    throw new AdapterError('provision.rig', 'rig planner did not preserve the proven topology');
  }
  return {
    kind: 'fixed-rig',
    rigId: rig.id,
    topology,
    requiredScenes: Math.max(slotBanks.requiredScenes, topologyProof.assetStopSlot + 1),
    assetContentSlots: topologyProof.assetContentSlots,
    assetStopSlot: topologyProof.assetStopSlot,
    slotBanks,
    tracks,
  };
}

function indexedTracks(tracks) {
  return tracks.map((track, index) => ({
    ...track,
    index: Number.isInteger(track.index) ? track.index : index,
  }));
}

// C11 F4: repair a violated reserved Stop row (stray clip deleted, stop
// button restored) instead of only refusing; throw only when repair fails.
async function repairRigStopSlot(adapter, spec, stopSlot, slot) {
  let current = slot;
  let repaired = false;
  if (current && (current.hasClip || !current.hasStopButton)) {
    if (current.hasClip && typeof adapter.deleteClip === 'function') {
      await adapter.deleteClip(spec.expectedName, stopSlot);
      repaired = true;
    }
    const afterDelete = await adapter.getSlot(spec.expectedName, stopSlot);
    if (!afterDelete.hasStopButton && typeof adapter.setSlotStopButton === 'function') {
      await adapter.setSlotStopButton(spec.expectedName, stopSlot, true);
      repaired = true;
    }
    current = await adapter.getSlot(spec.expectedName, stopSlot);
  }
  if (!current || current.hasClip || !current.hasStopButton) {
    throw new AdapterError('slot.stop_button', 'fixed rig lacks a reserved Stop Button', {
      track: spec.expectedName,
      slot: stopSlot,
    });
  }
  return repaired;
}

function assertRigTrackReadback(spec, track, armed, thru) {
  const mismatch = (
    !track
    || track.name !== spec.expectedName
    || track.type !== spec.type
    || track.monitoringState !== spec.monitorState
    || track.muted !== spec.muted
    || armed !== false
    || (spec.inputRouting && track.inputRouting !== spec.inputRouting)
    || (spec.inputSubRouting && track.inputSubRouting !== spec.inputSubRouting)
    || (spec.outputRouting && track.outputRouting !== spec.outputRouting)
    || (spec.role === 'Source' && thru !== false)
  );
  if (mismatch) {
    throw new AdapterError('provision.readback', 'fixed-rig track read-back did not match', {
      track: spec.expectedName,
      actual: track,
      armed,
      thru,
    });
  }
}

function rigBulkSpec(spec) {
  return {
    name: spec.expectedName,
    type: spec.type,
    stopSlots: [...spec.stopSlots],
    ...(spec.inputRouting ? { inputRouting: spec.inputRouting } : {}),
    ...(spec.inputSubRouting ? { inputSubRouting: spec.inputSubRouting } : {}),
    ...(spec.outputRouting ? { outputRouting: spec.outputRouting } : {}),
    monitorState: spec.monitorState,
    muted: spec.muted,
    armed: false,
    ...(spec.role === 'Source' ? { thru: false } : {}),
  };
}

async function bulkRigProvisioningResult(adapter, plan, results) {
  if (!Array.isArray(results) || results.length !== plan.tracks.length) {
    throw new AdapterError('provision.readback', 'bulk Rig provisioning returned wrong track count', {
      expected: plan.tracks.length,
      actual: Array.isArray(results) ? results.length : undefined,
    });
  }
  const created = [];
  const reused = [];
  const tracks = [];
  const bindings = [];
  const repairedStopSlots = [];
  for (const [index, spec] of plan.tracks.entries()) {
    const result = results[index];
    if (typeof result?.created !== 'boolean') {
      throw new AdapterError('provision.readback', 'bulk Rig provisioning omitted creation status', {
        track: spec.expectedName,
      });
    }
    const thru = spec.role === 'Source' ? result.thru ?? !result.track?.muted : result.thru;
    assertRigTrackReadback(spec, result.track, result.track?.armed, thru);
    const slots = result.slots ?? (result.slot ? [result.slot] : []);
    if (slots.length !== spec.stopSlots.length) {
      throw new AdapterError('provision.readback', 'bulk Rig provisioning returned wrong Stop rows', {
        track: spec.expectedName,
        expected: spec.stopSlots.length,
        actual: slots.length,
      });
    }
    for (const [slotIndex, stopSlot] of spec.stopSlots.entries()) {
      if (await repairRigStopSlot(adapter, spec, stopSlot, slots[slotIndex])) {
        repairedStopSlots.push({ track: spec.expectedName, slot: stopSlot });
      }
    }
    (result.created ? created : reused).push(spec.expectedName);
    tracks.push(result.track);
    bindings.push(createBinding({
      alias: spec.alias,
      expectedName: spec.expectedName,
      lastIndex: result.track.index,
      type: spec.type,
      ...(spec.optionalGroup ? { optionalGroup: spec.optionalGroup } : {}),
    }));
  }
  return {
    plan,
    bindings,
    bindingTable: createBindingTable(bindings),
    tracks,
    created,
    reused,
    repairedStopSlots,
    slotBanks: plan.slotBanks,
  };
}

/**
 * Provision or re-bind one fixed Rig Profile. This operation is setup-only;
 * callers must never invoke it after entering Performance Mode.
 */
export async function provisionRig(adapter, rig, compiledSongs, options = {}) {
  requireSetupAdapter(adapter);
  if (options.mode !== undefined && options.mode !== 'Idle') {
    throw new AdapterError('provision.mode', 'fixed-rig provisioning is allowed only while Idle', {
      mode: options.mode,
    });
  }
  const plan = options.provisioningPlan
    ?? buildRigProvisioningPlan(rig, compiledSongs, options);
  if (typeof adapter.ensureSceneCount === 'function') {
    const sceneCount = await adapter.ensureSceneCount(plan.requiredScenes);
    if (sceneCount < plan.requiredScenes) {
      throw new AdapterError('scene.count', 'Live did not provide enough Session rows', {
        requiredScenes: plan.requiredScenes,
        sceneCount,
      });
    }
  }
  if (typeof adapter.provisionTracks === 'function') {
    return bulkRigProvisioningResult(
      adapter,
      plan,
      await adapter.provisionTracks(plan.tracks.map(rigBulkSpec)),
    );
  }

  const created = [];
  const reused = [];
  const repairedStopSlots = [];
  const verifiedTracks = new Map();
  const current = indexedTracks(await adapter.findTracks());
  for (const spec of plan.tracks) {
    const matches = current.filter(({ name }) => name === spec.expectedName);
    if (matches.length > 1) {
      throw new AdapterError('track.ambiguous', 'fixed-rig track name is not unique', {
        track: spec.expectedName,
      });
    }
    if (matches[0] && matches[0].type !== spec.type) {
      throw new AdapterError('track.type', 'existing fixed-rig track has the wrong type', {
        track: spec.expectedName,
        expected: spec.type,
        actual: matches[0].type,
      });
    }
    if (!matches[0]) {
      const create = spec.type === 'audio'
        ? adapter.createAudioTrack.bind(adapter)
        : adapter.createMidiTrack.bind(adapter);
      current.push(await create(spec.expectedName));
      created.push(spec.expectedName);
    } else {
      reused.push(spec.expectedName);
    }
    const configured = await adapter.configureTrack(spec.expectedName, {
      ...(spec.inputRouting ? { inputRouting: spec.inputRouting } : {}),
      ...(spec.inputSubRouting ? { inputSubRouting: spec.inputSubRouting } : {}),
      ...(spec.outputRouting ? { outputRouting: spec.outputRouting } : {}),
      monitorState: spec.monitorState,
      muted: spec.muted,
    });
    const armed = await adapter.arm(spec.expectedName, false);
    let thru = configured.thru;
    if (spec.role === 'Source') thru = await adapter.setThru(spec.expectedName, false);
    assertRigTrackReadback(spec, configured, armed, thru);
    for (const stopSlot of spec.stopSlots) {
      if (await repairRigStopSlot(
        adapter,
        spec,
        stopSlot,
        await adapter.getSlot(spec.expectedName, stopSlot),
      )) repairedStopSlots.push({ track: spec.expectedName, slot: stopSlot });
    }
    verifiedTracks.set(spec.expectedName, { ...configured, armed, thru });
  }

  const finalTracks = indexedTracks(await adapter.findTracks());
  const bindings = plan.tracks.map((spec) => {
    const track = finalTracks.find(({ name }) => name === spec.expectedName);
    if (!track) {
      throw new AdapterError('track.missing', 'fixed-rig track disappeared before binding', {
        track: spec.expectedName,
      });
    }
    return createBinding({
      alias: spec.alias,
      expectedName: spec.expectedName,
      lastIndex: track.index,
      type: spec.type,
      ...(spec.optionalGroup ? { optionalGroup: spec.optionalGroup } : {}),
    });
  });
  const tracks = plan.tracks.map(({ expectedName }) => {
    const verified = verifiedTracks.get(expectedName);
    const listed = finalTracks.find(({ name }) => name === expectedName);
    if (!verified || !listed) {
      throw new AdapterError('track.missing', 'verified fixed-rig track disappeared', {
        track: expectedName,
      });
    }
    return { ...verified, index: listed.index };
  });
  return {
    plan,
    bindings,
    bindingTable: createBindingTable(bindings),
    tracks,
    created,
    reused,
    repairedStopSlots,
    slotBanks: plan.slotBanks,
  };
}
