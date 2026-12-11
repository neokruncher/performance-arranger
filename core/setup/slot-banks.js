import { AdapterError } from '../adapter/adapter.js';

function requireCompiledSong(compiled, index) {
  if (!compiled?.song?.id || !compiled.slotBank) {
    throw new AdapterError(
      'slot_bank.compiled',
      'slot-bank allocation requires schema-version-2 compiled songs',
      { index },
    );
  }
  if (compiled.errors?.length) {
    throw new AdapterError('slot_bank.plan_invalid', 'compiled song contains errors', {
      songId: compiled.song.id,
      errors: compiled.errors,
    });
  }
}

function assertLocalSlot(slot, label) {
  if (!Number.isInteger(slot) || slot < 0) {
    throw new AdapterError('slot_bank.slot', `${label} must be a non-negative integer`, { slot });
  }
  return slot;
}

function rigLaneIds(rig, compiledSongs) {
  if (rig) {
    const loopLanes = Array.isArray(rig.loopLanes) ? rig.loopLanes : [];
    return loopLanes.map(({ id }) => id).sort();
  }
  return [...new Set(compiledSongs.flatMap((compiled) => [
    ...Object.keys(compiled.slotBank?.stopSlots ?? {}),
    ...(compiled.slotBank?.captureSlots ?? []).map(({ laneId }) => laneId),
    ...(compiled.slotBank?.variantSlots ?? []).map(({ laneId }) => laneId),
    ...(compiled.slotBank?.rerecordSlots ?? []).map(({ laneId }) => laneId),
  ]))].sort();
}

function absoluteSlots(slots, startRow, kind) {
  return slots.map((entry) => ({
    ...entry,
    localSlot: assertLocalSlot(entry.slot, `${kind} local slot`),
    slot: startRow + entry.slot,
  }));
}

/**
 * Allocate deterministic, non-overlapping Session row banks over a fixed lane
 * pool. Each song gets one shared Stop Button row across every managed lane.
 */
export function allocateSongSlotBanks(compiledSongs, { rig } = {}) {
  if (!Array.isArray(compiledSongs) || compiledSongs.length === 0) {
    throw new AdapterError('slot_bank.songs', 'slot-bank allocation requires at least one song');
  }
  const laneIds = rigLaneIds(rig, compiledSongs);
  if (new Set(laneIds).size !== laneIds.length || laneIds.some((id) => !id)) {
    throw new AdapterError('slot_bank.lanes', 'managed lane IDs must be unique non-empty strings');
  }

  const bySong = {};
  const songOrder = [];
  let startRow = 0;
  for (const [index, compiled] of compiledSongs.entries()) {
    requireCompiledSong(compiled, index);
    const songId = compiled.song.id;
    if (bySong[songId]) {
      throw new AdapterError('slot_bank.song_duplicate', 'song IDs must be unique', { songId });
    }
    const localContentSlots = [
      ...(compiled.slotBank.captureSlots ?? []),
      ...(compiled.slotBank.variantSlots ?? []),
      ...(compiled.slotBank.rerecordSlots ?? []),
    ].map(({ slot }) => assertLocalSlot(slot, 'content local slot'));
    const unknownLaneIds = [...new Set([
      ...(compiled.slotBank.captureSlots ?? []).map(({ laneId }) => laneId),
      ...(compiled.slotBank.variantSlots ?? []).map(({ laneId }) => laneId),
      ...(compiled.slotBank.rerecordSlots ?? []).map(({ laneId }) => laneId),
      ...Object.keys(compiled.slotBank.stopSlots ?? {}),
    ].filter((laneId) => !laneIds.includes(laneId)))];
    if (unknownLaneIds.length > 0) {
      throw new AdapterError('slot_bank.lane_missing', 'song slot bank references unmanaged lanes', {
        songId,
        laneIds: unknownLaneIds,
      });
    }
    const declaredHeight = compiled.slotBank.height;
    if (!Number.isInteger(declaredHeight) || declaredHeight < 0) {
      throw new AdapterError('slot_bank.height', 'compiled slot-bank height must be non-negative', {
        songId,
        height: declaredHeight,
      });
    }
    const height = Math.max(1, declaredHeight);
    if (localContentSlots.some((slot) => slot >= height - 1)) {
      throw new AdapterError('slot_bank.stop_collision', 'content collides with the reserved Stop Button row', {
        songId,
        height,
        localContentSlots,
      });
    }
    const stopRow = startRow + height - 1;
    const captureSlots = absoluteSlots(compiled.slotBank.captureSlots ?? [], startRow, 'capture');
    // Series TV: a variant slot is declared like a capture slot, so Reset,
    // Clear takes, preflight and hygiene treat it as one more mutable slot.
    const variantSlots = absoluteSlots(compiled.slotBank.variantSlots ?? [], startRow, 'variant');
    const rerecordSlots = absoluteSlots(compiled.slotBank.rerecordSlots ?? [], startRow, 're-record');
    const occupied = new Set();
    for (const entry of [...captureSlots, ...variantSlots, ...rerecordSlots]) {
      const key = `${entry.laneId}\u0000${entry.slot}`;
      if (occupied.has(key)) {
        throw new AdapterError('slot_bank.collision', 'two song slots target the same lane and row', {
          songId,
          laneId: entry.laneId,
          slot: entry.slot,
        });
      }
      occupied.add(key);
    }
    const stopSlots = Object.fromEntries(laneIds.map((laneId) => [laneId, stopRow]));
    const lanes = Object.fromEntries(laneIds.map((laneId) => [laneId, {
      captureSlots: captureSlots.filter((entry) => entry.laneId === laneId).map(({ slot }) => slot),
      variantSlots: variantSlots.filter((entry) => entry.laneId === laneId).map(({ slot }) => slot),
      rerecordSlots: rerecordSlots.filter((entry) => entry.laneId === laneId).map(({ slot }) => slot),
      stopSlot: stopRow,
    }]));
    bySong[songId] = {
      songId,
      startRow,
      endRow: stopRow,
      height,
      stopRow,
      captureSlots,
      variantSlots,
      rerecordSlots,
      assetSlots: [],
      stopSlots,
      lanes,
    };
    songOrder.push(songId);
    startRow += height;
  }

  return {
    songOrder,
    bySong,
    laneIds,
    requiredScenes: startRow,
  };
}
