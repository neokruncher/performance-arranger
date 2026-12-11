// PFR (2026-09-08): stopTrackNow clears a queued launch, and the play
// read-back waits a Live count-in out. Both pinned against the real bridge
// file with the LiveAPI stub (tools/bridge-vm.mjs).
//
// At the rig two Starts rolled back with transport.play_readback. The probe
// (harness/live/start-idle-probe.mjs) showed a bar-quantized record launch,
// fired just before a Panic, blinking through the transport stop and the
// Reset: stopTrackNow's "nothing playing" early return never touched it, and
// Live counted in a whole bar before the next start_playing honoured it.
import assert from 'node:assert/strict';
import test from 'node:test';
import { flush, loadBridge } from './bridge-vm.mjs';

test('stopTrackNow stops a track whose launch is queued but not yet playing', async () => {
  const bridge = await loadBridge({ tracks: [{ name: 'ARR-L1-Audio', firedSlotIndex: 0 }] });
  bridge.host.probe();
  await flush();
  const stopped = await bridge.command('stopTrackNow', ['ARR-L1-Audio']);
  assert.equal(stopped.ok, true, JSON.stringify(stopped));
  assert.deepEqual(stopped.result, { stopped: true, playingSlots: [], clearedLaunch: true, clearedTrigger: false });
  assert.equal(bridge.records[0].stopAllClipsCalls, 1, 'the unquantized stop was sent');
  assert.equal(bridge.records[0].firedSlotIndex, -2);
});

test('stopTrackNow leaves an idle track alone', async () => {
  const bridge = await loadBridge({ tracks: [{ name: 'ARR-L1-Audio' }] });
  bridge.host.probe();
  await flush();
  const stopped = await bridge.command('stopTrackNow', ['ARR-L1-Audio']);
  assert.deepEqual(stopped.result, { stopped: true, playingSlots: [], clearedLaunch: false, clearedTrigger: false });
  assert.equal(bridge.records[0].stopAllClipsCalls, 0);
});

test('stopTrackNow fails read-back when Live keeps the launch queued', async () => {
  const bridge = await loadBridge({ tracks: [{ name: 'ARR-L1-Audio', firedSlotIndex: 0, stopClears: false }] });
  bridge.host.probe();
  await flush();
  const stopped = await bridge.command('stopTrackNow', ['ARR-L1-Audio']);
  assert.equal(stopped.ok, false);
  assert.equal(stopped.error.code, 'track.stop_readback');
  assert.equal(stopped.error.details.fired, 0);
  assert.ok(bridge.records[0].stopAllClipsCalls > 1, 'the stop was reasserted while waiting');
});

test('play waits a count-in out instead of timing out at one second', async () => {
  const bridge = await loadBridge({ tracks: [{ name: 'ARR-L1-Audio' }] });
  bridge.host.probe();
  await flush();
  // Live counts in for 1.6 s, then plays.
  const startedAt = Date.now();
  bridge.song.isCountingIn = () => Date.now() - startedAt < 1_600;
  bridge.song.isPlaying = () => Date.now() - startedAt >= 1_600;
  const played = await bridge.command('play');
  assert.equal(played.ok, true, JSON.stringify(played));
  assert.equal(played.result, true);
  assert.ok(Date.now() - startedAt >= 1_500, 'the read-back returned before Live played');
});

test('play still fails at one second when Live neither plays nor counts in', async () => {
  const bridge = await loadBridge({ tracks: [{ name: 'ARR-L1-Audio' }] });
  bridge.host.probe();
  await flush();
  const startedAt = Date.now();
  const played = await bridge.command('play');
  assert.equal(played.ok, false);
  assert.equal(played.error.code, 'transport.play_readback');
  assert.equal(played.error.details.countedIn, false);
  const elapsed = Date.now() - startedAt;
  assert.ok(elapsed >= 900 && elapsed < 3_000, `timed out after ${elapsed} ms`);
});

// The maintainer's rig walk, 2026-09-19 (13 traced runs): a record fired into an EMPTY
// slot shows in the slot's is_triggered and never in fired_slot_index, so the
// stop's "nothing playing, nothing fired" early return skipped the lane and
// the trigger recorded the lane from beat 0 of the next run.
test('stopTrackNow stops a track whose only sign of life is a triggered empty slot', async () => {
  const bridge = await loadBridge({
    tracks: [{ name: 'ARR-L2-MIDI', type: 'midi', slots: [{ isTriggered: true }, {}] }],
  });
  bridge.host.probe();
  await flush();
  const stopped = await bridge.command('stopTrackNow', ['ARR-L2-MIDI']);
  assert.equal(stopped.ok, true, JSON.stringify(stopped));
  assert.deepEqual(stopped.result, { stopped: true, playingSlots: [], clearedLaunch: false, clearedTrigger: true });
  assert.equal(bridge.records[0].stopAllClipsCalls, 1, 'the unquantized stop was sent');
  assert.equal(bridge.records[0].slots[0].isTriggered, false);
});

