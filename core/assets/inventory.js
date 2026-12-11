import { AdapterError } from '../adapter/adapter.js';

function requireRigWindow(rig) {
  if (!rig || !Array.isArray(rig.assetLanes)) {
    throw new AdapterError('asset_inventory.rig', 'Asset inventory requires Rig Clip Lanes');
  }
  if (!Number.isInteger(rig.assetContentSlots) || rig.assetContentSlots < 1) {
    throw new AdapterError(
      'asset_inventory.capacity',
      'Asset content capacity must be a positive integer',
    );
  }
  if (!Number.isInteger(rig.assetStopSlot) || rig.assetStopSlot < rig.assetContentSlots) {
    throw new AdapterError(
      'asset_inventory.stop_slot',
      'Asset Stop row must be outside the managed content window',
    );
  }
  return rig;
}

function exactTrack(lane, bindingTable) {
  const track = bindingTable?.[lane.id]?.expectedName ?? lane.trackAlias;
  if (typeof lane.id !== 'string' || !lane.id || typeof track !== 'string' || !track) {
    throw new AdapterError('asset_inventory.binding', 'Clip Lane lacks an exact track binding', {
      laneId: lane?.id,
    });
  }
  return track;
}

function nowMilliseconds() {
  return globalThis.performance?.now?.() ?? Date.now();
}

function descriptor(request, state) {
  if (
    !state || typeof state !== 'object'
    || typeof state.hasClip !== 'boolean'
    || typeof state.hasStopButton !== 'boolean'
    || typeof state.name !== 'string'
  ) {
    throw new AdapterError(
      'asset_inventory.readback',
      'Asset inventory slot read-back has an invalid shape',
      { laneId: request.laneId, track: request.track, slot: request.slot },
    );
  }
  const fileIdentitySupported = Object.hasOwn(state, 'filePath')
    && typeof state.filePath === 'string';
  return {
    laneId: request.laneId,
    track: request.track,
    slot: request.slot,
    managed: true,
    hasClip: state.hasClip,
    hasStopButton: state.hasStopButton,
    name: state.name,
    fileIdentitySupported,
    fileIdentity: fileIdentitySupported ? state.filePath : null,
  };
}

export function assetSlotManagement(rig, slot) {
  requireRigWindow(rig);
  if (!Number.isInteger(slot) || slot < 0) {
    throw new AdapterError('asset_inventory.slot', 'Asset slot must be a non-negative integer', {
      slot,
    });
  }
  return {
    managed: slot < rig.assetContentSlots,
    reservedStop: slot === rig.assetStopSlot,
  };
}

export function assetInventoryRequests(rig, bindingTable) {
  requireRigWindow(rig);
  return rig.assetLanes.flatMap((lane) => {
    const track = exactTrack(lane, bindingTable);
    return Array.from({ length: rig.assetContentSlots }, (_, slot) => ({
      laneId: lane.id,
      track,
      slot,
    }));
  });
}

export async function readPreparedAssetInventory(adapter, {
  rig,
  bindingTable,
  clock = nowMilliseconds,
} = {}) {
  if (typeof adapter?.getSlots !== 'function') {
    throw new AdapterError(
      'adapter.method_missing',
      'Asset inventory adapter is missing getSlots',
      { method: 'getSlots' },
    );
  }
  const requests = assetInventoryRequests(rig, bindingTable);
  const startedAt = clock();
  const states = await adapter.getSlots(requests.map(({ track, slot }) => ({ track, slot })));
  const durationMs = Math.max(0, clock() - startedAt);
  if (!Array.isArray(states) || states.length !== requests.length) {
    throw new AdapterError(
      'asset_inventory.readback',
      'Asset inventory returned the wrong descriptor count',
      { expected: requests.length, actual: Array.isArray(states) ? states.length : undefined },
    );
  }
  return {
    rigId: rig.id,
    contentSlotCount: rig.assetContentSlots,
    stopSlot: rig.assetStopSlot,
    durationMs,
    descriptors: requests.map((request, index) => descriptor(request, states[index])),
  };
}

export async function readPreparedAssetStopRows(adapter, { rig, bindingTable } = {}) {
  requireRigWindow(rig);
  if (typeof adapter?.getSlots !== 'function') {
    throw new AdapterError(
      'adapter.method_missing',
      'Asset Stop-row adapter is missing getSlots',
      { method: 'getSlots' },
    );
  }
  const requests = rig.assetLanes.map((lane) => ({
    laneId: lane.id,
    track: exactTrack(lane, bindingTable),
    slot: rig.assetStopSlot,
  }));
  const states = await adapter.getSlots(requests.map(({ track, slot }) => ({ track, slot })));
  if (!Array.isArray(states) || states.length !== requests.length) {
    throw new AdapterError('asset_inventory.readback', 'Asset Stop-row read-back count is invalid');
  }
  return requests.map((request, index) => {
    const readback = descriptor(request, states[index]);
    if (readback.hasClip || !readback.hasStopButton) {
      throw new AdapterError(
        'asset_inventory.stop_row',
        'Reserved Asset Stop row must be empty with a Stop Button',
        { laneId: request.laneId, track: request.track, slot: request.slot },
      );
    }
    return { ...readback, managed: false, reservedStop: true };
  });
}
