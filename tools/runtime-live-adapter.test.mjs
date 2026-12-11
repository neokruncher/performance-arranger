import assert from 'node:assert/strict';
import test from 'node:test';
import { RuntimeLiveAdapter } from '../device/src/lom-bridge/runtime-live-adapter.mjs';
import { LiveAdapterBase } from '../device/src/lom-bridge/live-adapter-base.mjs';
import { RealLiveAdapter } from '../harness/live/real-live-adapter.mjs';

function createBridgeDouble() {
  const tracks = new Map();
  const calls = [];
  const request = async ({ method, args }) => {
    calls.push({ method, args });
    if (method === 'findTracks') return [...tracks.values()].map((track) => ({ ...track }));
    if (method === 'createAudioTrack') {
      const track = { name: args[0], type: 'audio', muted: true, monitoringState: 'off' };
      tracks.set(track.name, track);
      return { ...track };
    }
    if (method === 'insertAudioTrack') {
      const track = { name: args[0], type: 'audio', muted: true, monitoringState: 'off' };
      tracks.set(track.name, track);
      return { ...track, index: args[1] };
    }
    if (method === 'configureTrack') {
      const track = tracks.get(args[0]);
      Object.assign(track, {
        monitoringState: args[1].monitorState,
        ...(args[1].muted === undefined ? {} : { muted: args[1].muted }),
      });
      return { ...track };
    }
    if (method === 'provisionTracks') {
      return args[0].map((spec, index) => {
        const created = !tracks.has(spec.name);
        const track = {
          ...(tracks.get(spec.name) ?? {}),
          name: spec.name,
          type: spec.type,
          index,
          armed: spec.armed,
          muted: spec.muted,
          monitoringState: spec.monitorState,
        };
        tracks.set(track.name, track);
        return {
          created,
          track: { ...track },
          slot: { hasClip: false, hasStopButton: true },
        };
      });
    }
    if (method === 'inspectTrack') return { ...tracks.get(args[0]) };
    if (method === 'setThru') {
      tracks.get(args[0]).muted = !args[1];
      return args[1];
    }
    if (method === 'setTracksThru') {
      return args[0].map((name) => {
        tracks.get(name).muted = !args[1];
        return { track: name, thru: args[1] };
      });
    }
    throw new Error(`unexpected bridge command: ${method}`);
  };
  return { calls, request, tracks };
}

test('runtime adapter dispatches native transport ticks without polling the Live bridge', async () => {
  const calls = [];
  const request = async ({ method, args }) => {
    calls.push({ method, args });
    if (method === 'getTransport') {
      return {
        isPlaying: false,
        tempo: 120,
        sigNum: 4,
        sigDen: 4,
        beats: 0,
        bar: 1,
        beatInBar: 0,
      };
    }
    if (method === 'setTempo') return args[0];
    if (method === 'play') return true;
    if (method === 'continuePlaying') return true;
    throw new Error(`unexpected bridge command: ${method}`);
  };
  const adapter = new RuntimeLiveAdapter(request);
  const slowTicks = [];
  const fastTicks = [];
  let releaseSlow;
  const slowReadback = new Promise((resolve) => { releaseSlow = resolve; });
  const stopSlow = await adapter.onTransportTick(async (transport) => {
    slowTicks.push(transport);
    await slowReadback;
  });
  const stopFast = await adapter.onTransportTick((transport) => fastTicks.push(transport));
  await adapter.setTempo(130);
  await adapter.play();
  await adapter.continuePlaying();

  assert.equal(adapter.emitTransportTick(4.25), true);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(adapter.emitTransportTick(5), true);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(slowTicks.map(({ beats }) => beats), [4.25]);
  assert.deepEqual(fastTicks.map(({ beats }) => beats), [4.25, 5]);
  assert.deepEqual(fastTicks.at(-1), {
    isPlaying: true,
    tempo: 130,
    sigNum: 4,
    sigDen: 4,
    beats: 5,
    bar: 2,
    beatInBar: 1,
  });
  assert.equal(calls.filter(({ method }) => method === 'getTransport').length, 1);

  releaseSlow();
  stopSlow();
  stopFast();
});

