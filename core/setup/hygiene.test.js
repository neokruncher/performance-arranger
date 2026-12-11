import assert from 'node:assert/strict';
import test from 'node:test';
import { FakeLive } from '../adapter/fake-live.js';
import { clearRig } from './hygiene.js';

async function riggedFake() {
  const fake = new FakeLive({ tempo: 120 });
  await fake.createAudioTrack('ARR-L1-Audio');
  await fake.createMidiTrack('ARR-L1-MIDI');
  await fake.createAudioTrack('ARR-A1');
  await fake.createAudioTrack('ARR-S1-Audio');
  await fake.createAudioTrack('ARR-Print');
  await fake.createAudioTrack('Guitar DI');
  await fake.ensureSceneCount(10);
  return fake;
}

test('clearRig deletes every Loop-lane capture, strays, and Print takes, and nothing else', async () => {
  const fake = await riggedFake();
  // Declared capture, a stray outside any bank, one in a reserved Stop row.
  fake.slot('ARR-L1-Audio', 0).hasClip = true;
  fake.slot('ARR-L1-MIDI', 3).hasClip = true;
  fake.slot('ARR-L1-MIDI', 8).hasClip = true;
  // Print takes from previous runs.
  fake.slot('ARR-Print', 0).hasClip = true;
  fake.slot('ARR-Print', 1).hasClip = true;
  // Must NOT be touched: prerecorded Clip, Source clip, user track clip.
  fake.slot('ARR-A1', 0).hasClip = true;
  fake.slot('ARR-S1-Audio', 0).hasClip = true;
  fake.slot('Guitar DI', 0).hasClip = true;

  const report = await clearRig(fake, { scanSlots: 10 });
  assert.equal(report.deleted.length, 5);
  assert.deepEqual(report.lanes.sort(), ['ARR-L1-Audio', 'ARR-L1-MIDI']);
  for (const { track, slot } of [
    ['ARR-L1-Audio', 0], ['ARR-L1-MIDI', 3], ['ARR-L1-MIDI', 8],
    ['ARR-Print', 0], ['ARR-Print', 1],
  ].map(([trackName, slotIndex]) => ({ track: trackName, slot: slotIndex }))) {
    assert.equal(fake.slot(track, slot).hasClip, false, `${track}:${slot} must be empty`);
  }
  assert.equal(fake.slot('ARR-A1', 0).hasClip, true, 'prerecorded Clip must survive');
  assert.equal(fake.slot('ARR-S1-Audio', 0).hasClip, true, 'Source clip must survive');
  assert.equal(fake.slot('Guitar DI', 0).hasClip, true, 'user clip must survive');
});

test('clearRig restores missing stop buttons on emptied Loop-lane slots', async () => {
  const fake = await riggedFake();
  fake.slot('ARR-L1-Audio', 8).hasClip = true;
  fake.slot('ARR-L1-Audio', 8).hasStopButton = false;
  fake.slot('ARR-L1-MIDI', 9).hasStopButton = false;
  const report = await clearRig(fake, { scanSlots: 10 });
  assert.equal(fake.slot('ARR-L1-Audio', 8).hasClip, false);
  assert.equal(fake.slot('ARR-L1-Audio', 8).hasStopButton, true);
  assert.equal(fake.slot('ARR-L1-MIDI', 9).hasStopButton, true);
  assert.equal(report.stopButtonsRestored.length, 2);
});

test('clearRig treats slot.missing as the end of a lane instead of failing', async () => {
  const fake = await riggedFake();
  fake.slot('ARR-L1-Audio', 0).hasClip = true;
  const bounded = new Proxy(fake, {
    get(target, property, receiver) {
      if (property === 'getSlot') {
        return async (track, slot) => {
          if (slot >= 10) {
            const { AdapterError } = await import('../adapter/adapter.js');
            throw new AdapterError('slot.missing', 'slot does not exist', { track, slot });
          }
          return target.getSlot(track, slot);
        };
      }
      return Reflect.get(target, property, receiver);
    },
  });
  const report = await clearRig(bounded, { scanSlots: 32 });
  assert.equal(report.deleted.length, 1);
  assert.equal(fake.slot('ARR-L1-Audio', 0).hasClip, false);
});

test('clearRig is a no-op on an already-empty rig and reports it provably', async () => {
  const fake = await riggedFake();
  const report = await clearRig(fake, { scanSlots: 10 });
  assert.deepEqual(report.deleted, []);
  assert.deepEqual(report.stopButtonsRestored, []);
});

