// Series CY4 (2026-09-22): bar-line commands cost Live only what they decide
// on. On the maintainer's rig queueStopTrack took 115 ms p50 and fireSlots 29 ms for
// four lanes; the audit found repeated track resolves, full slot reads the
// decision never used, and a quantization set-and-restore when the value was
// already in place. These count the LiveAPI gets, sets and getcounts one
// command makes against the real bridge file (tools/bridge-vm.mjs records
// them). Every setter still reads back (AGENTS.md): nothing here removes a
// read-back of a value that was set.
import assert from 'node:assert/strict';
import test from 'node:test';
import { flush, loadBridge } from './bridge-vm.mjs';

const LANES = ['ARR-L1-Audio', 'ARR-L2-Audio', 'ARR-L3-MIDI', 'ARR-L4-MIDI'];
const TRACK_PATH = /^live_set tracks \d+$/u;

async function warmBridge(tracks) {
  const bridge = await loadBridge({ tracks });
  bridge.host.probe();
  await flush();
  // The first resolve reads every track name into the cache; later ones read
  // the count and the one name they chose.
  const warm = await bridge.command('getSlot', [bridge.records[0].name, 0]);
  assert.equal(warm.ok, true, JSON.stringify(warm));
  return bridge;
}

async function counted(bridge, method, args) {
  const from = bridge.liveCalls.length;
  const reply = await bridge.command(method, args);
  assert.equal(reply.ok, true, JSON.stringify(reply));
  return { reply, calls: bridge.liveCalls.slice(from) };
}

const count = (calls, predicate) => calls.filter(predicate).length;
const trackNameReads = (calls) => count(calls, ({ op, path, property }) => (
  op === 'get' && property === 'name' && TRACK_PATH.test(path)
));
const reads = (calls, name) => count(calls, ({ op, property }) => op === 'get' && property === name);
const writes = (calls, name) => count(calls, ({ op, property }) => op === 'set' && property === name);
const beforeFirstFire = (calls) => calls.slice(0, calls.findIndex(({ op, property }) => op === 'call' && property === 'fire'));
const afterFirstFire = (calls) => calls.slice(calls.findIndex(({ op, property }) => op === 'call' && property === 'fire') + 1);

const playbackLanes = () => LANES.map((name) => ({
  name, type: name.endsWith('MIDI') ? 'midi' : 'audio', slots: [{ hasClip: true }, {}],
}));
const playingLanes = () => LANES.map((name) => ({
  name,
  type: name.endsWith('MIDI') ? 'midi' : 'audio',
  playingSlotIndex: 0,
  slots: [{ hasClip: true, isPlaying: true }, {}],
}));

test('a launch at the quantization already in place reads it once and writes nothing', async () => {
  const bridge = await warmBridge(playbackLanes());
  const { calls } = await counted(bridge, 'fireSlots', [
    LANES.map((track) => ({ track, slot: 0, options: { quantization: 'bar' } })),
  ]);
  assert.equal(reads(calls, 'clip_trigger_quantization'), 1);
  assert.equal(writes(calls, 'clip_trigger_quantization'), 0);
  assert.equal(count(calls, ({ op, property }) => op === 'call' && property === 'fire'), 4);
  assert.deepEqual(bridge.records.map(({ firedSlotIndex }) => firedSlotIndex), [0, 0, 0, 0]);
});

test('a launch at another quantization sets it, reads it back, restores it and reads that back', async () => {
  const bridge = await warmBridge(playbackLanes());
  const { calls } = await counted(bridge, 'fireSlots', [
    LANES.map((track) => ({ track, slot: 0, options: { quantization: 'beat' } })),
  ]);
  assert.equal(reads(calls, 'clip_trigger_quantization'), 3);
  assert.equal(writes(calls, 'clip_trigger_quantization'), 2);
  assert.equal(bridge.song.clipTriggerQuantization, 4, 'the original is restored');
});

test('fireSlots of four lanes resolves each track once and reads the song time once before firing', async () => {
  const bridge = await warmBridge(playbackLanes());
  bridge.song.currentSongTime = 3;
  const { reply, calls } = await counted(bridge, 'fireSlots', [
    LANES.map((track) => ({ track, slot: 0, options: { quantization: 'bar', targetBeat: 4 } })),
  ]);
  assert.equal(trackNameReads(calls), 4, 'one resolve per lane');
  assert.equal(reads(beforeFirstFire(calls), 'current_song_time'), 1, 'one beat for the pre-fire checks');
  // One full slot read before the fire (the observation) and one after it
  // (the read-back's first sample): no separate read for has_clip.
  assert.equal(reads(calls, 'has_clip'), 8);
  assert.ok(reply.result.every(({ launchAccepted, launchGuard }) => launchAccepted && launchGuard.observedAtBeat === 3));
});

test('fireSlots still refuses an empty slot', async () => {
  const bridge = await warmBridge(playbackLanes());
  const refused = await bridge.command('fireSlots', [[{ track: LANES[0], slot: 1, options: { quantization: 'bar' } }]]);
  assert.equal(refused.ok, false);
  assert.equal(refused.error.code, 'slot.empty');
});

