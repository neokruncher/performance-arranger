import assert from 'node:assert/strict';
import test from 'node:test';
import { FakeLive } from '../adapter/fake-live.js';
import { compileSong } from '../compile/compile.js';
import { representativeFixedPoolShow } from '../fixtures/representative-12-bars.js';
import { provisionRig } from '../setup/provision.js';
import { ShowEngine } from './show.js';

async function drive(fake, predicate, { maxSteps = 1_000, step = 0.25 } = {}) {
  for (let count = 0; count < maxSteps; count += 1) {
    if (predicate()) return;
    await fake.advanceBeats(step);
  }
  throw new Error('representative song exceeded its drive budget');
}

test('representative 12-bar song records, toggles, monitors, fades, and ends finitely', async () => {
  const show = representativeFixedPoolShow({ bpm: 240 });
  const compiled = compileSong(show.songs[0], { schemaVersion: 2, rig: show.rig });
  assert.deepEqual(compiled.errors, []);
  const fake = new FakeLive({ tempo: 240, directMonitoring: true, bulkTrackVolume: true });
  const setup = await provisionRig(fake, show.rig, [compiled], {
    printEnabled: false,
    routes: {
      'source-audio-1': { inputRouting: 'Ext. In' },
      'source-midi-1': { inputRouting: 'All Ins' },
      'source-midi-2': { inputRouting: 'All Ins' },
    },
  });
  const asset = compiled.assetBindings.Drums;
  await fake.createAssetSlot('twelve-bars:Drums', {
    track: setup.bindingTable[asset.laneId].expectedName,
    slot: asset.slot,
    filePath: '/fixtures/r5-drums.wav',
  });
  fake.defineParam('ARR-Bus/Volume', { value: 1, min: 0, max: 1 });

  const engine = new ShowEngine({ adapter: fake, show, fixedSetup: setup });
  await engine.start();
  await drive(fake, () => engine.currentEngine?.state === 'Complete');

  const recordingEvents = fake.timeline.filter(({ kind }) => (
    kind === 'recordStart' || kind === 'recordComplete'
  ));
  assert.deepEqual(recordingEvents.map(({ beat, kind, track, slot }) => ({
    beat, kind, track, slot,
  })), [
    { beat: 8, kind: 'recordStart', track: 'ARR-L1-MIDI', slot: 0 },
    { beat: 12, kind: 'recordComplete', track: 'ARR-L1-MIDI', slot: 0 },
    { beat: 12, kind: 'recordStart', track: 'ARR-L1-Audio', slot: 0 },
    { beat: 16, kind: 'recordComplete', track: 'ARR-L1-Audio', slot: 0 },
    { beat: 16, kind: 'recordStart', track: 'ARR-L2-MIDI', slot: 0 },
    { beat: 20, kind: 'recordComplete', track: 'ARR-L2-MIDI', slot: 0 },
    { beat: 24, kind: 'recordStart', track: 'ARR-L1-Audio', slot: 1 },
    { beat: 32, kind: 'recordComplete', track: 'ARR-L1-Audio', slot: 1 },
  ]);
  let activeRecorders = 0;
  let peakRecorders = 0;
  for (const event of recordingEvents) {
    activeRecorders += event.kind === 'recordStart' ? 1 : -1;
    peakRecorders = Math.max(peakRecorders, activeRecorders);
  }
  assert.equal(peakRecorders, 1);
  assert.equal(activeRecorders, 0);
  assert.deepEqual([
    ['ARR-L1-MIDI', 0, 4],
    ['ARR-L1-Audio', 0, 4],
    ['ARR-L2-MIDI', 0, 4],
    ['ARR-L1-Audio', 1, 8],
  ].map(([track, slot, lengthBeats]) => ({
    track,
    slot,
    lengthBeats: fake.slot(track, slot).lengthBeats,
  })), [
    { track: 'ARR-L1-MIDI', slot: 0, lengthBeats: 4 },
    { track: 'ARR-L1-Audio', slot: 0, lengthBeats: 4 },
    { track: 'ARR-L2-MIDI', slot: 0, lengthBeats: 4 },
    { track: 'ARR-L1-Audio', slot: 1, lengthBeats: 8 },
  ]);
  assert.deepEqual(fake.timeline.filter(({ kind, track }) => (
    kind === 'slotQueued' && track === 'ARR-A1'
  )).map(({ beat, at, slot }) => ({ beat, at, slot })), [{ beat: 0.75, at: 4, slot: 0 }]);
  assert.deepEqual(fake.timeline.filter(({ kind, track }) => (
    kind === 'inputGate' && track === 'ARR-S1-Audio'
  )).map(({ beat, enabled, inputRouting }) => ({ beat, enabled, inputRouting })), [
    // S8: gate opens land a full bar before each one-bar capture lead-in.
    // The second audio open is therefore due at beat 16, before the first
    // window's 16.5 restore, so their union stays continuously open. Planned
    // monitor changes and the overlapping overlay dedupe to physical writes.
    { beat: 4, enabled: true, inputRouting: 'Ext. In' },
    { beat: 32.5, enabled: false, inputRouting: 'No Input' },
  ]);
  assert.equal((await fake.inspectTrack('ARR-S1-Audio')).monitoringState, 'in');
  assert.deepEqual(fake.timeline.filter(({ kind }) => kind === 'metronome').map((event) => ({
    beat: event.beat,
    enabled: event.enabled,
  })), [
    // Maintainer, 2026-09-18: the Song starts with the click off — its first window
    // is not due at beat 0 — whatever the performer left Live's metronome at.
    { beat: 0, enabled: false },
    // The capture-metronome enable rides the timed pump at lead-in − 0.5
    // (first lead-in downbeat clicks, no early clicks in the bar before).
    { beat: 3.5, enabled: true },
    { beat: 32, enabled: false },
  ]);
  assert.equal(fake.timeline.some(({ kind, track, beat }) => (
    kind === 'trackStop' && track === 'ARR-L1-MIDI' && beat === 20
  )), true);
  assert.equal(fake.timeline.some(({ kind, track, beat }) => (
    kind === 'clipStart' && track === 'ARR-L1-MIDI' && beat === 36
  )), true);
  assert.equal(await fake.getParam('ARR-Bus/Volume'), 0);
  assert.equal(engine.currentEngine.scheduler.errors.length, 0);
  assert.equal(engine.currentEngine.state, 'Complete');
  assert.equal((await fake.getTransport()).beats, 52);
});
