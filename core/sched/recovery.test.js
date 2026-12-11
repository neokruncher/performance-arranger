import assert from 'node:assert/strict';
import test from 'node:test';
import { FakeLive } from '../adapter/fake-live.js';
import { compileSong } from '../compile/compile.js';
import { representativeFixedPoolShow } from '../fixtures/representative-12-bars.js';
import { provisionRig } from '../setup/provision.js';
import { createRuntimeBindings } from './reconcile.js';
import { RecoveryController } from './recovery.js';

// PFR housekeeping (2026-09-09): Panic stops the Show-Print lane too. Its
// playing slot survived Panic and rollback on the harness Set because
// allTracks() named Loop and scratch lanes only.
test('Panic stops every lane the show touches, the Show-Print lane included', async () => {
  const stopped = [];
  const armed = [];
  const adapter = {
    async stopTrackNow(track) { stopped.push(track); return { stopped: true, playingSlots: [] }; },
    async arm(track, value) { armed.push([track, value]); return value; },
    async getTransport() { return { beats: 12, isPlaying: false, tempo: 120, sigNum: 4, sigDen: 4 }; },
  };
  const emitted = [];
  const recovery = new RecoveryController({
    adapter,
    scheduler: { cancelAll() {} },
    compiled: {},
    hud: { emit: (type, payload, beat) => emitted.push({ type, payload, beat }) },
    bindings: {
      loops: { Bass: { 'Bass A': { track: 'ARR-L1-MIDI' } } },
      scratch: {},
      assets: { Drums: { track: 'ARR-A1-Audio' } },
      rig: {
        loopLanes: [{ track: 'ARR-L1-MIDI' }, { track: 'ARR-L2-Audio' }],
        assetLanes: [{ track: 'ARR-A1-Audio' }],
        showPrint: { track: 'ARR-Print' },
        songBus: { track: 'ARR-Bus' },
      },
    },
  });
  assert.deepEqual([...recovery.allTracks()].sort(), ['ARR-A1-Audio', 'ARR-L1-MIDI', 'ARR-L2-Audio', 'ARR-Print']);
  await recovery.panic();
  assert.ok(stopped.includes('ARR-Print'), 'Panic stopped the print lane');
  assert.ok(armed.some(([track, value]) => track === 'ARR-Print' && value === false));
  assert.equal(emitted.some(({ type }) => type === 'panic'), true);
});

test('a bindings table without a print lane names no print track', () => {
  const recovery = new RecoveryController({
    adapter: {}, scheduler: {}, compiled: {}, hud: { emit() {} },
    bindings: { loops: {}, scratch: {}, rig: { loopLanes: [{ track: 'ARR-L1-MIDI' }], assetLanes: [] } },
  });
  assert.deepEqual(recovery.allTracks(), ['ARR-L1-MIDI']);
});

// T5 (2026-09-10): on 2026-09-09 an Asset played on after Panic. Panic
// stopped and disarmed its lanes one bridge round trip at a time — five
// seconds under a stalled bridge. Where the adapter has the bulk calls, Panic
// makes one stop and one disarm, the scheduler cancelled before either, and
// the panic event carries the stop's wall time for the journal.
function panicFixture(adapter) {
  const order = [];
  const emitted = [];
  const recovery = new RecoveryController({
    adapter,
    scheduler: { cancelAll() { order.push('cancelAll'); } },
    compiled: {},
    hud: { emit: (type, payload, beat) => emitted.push({ type, payload, beat }) },
    bindings: {
      loops: { Bass: { 'Bass A': { track: 'ARR-L1-MIDI' } } },
      scratch: {},
      assets: { Drums: { track: 'ARR-A1-Audio' } },
      rig: {
        loopLanes: [{ track: 'ARR-L1-MIDI' }, { track: 'ARR-L2-Audio' }],
        assetLanes: [{ track: 'ARR-A1-Audio' }],
      },
    },
  });
  return { recovery, order, emitted };
}

test('Panic makes one Set-wide stop and one bulk disarm, after cancelling the scheduler', async () => {
  const calls = [];
  const adapter = {
    async stopAllClipsNow(requests) {
      calls.push(['stopAllClipsNow', requests.map(({ track }) => track)]);
      return requests.map(({ track }) => ({ track, stopped: true, playingSlots: [] }));
    },
    async armTracks(tracks, armed) {
      calls.push(['armTracks', [...tracks], armed]);
      return tracks.map((track) => ({ track, armed }));
    },
    async stopTracksNow() { throw new Error('Panic must not stop track by track'); },
    async stopTrackNow() { throw new Error('Panic must not stop one track at a time'); },
    async arm() { throw new Error('Panic must not disarm one track at a time'); },
    async getTransport() { return { beats: 12, isPlaying: true, tempo: 120, sigNum: 4, sigDen: 4 }; },
  };
  const { recovery, order, emitted } = panicFixture(adapter);
  const scheduler = recovery.scheduler;
  scheduler.cancelAll = () => { order.push('cancelAll'); calls.push(['cancelAll']); };
  const result = await recovery.panic();
  const lanes = ['ARR-L1-MIDI', 'ARR-A1-Audio', 'ARR-L2-Audio'];
  assert.deepEqual(calls, [['cancelAll'], ['stopAllClipsNow', lanes], ['armTracks', lanes, false]]);
  assert.equal(result.tracksStopped, true);
  const panic = emitted.find(({ type }) => type === 'panic');
  assert.equal(panic.payload.bulk, true);
  assert.equal(panic.payload.tracks, 3);
  assert.ok(Number.isFinite(panic.payload.stopMs) && panic.payload.stopMs >= 0);
});

