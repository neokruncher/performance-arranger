import { AdapterError } from '../adapter/adapter.js';

const LOOP_LANE_PATTERN = /^ARR-L\d+-(?:Audio|MIDI)$/u;
const PRINT_TRACK = 'ARR-Print';

// C11 F4: the one reliable "empty the rig" operation. Deletes every clip in
// every ARR-L* Loop-lane slot (declared captures, strays, and anything
// sitting in a reserved Stop row) plus every ARR-Print take, restores
// missing stop buttons on emptied Loop-lane slots, and touches nothing
// else — Asset lanes, Sources, and user tracks are never scanned.
/** Read one lane one slot at a time, stopping at the end of the Set. */
async function readLaneSerially(adapter, track, scanSlots) {
  const states = [];
  for (let slot = 0; slot < scanSlots; slot += 1) {
    try {
      states.push(await adapter.getSlot(track, slot));
    } catch (error) {
      // The Set has fewer scenes than the scan budget — end of this lane.
      if (error?.code === 'slot.missing') break;
      throw error;
    }
  }
  return states;
}

/**
 * P5: one request per lane instead of one per slot. The old loop cost 8 Loop
 * lanes plus ARR-Print at a 32-slot floor — 288+ sequential Node -> Max -> v8
 * -> Live round trips — and reported nothing between "started" and
 * "completed", so a Reset was indistinguishable from a hang (2026-09-05).
 *
 * A bulk read spanning the end of a short Set rejects the whole batch, where
 * the serial probe treated that as the lane boundary. FakeLive auto-creates
 * slots and never throws `slot.missing`, so only real Live reaches it: fall
 * back to the probe rather than abort a clear the performer is waiting on.
 */
async function readLaneSlots(adapter, track, scanSlots) {
  if (typeof adapter.getSlots !== 'function') {
    return readLaneSerially(adapter, track, scanSlots);
  }
  const requests = Array.from({ length: scanSlots }, (_, slot) => ({ track, slot }));
  try {
    return await adapter.getSlots(requests);
  } catch (error) {
    if (error?.code !== 'slot.missing') throw error;
    return readLaneSerially(adapter, track, scanSlots);
  }
}

export async function clearRig(adapter, { scanSlots } = {}) {
  if (!(Number.isInteger(scanSlots) && scanSlots > 0)) {
    throw new AdapterError('hygiene.scan_slots', 'clearRig requires a positive scanSlots count');
  }
  // PFR (2026-09-08): no undo step. PF2 grouped the deletions with
  // Song.begin_undo_step; Live 12.4.5 has no such attribute and every call
  // logged an error to the Max console (docs/platform-capabilities.md).
  return clearRigWork(adapter, { scanSlots });
}

async function clearRigWork(adapter, { scanSlots }) {
  const tracks = await adapter.findTracks();
  const loopLanes = tracks
    .map(({ name }) => name)
    .filter((name) => LOOP_LANE_PATTERN.test(name));
  const printTracks = tracks
    .map(({ name }) => name)
    .filter((name) => name === PRINT_TRACK);
  const deleted = [];
  const stopButtonsRestored = [];
  for (const track of [...loopLanes, ...printTracks]) {
    const isLoopLane = LOOP_LANE_PATTERN.test(track);
    const states = await readLaneSlots(adapter, track, scanSlots);
    for (let slot = 0; slot < states.length; slot += 1) {
      const state = states[slot];
      if (state.hasClip) {
        const removed = await adapter.deleteClip(track, slot);
        if (removed.hasClip) {
          throw new AdapterError('hygiene.delete_readback', 'clip survived rig clear', {
            track,
            slot,
          });
        }
        deleted.push({ track, slot, name: state.name ?? '' });
      }
      if (isLoopLane) {
        const current = state.hasClip ? await adapter.getSlot(track, slot) : state;
        if (!current.hasClip && current.hasStopButton === false
          && typeof adapter.setSlotStopButton === 'function') {
          const restored = await adapter.setSlotStopButton(track, slot, true);
          if (restored.hasStopButton !== true) {
            throw new AdapterError('hygiene.stop_button_readback', 'stop button was not restored', {
              track,
              slot,
            });
          }
          stopButtonsRestored.push({ track, slot });
        }
      }
    }
  }
  return {
    lanes: loopLanes,
    printTracks,
    scanSlots,
    deleted,
    stopButtonsRestored,
  };
}