test('stopTracksNow (Panic) clears a triggered empty slot on one lane and leaves the idle lanes alone', async () => {
  const bridge = await loadBridge({
    tracks: [
      { name: 'ARR-L1-MIDI', type: 'midi', slots: [{ hasClip: true }] },
      { name: 'ARR-L2-MIDI', type: 'midi', slots: [{ isTriggered: true }] },
    ],
  });
  bridge.host.probe();
  await flush();
  const stopped = await bridge.command('stopTracksNow', [['ARR-L1-MIDI', 'ARR-L2-MIDI']]);
  assert.equal(stopped.ok, true, JSON.stringify(stopped));
  assert.deepEqual(stopped.result.map(({ track, stopped: done, clearedTrigger }) => [track, done, clearedTrigger]), [
    ['ARR-L1-MIDI', true, false],
    ['ARR-L2-MIDI', true, true],
  ]);
  assert.equal(bridge.records[0].stopAllClipsCalls, 0);
  assert.equal(bridge.records[1].stopAllClipsCalls, 1);
  assert.equal(bridge.records[1].slots[0].isTriggered, false);
});

test('a stop fails read-back when Live keeps an empty slot triggered', async () => {
  const bridge = await loadBridge({
    tracks: [{ name: 'ARR-L2-MIDI', type: 'midi', slots: [{ isTriggered: true }], stopClears: false }],
  });
  bridge.host.probe();
  await flush();
  const stopped = await bridge.command('stopTrackNow', ['ARR-L2-MIDI']);
  assert.equal(stopped.ok, false);
  assert.equal(stopped.error.code, 'track.stop_readback');
  assert.deepEqual(stopped.error.details.triggered, [0]);
});

// Series CY3 (maintainer, 2026-09-19: every track in the Set is the Arranger's):
// Panic and Stop send ONE Song-level unquantized stop, then read back only
// the slots the plan names on the tracks it names, at the launch path's
// 100 ms cadence. On his rig the per-track stopTracksNow took 179 ms p50.
test('stopAllClipsNow sends one Song-level stop and reads back the named tracks idle', async () => {
  const bridge = await loadBridge({
    tracks: [
      { name: 'ARR-L1-MIDI', type: 'midi', playingSlotIndex: 0, slots: [{ hasClip: true, isPlaying: true }, {}] },
      { name: 'ARR-L2-MIDI', type: 'midi', slots: [{ isTriggered: true }, {}] },
    ],
  });
  bridge.host.probe();
  await flush();
  const stopped = await bridge.command('stopAllClipsNow', [[
    { track: 'ARR-L1-MIDI', slots: [0, 1] },
    { track: 'ARR-L2-MIDI', slots: [0] },
  ]]);
  assert.equal(stopped.ok, true, JSON.stringify(stopped));
  assert.deepEqual(stopped.result.map(({ track, stopped: done }) => [track, done]), [
    ['ARR-L1-MIDI', true],
    ['ARR-L2-MIDI', true],
  ]);
  assert.equal(bridge.song.stopAllClipsCalls, 1, 'one Set-wide stop');
  assert.deepEqual(bridge.records.map(({ stopAllClipsCalls }) => stopAllClipsCalls), [0, 0], 'no per-track stop');
  assert.equal(bridge.records[1].slots[0].isTriggered, false);
  assert.deepEqual(bridge.unmodeledCalls, []);
});

test('stopAllClipsNow fails read-back naming the track and slot Live keeps triggered, without re-asserting', async () => {
  const bridge = await loadBridge({
    tracks: [
      { name: 'ARR-L1-MIDI', type: 'midi', slots: [{}] },
      { name: 'ARR-L2-MIDI', type: 'midi', slots: [{}, { isTriggered: true }], stopClears: false },
    ],
  });
  bridge.host.probe();
  await flush();
  const stopped = await bridge.command('stopAllClipsNow', [[
    { track: 'ARR-L1-MIDI', slots: [0] },
    { track: 'ARR-L2-MIDI', slots: [0, 1] },
  ]]);
  assert.equal(stopped.ok, false);
  assert.equal(stopped.error.code, 'track.stop_readback');
  assert.equal(stopped.error.details.track, 'ARR-L2-MIDI');
  assert.deepEqual(stopped.error.details.triggered, [1]);
  assert.equal(bridge.song.stopAllClipsCalls, 1, 'the stop is sent once, never re-asserted');
});

