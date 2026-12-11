// S3c: automation reaches Main, a track's sends and its Rack's macros. These
// pin the bridge's three new target shapes, its `automationTargets` read and
// the return-track probe ops against the real bridge file with a LiveAPI stub
// shaped as the plan guessed Live 12.4.5's LOM; the semantics boot proves the
// guess (core/adapter/conformance.js).
import assert from 'node:assert/strict';
import test from 'node:test';
import { flush, loadBridge } from './bridge-vm.mjs';

const RACK = {
  name: 'Instrument Rack',
  className: 'InstrumentGroupDevice',
  classDisplayName: 'Instrument Rack',
  chains: ['Keys', 'Pad'],
  visibleMacroCount: 2,
  parameters: [
    { name: 'Device On', value: 1 },
    { name: 'Brightness', originalName: 'Macro 1', value: 0.1 },
    { name: 'Macro 2', originalName: 'Macro 2', value: 0.2 },
    { name: 'Macro 3', originalName: 'Macro 3', value: 0.3 },
    { name: 'Chain Selector', value: 0 },
  ],
};

async function probed(options) {
  const bridge = await loadBridge(options);
  bridge.host.probe();
  await flush();
  return bridge;
}

const ok = (response) => {
  assert.equal(response.ok, true, JSON.stringify(response));
  return response.result;
};

test('Main/volume resolves to the master track mixer volume', async () => {
  const bridge = await probed({ mainVolume: 0.8 });
  assert.equal(ok(await bridge.command('getParam', ['Main/volume'])), 0.8);
  assert.equal(ok(await bridge.command('setParam', ['Main/volume', 0.5])), 0.5);
  assert.equal(bridge.master.volume, 0.5);
});

test('a send resolves by its return name without Live\'s letter, and a missing return fails naming it', async () => {
  const bridge = await probed({ tracks: ['ARR-Tone'], returns: ['Reverb', 'Delay'] });
  assert.equal(ok(await bridge.command('setParam', ['ARR-Tone/send/Delay', 0.3])), 0.3);
  assert.deepEqual(bridge.records[0].sends, [0, 0.3]);
  const missing = await bridge.command('setParam', ['ARR-Tone/send/Verb', 0.3]);
  assert.equal(missing.ok, false);
  assert.equal(missing.error.code, 'param.missing');
  assert.match(missing.error.message, /no return named Verb/u);
});

test('a macro resolves by its current name, and a missing macro fails naming it', async () => {
  const bridge = await probed({ tracks: [{ name: 'Rack Host', type: 'midi', devices: [structuredClone(RACK)] }] });
  assert.equal(ok(await bridge.command('setParam', ['Rack Host/macro/Brightness', 0.7])), 0.7);
  assert.equal(bridge.records[0].devices[0].parameters[1].value, 0.7);
  const missing = await bridge.command('getParam', ['Rack Host/macro/Cutoff']);
  assert.equal(missing.ok, false);
  assert.equal(missing.error.code, 'param.missing');
  assert.match(missing.error.message, /no macro named Cutoff/u);
});

test('automationTargets lists volume, pan, sends in return order and macros to the visible count', async () => {
  const bridge = await probed({
    tracks: ['ARR-Tone', { name: 'Rack Host', type: 'midi', devices: [structuredClone(RACK)] }],
    returns: ['Reverb', 'Delay'],
    mainVolume: 0.9,
  });
  assert.deepEqual(ok(await bridge.command('automationTargets', ['ARR-Tone'])), {
    track: 'ARR-Tone',
    volume: { target: 'ARR-Tone/volume', value: 0.85 },
    pan: { target: 'ARR-Tone/pan', value: 0 },
    sends: [
      { name: 'Reverb', target: 'ARR-Tone/send/Reverb', value: 0 },
      { name: 'Delay', target: 'ARR-Tone/send/Delay', value: 0 },
    ],
    macros: [],
  });
  assert.deepEqual(ok(await bridge.command('automationTargets', ['Rack Host'])).macros, [
    { name: 'Brightness', target: 'Rack Host/macro/Brightness', value: 0.1 },
    { name: 'Macro 2', target: 'Rack Host/macro/Macro 2', value: 0.2 },
  ]);
  assert.deepEqual(ok(await bridge.command('automationTargets', ['Main'])), {
    track: 'Main', volume: { target: 'Main/volume', value: 0.9 },
  });
});

test('the probe return track is created by name and deleted by name, ARR- names only', async () => {
  const bridge = await probed({ tracks: ['ARR-Tone'], returns: ['Reverb'] });
  assert.deepEqual(ok(await bridge.command('createReturnTrack', ['ARR-Return-Probe'])), {
    name: 'ARR-Return-Probe', index: 1,
  });
  assert.deepEqual(bridge.returns.map(({ name }) => name), ['Reverb', 'ARR-Return-Probe']);
  assert.deepEqual(
    ok(await bridge.command('automationTargets', ['ARR-Tone'])).sends.map(({ name }) => name),
    ['Reverb', 'ARR-Return-Probe'],
  );
  assert.equal(ok(await bridge.command('deleteReturnTrackByName', ['ARR-Return-Probe'])), true);
  assert.deepEqual(bridge.returns.map(({ name }) => name), ['Reverb']);
  const refused = await bridge.command('deleteReturnTrackByName', ['Reverb']);
  assert.equal(refused.ok, false);
  assert.deepEqual(bridge.returns.map(({ name }) => name), ['Reverb']);
});