test('a Set-wide stop that reads back a lane still playing fails Panic', async () => {
  const adapter = {
    async stopAllClipsNow(requests) {
      return requests.map(({ track }, index) => ({ track, stopped: index !== 1, playingSlots: index === 1 ? [0] : [] }));
    },
    async armTracks(tracks, armed) { return tracks.map((track) => ({ track, armed })); },
    async getTransport() { return { beats: 12, isPlaying: true, tempo: 120, sigNum: 4, sigDen: 4 }; },
  };
  const { recovery } = panicFixture(adapter);
  await assert.rejects(recovery.panic(), (error) => error.code === 'panic.stop_readback');
});

// Series CY3 (maintainer, 2026-09-19: every track in the Set is the Arranger's).
// On his rig stopTracksNow took 179 ms p50 because each lane scanned 32 slots
// every 10 ms. Panic now sends one Set-wide stop and names, per lane, only
// the slots the plan owns: a Loop lane's capture, variant, re-record and stop
// rows for the current Song, an Asset lane's content window and stop slot,
// the print lane's take window.
test('Panic on the 12-bar fixture stops the Set once with the fixture\'s slot banks', async () => {
  const show = representativeFixedPoolShow();
  const compiled = compileSong(show.songs[0], { schemaVersion: 2, rig: show.rig });
  assert.deepEqual(compiled.errors, []);
  const setup = await provisionRig(new FakeLive({ tempo: 120, bulkTrackVolume: true }), show.rig, [compiled], {
    printEnabled: true,
    routes: {
      'source-audio-1': { inputRouting: 'Ext. In' },
      'source-midi-1': { inputRouting: 'All Ins' },
      'source-midi-2': { inputRouting: 'All Ins' },
    },
  });
  const bindings = createRuntimeBindings(compiled, {
    songBank: setup.slotBanks.bySong['twelve-bars'],
    bindingTable: setup.bindingTable,
    rigPlan: setup.plan,
  });
  const calls = [];
  const adapter = {
    async stopAllClipsNow(requests) {
      calls.push(['stopAllClipsNow', requests]);
      return requests.map(({ track }) => ({ track, stopped: true, playingSlots: [] }));
    },
    async armTracks(tracks, armed) {
      calls.push(['armTracks', tracks]);
      return tracks.map((track) => ({ track, armed }));
    },
    async stopTracksNow() { throw new Error('Panic must not stop track by track'); },
    async stopTrackNow() { throw new Error('Panic must not stop one track at a time'); },
    async getTransport() { return { beats: 12, isPlaying: true, tempo: 120, sigNum: 4, sigDen: 4 }; },
  };
  const recovery = new RecoveryController({
    adapter, scheduler: { cancelAll() {} }, compiled, hud: { emit() {} }, bindings,
  });
  await recovery.panic();
  assert.deepEqual(calls.map(([method]) => method), ['stopAllClipsNow', 'armTracks']);
  const [, requests] = calls[0];
  assert.deepEqual(requests.map(({ track }) => track), recovery.allTracks());
  assert.deepEqual(calls[1][1], recovery.allTracks());
  const assetWindow = [0, 1, 2, 3, 4, 5, 6, 7, 8];
  assert.deepEqual(Object.fromEntries(requests.map(({ track, slots }) => [track, slots])), {
    'ARR-L1-Audio': [0, 1, 2, 3],
    'ARR-L2-Audio': [3],
    'ARR-L3-Audio': [3],
    'ARR-L4-Audio': [3],
    'ARR-L1-MIDI': [0, 1, 3],
    'ARR-L2-MIDI': [0, 1, 3],
    'ARR-L3-MIDI': [3],
    'ARR-L4-MIDI': [3],
    'ARR-L5-MIDI': [3],
    'ARR-L6-MIDI': [3],
    'ARR-L7-MIDI': [3],
    'ARR-L8-MIDI': [3],
    'ARR-A1': assetWindow,
    'ARR-A2': assetWindow,
    'ARR-A3': assetWindow,
    'ARR-A4': assetWindow,
    'ARR-A5': assetWindow,
    'ARR-A6': assetWindow,
    'ARR-A7': assetWindow,
    'ARR-A8': assetWindow,
    'ARR-Print': [0, 1, 2, 3, 4, 5, 6, 7],
  });
});