/** Count the read paths an adapter actually takes. */
function countingReads(fake) {
  const counts = { getSlot: 0, getSlots: 0 };
  const realGetSlot = fake.getSlot.bind(fake);
  fake.getSlot = async (...args) => {
    counts.getSlot += 1;
    return realGetSlot(...args);
  };
  // Delegate to the unspied read: FakeLive's own getSlots calls getSlot
  // internally, and counting that would measure the fake, not clearRig.
  fake.getSlots = async (requests) => {
    counts.getSlots += 1;
    return Promise.all(requests.map(({ track, slot }) => realGetSlot(track, slot)));
  };
  return counts;
}

// P5: clearRig read one slot at a time — 8 Loop lanes plus ARR-Print at a
// 32-slot floor is 288+ sequential Node -> Max -> v8 -> Live round trips with
// no progress reported between "started" and "completed". On 2026-09-05 a
// Reset looked hung for long enough that the maintainer asked whether it had wedged. The
// bulk read the adapter already exposes turns each lane into one request.
test('clearRig reads each lane in one bulk request', async () => {
  const fake = await riggedFake();
  const counts = countingReads(fake);

  // An empty rig isolates scanning from deleting: whatever reads happen here
  // are the scan, and the scan alone.
  const report = await clearRig(fake, { scanSlots: 10 });

  assert.equal(report.deleted.length, 0);
  // Two Loop lanes plus ARR-Print: three lanes, three bulk reads.
  assert.equal(counts.getSlots, 3);
  // Not one read per slot. The old loop would have made thirty.
  assert.equal(counts.getSlot, 0);
});

// The serial loop treated a slot.missing throw as "this Set has fewer scenes
// than the scan budget — end of lane". FakeLive auto-creates slots and never
// throws it, so only real Live exercises that path: a bulk read that spans the
// scene boundary would reject the whole batch and abort the clear, with no
// unit test to catch it. Fall back to the probe that has always worked.
test('clearRig falls back to serial probing when the Set is shorter than the budget', async () => {
  const fake = await riggedFake();
  const realGetSlot = fake.getSlot.bind(fake);
  const shortSet = (slot) => slot >= 5;
  fake.getSlot = async (track, slot) => {
    if (shortSet(slot)) {
      const error = new Error(`clip slot does not exist: ${track}/${slot}`);
      error.code = 'slot.missing';
      throw error;
    }
    return realGetSlot(track, slot);
  };
  fake.getSlots = async (requests) => {
    if (requests.some(({ slot }) => shortSet(slot))) {
      const error = new Error('clip slot does not exist');
      error.code = 'slot.missing';
      throw error;
    }
    return Promise.all(requests.map(({ track, slot }) => fake.getSlot(track, slot)));
  };
  fake.slot('ARR-L1-MIDI', 3).hasClip = true;

  const report = await clearRig(fake, { scanSlots: 10 });

  assert.deepEqual(report.deleted, [{ track: 'ARR-L1-MIDI', slot: 3, name: '' }]);
});

test('clearRig still works against an adapter with no bulk read', async () => {
  const fake = await riggedFake();
  fake.getSlots = undefined;
  fake.slot('ARR-L1-Audio', 2).hasClip = true;

  const report = await clearRig(fake, { scanSlots: 10 });

  assert.deepEqual(report.deleted, [{ track: 'ARR-L1-Audio', slot: 2, name: '' }]);
});

// PFR (2026-09-08): PF2 grouped a clear into one undo entry through
// Song.begin_undo_step; Live 12.4.5 has no such attribute and every call
// logged an error at the rig. clearRig opens no step: its mutations land as
// Live records them, and the Fake's undo model sees no grouped entry.
test('clearRig opens no undo step', async () => {
  const fake = await riggedFake();
  for (const slot of [0, 1, 2, 3]) fake.slot('ARR-L1-Audio', slot).hasClip = true;
  fake.slot('ARR-L1-MIDI', 8).hasStopButton = false;
  fake.slot('ARR-Print', 0).hasClip = true;
  // T2: the Fake has no undo model any more; record every method clearRig
  // reaches for and assert none of them is an undo call.
  const called = new Set();
  const watched = new Proxy(fake, {
    get(target, property, receiver) {
      const value = Reflect.get(target, property, receiver);
      if (typeof value !== 'function') return value;
      called.add(String(property));
      return value.bind(target);
    },
  });
  const report = await clearRig(watched, { scanSlots: 10 });
  assert.equal(report.deleted.length, 5);
  assert.ok(called.has('deleteClip'), [...called].join(', '));
  assert.deepEqual([...called].filter((name) => /undo/iu.test(name)), []);
});
