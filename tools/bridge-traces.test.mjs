// Take traces (the maintainer's rig walk, 2026-09-19): the three read-only bridge
// operations the runtime's tracer samples, pinned against the real bridge
// file with the LiveAPI stub (tools/bridge-vm.mjs).
import assert from 'node:assert/strict';
import test from 'node:test';
import { flush, loadBridge } from './bridge-vm.mjs';

test('getTrackMeters reads one row per track: meters, mute, monitoring, route, arm and launch indexes', async () => {
  const bridge = await loadBridge({
    tracks: [
      { name: 'ARR-S1-MIDI', type: 'midi', inputRouting: { display_name: 'All Ins', identifier: 1 }, firedSlotIndex: -1 },
      { name: 'ARR-L1-MIDI', type: 'midi', playingSlotIndex: 0 },
    ],
  });
  bridge.host.probe();
  await flush();
  bridge.song.currentSongTime = 3.5;
  const meters = await bridge.command('getTrackMeters', [['ARR-S1-MIDI', 'ARR-L1-MIDI', 'Master']]);
  assert.equal(meters.ok, true, JSON.stringify(meters));
  assert.equal(meters.result.songTime, 3.5);
  assert.deepEqual(meters.result.tracks.slice(0, 2).map(({ track, inputRouting, playingSlotIndex, monitoring, muted, solo, mutedViaSolo, volume, armed }) => (
    [track, inputRouting, playingSlotIndex, monitoring, muted, solo, mutedViaSolo, volume, armed]
  )), [
    ['ARR-S1-MIDI', 'All Ins', -1, 'in', false, false, false, 0.85, false],
    ['ARR-L1-MIDI', 'No Input', 0, 'in', false, false, false, 0.85, false],
  ]);
  for (const row of meters.result.tracks.slice(0, 2)) {
    assert.equal(typeof row.input, 'number');
    assert.equal(typeof row.output, 'number');
  }
  // The Master by name: its output meter and fader, nothing a track has.
  assert.deepEqual(meters.result.tracks[2], { track: 'Master', output: 0, volume: 0.85 });
  const refused = await bridge.command('getTrackMeters', ['ARR-S1-MIDI']);
  assert.equal(refused.ok, false);
  assert.equal(refused.error.code, 'track.requests');
});

test('getLaunchDiagnostics carries the launch quantization, the selected track and the held records', async () => {
  const bridge = await loadBridge({ tracks: [{ name: 'ARR-L1-MIDI', type: 'midi' }] });
  bridge.host.probe();
  await flush();
  const diagnostics = await bridge.command('getLaunchDiagnostics');
  assert.equal(diagnostics.ok, true, JSON.stringify(diagnostics));
  assert.equal(diagnostics.result.clipTriggerQuantization, 4, 'the stub holds 1 bar');
  assert.equal(diagnostics.result.selectedTrack, null, 'the stub selects nothing');
  assert.deepEqual(diagnostics.result.deferredHolds, []);
  assert.deepEqual(diagnostics.result.tracks.map(({ name }) => name), ['ARR-L1-MIDI']);
});

test('a deferred record is on the hold register while the bridge waits for its window, and off it afterwards', async () => {
  const bridge = await loadBridge({ tracks: [{ name: 'ARR-L2-MIDI', type: 'midi' }], realTimers: true });
  bridge.host.probe();
  await flush();
  const empty = await bridge.command('getDeferredHolds');
  assert.deepEqual(empty.result, { songTime: 0, holds: [] });
  // Sent at beat 15.9 for a take at beat 20: the bridge holds until 16.3
  // (a fifth of a second at 120 bpm; at the rig it is sent 16 beats early).
  bridge.song.currentSongTime = 15.9;
  // Sent by hand: the VM's command helper expects a reply after one flush,
  // and a held record has none yet.
  const requestId = 'held-record';
  bridge.host.adapter_command(requestId, encodeURIComponent(JSON.stringify({
    method: 'armAndFireSlots',
    args: [[{
      track: 'ARR-L2-MIDI', slot: 0, options: { recordLengthBeats: 8, quantization: 'bar', deferToBarWindow: true, targetBeat: 20 },
    }]],
  })));
  await flush();
  const reply = () => bridge.outlets.find(([kind, id]) => kind === 'adapter_result' && id === requestId);
  assert.equal(reply(), undefined, 'the record is held, not answered');
  const held = await bridge.command('getDeferredHolds');
  assert.equal(held.result.holds.length, 1, JSON.stringify(held.result));
  const [hold] = held.result.holds;
  assert.equal(hold.track, 'ARR-L2-MIDI');
  assert.equal(hold.slot, 0);
  assert.equal(hold.targetBeat, 20);
  assert.equal(hold.heldSinceBeat, 15.9);
  assert.equal(typeof hold.heldSinceMs, 'number');
  const diagnostics = await bridge.command('getLaunchDiagnostics');
  assert.equal(diagnostics.result.deferredHolds.length, 1, 'the diagnostics carry the same register');
  // The run is gone and the clock jumps past the target: the hold ends, the
  // launch guard refuses the late fire, and the register is clean again.
  bridge.song.currentSongTime = 100;
  const deadline = Date.now() + 5_000;
  while (!reply() && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
  assert.ok(reply(), 'the hold ended once the clock passed the target');
  const fired = JSON.parse(decodeURIComponent(reply()[2]));
  assert.equal(fired.ok, false);
  const after = await bridge.command('getDeferredHolds');
  assert.deepEqual(after.result.holds, []);
});

// The revoke's contract: a held bulk record rejects with slot.launch_revoked
// itself, not the batch wrapper's read-back code, so a Stop is not reported
// as a refused launch (the maintainer's 14 fixed-build runs, 2026-09-19).
test('a revoked bulk record rejects with slot.launch_revoked within a quarter second', async () => {
  const bridge = await loadBridge({ tracks: [{ name: 'ARR-L2-MIDI', type: 'midi' }], realTimers: true });
  bridge.host.probe();
  await flush();
  bridge.song.currentSongTime = 4.3;
  const requestId = 'held-then-revoked';
  bridge.host.adapter_command(requestId, encodeURIComponent(JSON.stringify({
    method: 'armAndFireSlots',
    args: [[{
      track: 'ARR-L2-MIDI', slot: 0, options: { recordLengthBeats: 8, quantization: 'bar', deferToBarWindow: true, targetBeat: 20 },
    }]],
  })));
  await flush();
  const reply = () => bridge.outlets.find(([kind, id]) => kind === 'adapter_result' && id === requestId);
  assert.equal(reply(), undefined, 'held');
  const revoked = await bridge.command('revokeDeferredHolds', ['Panic']);
  assert.equal(revoked.result.revoked.length, 1);
  assert.equal(revoked.result.revoked[0].track, 'ARR-L2-MIDI');
  const startedAt = Date.now();
  while (!reply() && Date.now() - startedAt < 2_000) await new Promise((resolve) => setTimeout(resolve, 20));
  assert.ok(reply(), 'the hold ended on the revoke');
  assert.ok(Date.now() - startedAt < 600, `revoke took ${Date.now() - startedAt} ms`);
  const failed = JSON.parse(decodeURIComponent(reply()[2]));
  assert.equal(failed.ok, false);
  assert.equal(failed.error.code, 'slot.launch_revoked');
  assert.equal(failed.error.details.failures[0].code, 'slot.launch_revoked');
  assert.equal(failed.error.details.failures[0].details.reason, 'Panic');
  assert.deepEqual((await bridge.command('getDeferredHolds')).result.holds, []);
});