test('runtime adapter inserts and bulk-provisions fixed-Rig tracks', async () => {
  const bridge = createBridgeDouble();
  const adapter = new RuntimeLiveAdapter(bridge.request);
  assert.deepEqual(await adapter.insertAudioTrack('ARR-Index-Shift', 0), {
    name: 'ARR-Index-Shift',
    type: 'audio',
    muted: true,
    monitoringState: 'off',
    index: 0,
  });
  assert.deepEqual(bridge.calls.at(-1), {
    method: 'insertAudioTrack',
    args: ['ARR-Index-Shift', 0],
  });
  assert.equal((await adapter.provisionTracks([{
    name: 'ARR-Bulk',
    type: 'audio',
    stopSlot: 1,
    monitorState: 'off',
    muted: false,
    armed: false,
  }]))[0].track.name, 'ARR-Bulk');
  assert.equal(bridge.calls.at(-1).method, 'provisionTracks');
  const callsBeforeChunking = bridge.calls.length;
  await adapter.provisionTracks(Array.from({ length: 9 }, (_, index) => ({
    name: `ARR-Bulk-${index + 1}`,
    type: 'audio',
    stopSlot: 1,
    monitorState: 'off',
    muted: false,
    armed: false,
  })));
  assert.deepEqual(
    bridge.calls.slice(callsBeforeChunking).map(({ method, args }) => [method, args[0].length]),
    Array.from({ length: 9 }, () => ['provisionTracks', 1]),
  );
  const callsBeforePeerRouting = bridge.calls.length;
  const peerRouted = await adapter.provisionTracks([{
    name: 'ARR-Peer-Source',
    type: 'audio',
    outputRouting: 'ARR-Peer-Bus',
    monitorState: 'in',
    muted: true,
    armed: false,
  }, {
    name: 'ARR-Peer-Bus',
    type: 'audio',
    outputRouting: 'Main',
    monitorState: 'in',
    muted: false,
    armed: false,
  }]);
  const peerCalls = bridge.calls.slice(callsBeforePeerRouting);
  assert.equal(peerCalls.length, 4);
  assert.equal(peerCalls[0].args[0][0].outputRouting, undefined);
  assert.equal(peerCalls[2].args[0][0].outputRouting, 'ARR-Peer-Bus');
  assert.deepEqual(peerRouted.map(({ created }) => created), [true, true]);
});

test('runtime and harness adapters bound slot read-backs below the Max message ceiling', async () => {
  const requests = Array.from({ length: 10 }, (_, slot) => ({ track: 'ARR-L1-Audio', slot }));
  for (const adapter of [
    new RuntimeLiveAdapter(async () => []),
    new RealLiveAdapter({}),
  ]) {
    const calls = [];
    const resolvers = [];
    adapter.command = async (method, batch) => {
      calls.push({ method, batch });
      return new Promise((resolve) => {
        resolvers.push(() => resolve(batch.map(({ track, slot }) => ({ track, slot }))));
      });
    };
    const pending = adapter.getSlots(requests);
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(calls.map(({ method, batch }) => [method, batch.length]), [
      ['getSlots', 4],
      ['getSlots', 4],
      ['getSlots', 2],
    ]);
    resolvers.forEach((resolve) => resolve());
    assert.deepEqual(await pending, requests);
  }
});

test('production and harness adapters inherit one forwarding, batching, and grid implementation', () => {
  assert.equal(new RuntimeLiveAdapter(async () => undefined)
    .capabilities.deferredBarRecordLaunch, true);
  assert.equal(new RealLiveAdapter({}).capabilities.deferredBarRecordLaunch, true);
  for (const method of [
    'getTransport',
    'setTempo',
    'setTimeSignature',
    'setSongTime',
    'getSlots',
    'provisionTracks',
    'waitForSlot',
    'onBar',
  ]) {
    assert.equal(RuntimeLiveAdapter.prototype[method], LiveAdapterBase.prototype[method], method);
    assert.equal(RealLiveAdapter.prototype[method], LiveAdapterBase.prototype[method], method);
  }
});

// S2d: a key is `Root Scale` as Live's control bar shows it. The adapter base
// owns the name check — core/model/key.js is the one list, and the bridge
// cannot import it — so a scale or root Live does not name is refused as
// scale.name_invalid / scale.root_invalid before anything reaches Live; the
// bridge's own read-back mismatch is scale.readback. The bridge speaks
// root_note integers; the adapter speaks pitch-class names both ways.
test('the adapter refuses a scale or root Live does not name before the bridge is asked', async () => {
  const calls = [];
  const song = { rootNote: 0, scaleName: 'Major', scaleMode: false };
  const request = async ({ method, args }) => {
    calls.push({ method, args });
    if (method === 'getSetScale') return { ...song };
    if (method === 'setSetScale') {
      [song.rootNote, song.scaleName, song.scaleMode] = args;
      return { ...song };
    }
    throw new Error(`unexpected bridge command: ${method}`);
  };
  const adapter = new RuntimeLiveAdapter(request);
  assert.deepEqual(await adapter.getSetScale(), { root: 'C', rootNote: 0, scale: 'Major', scaleMode: false });
  assert.deepEqual(
    await adapter.setSetScale({ root: 'A', scale: 'Minor Pentatonic' }),
    { root: 'A', rootNote: 9, scale: 'Minor Pentatonic', scaleMode: true },
  );
  // T7: a key write turns Scale mode on (Push's pads follow it).
  assert.deepEqual(calls.at(-1), { method: 'setSetScale', args: [9, 'Minor Pentatonic', true] });
  const before = calls.length;
  await assert.rejects(adapter.setSetScale({ root: 'A', scale: 'Not A Live Scale' }), (error) => (
    error.code === 'scale.name_invalid' && error.details.scale === 'Not A Live Scale'
  ));
  await assert.rejects(adapter.setSetScale({ root: 'Db', scale: 'Major' }), (error) => (
    error.code === 'scale.root_invalid' && error.details.root === 'Db'
  ));
  await assert.rejects(adapter.setSetScale('A Minor'), (error) => error.code === 'scale.key');
  assert.equal(calls.length, before, 'a refused key never reaches the bridge');
});