test('fireSlot resolves its track once and reads the song time once before firing', async () => {
  const bridge = await warmBridge(playbackLanes());
  bridge.song.currentSongTime = 3;
  const { reply, calls } = await counted(bridge, 'fireSlot', [LANES[0], 0, { quantization: 'bar', targetBeat: 4 }]);
  assert.equal(trackNameReads(calls), 1);
  assert.equal(reads(beforeFirstFire(calls), 'current_song_time'), 1);
  assert.equal(writes(calls, 'clip_trigger_quantization'), 0);
  assert.equal(reply.result.launchAccepted, true);
  assert.equal(reply.result.launchGuard.observedAtBeat, 3);
});

test('queueStopTracks of four resolves each track once and polls only the trigger and the two indexes', async () => {
  const bridge = await warmBridge(playingLanes());
  const { reply, calls } = await counted(bridge, 'queueStopTracks', [
    LANES.map((track) => ({ track, slot: 1, options: { quantization: 'bar' } })),
  ]);
  assert.equal(trackNameReads(calls), 4, 'one resolve per lane');
  assert.equal(writes(calls, 'clip_trigger_quantization'), 0);
  const poll = afterFirstFire(calls).filter(({ op, property }) => !(op === 'call' && property === 'fire'));
  assert.deepEqual(
    [...new Set(poll.map(({ op, property }) => `${op} ${property}`))].sort(),
    ['get fired_slot_index', 'get is_triggered', 'get playing_slot_index'],
  );
  assert.equal(poll.length, 12, 'three reads per lane');
  assert.ok(reply.result.every(({ launchAccepted, firedSlotIndex, hasClip, hasStopButton }) => (
    launchAccepted && firedSlotIndex === -2 && hasClip === false && hasStopButton === true
  )));
});

test('queueStopTrack resolves its track once and polls only the trigger and the two indexes', async () => {
  const bridge = await warmBridge(playingLanes());
  const { reply, calls } = await counted(bridge, 'queueStopTrack', [LANES[0], 1, { quantization: 'bar' }]);
  assert.equal(trackNameReads(calls), 1);
  const poll = afterFirstFire(calls);
  assert.deepEqual(poll.map(({ op, property }) => `${op} ${property}`).sort(), [
    'get fired_slot_index', 'get is_triggered', 'get playing_slot_index',
  ]);
  assert.equal(reply.result.stopped, false);
  assert.equal(reply.result.firedSlotIndex, -2);
});

test('queueStopTrack on an idle track still reports it already stopped', async () => {
  const bridge = await warmBridge(playbackLanes());
  const { reply, calls } = await counted(bridge, 'queueStopTrack', [LANES[0], 1, { quantization: 'bar' }]);
  assert.equal(reply.result.alreadyStopped, true);
  assert.equal(count(calls, ({ op }) => op === 'call'), 0);
});

test('a stop skips the slot scan while a track index already says the track is not idle', async () => {
  const slots = Array.from({ length: 8 }, (_, index) => ({ hasClip: index === 0, isPlaying: index === 0 }));
  const bridge = await warmBridge([{ name: 'ARR-L1-MIDI', type: 'midi', playingSlotIndex: 0, slots }]);
  const { calls } = await counted(bridge, 'stopTrackNow', ['ARR-L1-MIDI']);
  const stopAt = calls.findIndex(({ op, property }) => op === 'call' && property === 'stop_all_clips');
  assert.equal(reads(calls.slice(0, stopAt), 'is_triggered'), 0, 'no scan before the stop');
  assert.equal(reads(calls.slice(stopAt), 'is_triggered'), 8, 'one scan, when the indexes read idle');
});

test('the stop read-back scans slots only once the indexes read idle', async () => {
  const slots = Array.from({ length: 8 }, (_, index) => ({ hasClip: index === 0, isPlaying: index === 0 }));
  const bridge = await loadBridge({
    realTimers: true,
    tracks: [{ name: 'ARR-L1-MIDI', type: 'midi', playingSlotIndex: 0, slots, stopClears: false }],
  });
  bridge.host.probe();
  await flush();
  // Live applies the stop 60 ms late: several polls read the track playing.
  setTimeout(() => {
    bridge.records[0].playingSlotIndex = -1;
    bridge.records[0].firedSlotIndex = -2;
  }, 60);
  const from = bridge.liveCalls.length;
  bridge.host.adapter_command('stop-late', encodeURIComponent(JSON.stringify({ method: 'stopTrackNow', args: ['ARR-L1-MIDI'] })));
  const reply = () => bridge.outlets.find(([kind, id]) => kind === 'adapter_result' && id === 'stop-late');
  const deadline = Date.now() + 3_000;
  while (!reply() && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 5));
  const result = JSON.parse(decodeURIComponent(reply()[2]));
  assert.equal(result.ok, true, JSON.stringify(result));
  const calls = bridge.liveCalls.slice(from);
  assert.ok(reads(calls, 'playing_slot_index') >= 4, 'the read-back polled while the track played');
  assert.equal(reads(calls, 'is_triggered'), 8, 'one scan, when the indexes read idle');
});

test('getLaunchDiagnostics reads no track name the resolve cache already holds', async () => {
  const bridge = await warmBridge(playbackLanes());
  const { reply, calls } = await counted(bridge, 'getLaunchDiagnostics', []);
  assert.equal(trackNameReads(calls), 0);
  assert.deepEqual(reply.result.tracks.map(({ name }) => name), LANES);
});