test('stopAllClipsNow refuses a request that names no slot list', async () => {
  const bridge = await loadBridge({ tracks: [{ name: 'ARR-L1-MIDI', type: 'midi' }] });
  bridge.host.probe();
  await flush();
  const stopped = await bridge.command('stopAllClipsNow', [[{ track: 'ARR-L1-MIDI' }]]);
  assert.equal(stopped.ok, false);
  assert.equal(stopped.error.code, 'track.requests');
  assert.equal(bridge.song.stopAllClipsCalls, 0);
});

// CY3 review (2026-09-22): the 300 ms post-fire grace is paid only while a
// track the bridge just fired still LOOKS idle, as trackIdleForStop keeps
// it. A Stop right after a fire whose trigger already shows is not delayed.
// Real timers, so the waits are the bridge's own.
async function timedCommand(bridge, requestId, method, args) {
  bridge.host.adapter_command(requestId, encodeURIComponent(JSON.stringify({ method, args })));
  const reply = () => bridge.outlets.find(([kind, id]) => kind === 'adapter_result' && id === requestId);
  const deadline = Date.now() + 3_000;
  while (!reply() && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.ok(reply(), `no adapter_result for ${method}`);
  return JSON.parse(decodeURIComponent(reply()[2]));
}

test('stopAllClipsNow does not wait out the grace for a fired track whose trigger already shows', async () => {
  const bridge = await loadBridge({
    realTimers: true,
    tracks: [{ name: 'ARR-L2-MIDI', type: 'midi', slots: [{ isTriggered: true }, {}] }],
  });
  bridge.host.probe();
  await flush();
  const fired = await timedCommand(bridge, 'fire-1', 'fireSlot', ['ARR-L2-MIDI', 0, { recordLengthBeats: 4, quantization: 'bar' }]);
  assert.equal(fired.ok, true, JSON.stringify(fired));
  await new Promise((resolve) => setTimeout(resolve, 50));
  const startedAt = Date.now();
  const stopped = await timedCommand(bridge, 'stop-1', 'stopAllClipsNow', [[{ track: 'ARR-L2-MIDI', slots: [0] }]]);
  const elapsed = Date.now() - startedAt;
  assert.equal(stopped.ok, true, JSON.stringify(stopped));
  assert.equal(bridge.song.stopAllClipsCalls, 1);
  assert.equal(bridge.records[0].slots[0].isTriggered, false);
  assert.ok(elapsed < 150, `the stop waited ${elapsed} ms behind a trigger that already showed`);
});

test('stopAllClipsNow waits at most the remaining grace for a fired track that shows nothing yet', async () => {
  const bridge = await loadBridge({
    realTimers: true,
    tracks: [{ name: 'ARR-L2-MIDI', type: 'midi', slots: [{ isTriggered: true }, {}] }],
  });
  bridge.host.probe();
  await flush();
  const firedAt = Date.now();
  const fired = await timedCommand(bridge, 'fire-2', 'fireSlot', ['ARR-L2-MIDI', 0, { recordLengthBeats: 4, quantization: 'bar' }]);
  assert.equal(fired.ok, true, JSON.stringify(fired));
  // Live has not shown the trigger yet: the track reads idle.
  bridge.records[0].slots[0].isTriggered = false;
  await new Promise((resolve) => setTimeout(resolve, 50));
  const stopped = await timedCommand(bridge, 'stop-2', 'stopAllClipsNow', [[{ track: 'ARR-L2-MIDI', slots: [0] }]]);
  const sinceFire = Date.now() - firedAt;
  assert.equal(stopped.ok, true, JSON.stringify(stopped));
  assert.equal(bridge.song.stopAllClipsCalls, 1);
  assert.ok(sinceFire >= 290, `the stop went out ${sinceFire} ms after the fire, inside the grace`);
  assert.ok(sinceFire < 450, `the stop waited ${sinceFire} ms, past the grace`);
});

test('stopAllClipsNow reports a named slot past the track\'s last instead of hiding it', async () => {
  const bridge = await loadBridge({ tracks: [{ name: 'ARR-L1-MIDI', type: 'midi', slots: [{}, {}] }] });
  bridge.host.probe();
  await flush();
  const stopped = await bridge.command('stopAllClipsNow', [[{ track: 'ARR-L1-MIDI', slots: [1, 7] }]]);
  assert.equal(stopped.ok, true, JSON.stringify(stopped));
  assert.deepEqual(stopped.result, [{ track: 'ARR-L1-MIDI', stopped: true, playingSlots: [], skippedSlots: [7] }]);
});
