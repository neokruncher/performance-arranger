import assert from 'node:assert/strict';
import test from 'node:test';
import { AdapterError } from '../adapter/adapter.js';
import { FakeLive } from '../adapter/fake-live.js';
import { MonitorController } from './monitor.js';

test('monitor actions gate only the prepared input while Source monitoring stays open', async () => {
  const direct = new FakeLive({ directMonitoring: true });
  await direct.createAudioTrack('Guitar');
  await direct.configureTrack('Guitar', { inputRouting: 'No Input', monitorState: 'in' });
  const controller = new MonitorController({
    adapter: direct,
    sourceInputs: {
      Guitar: {
        track: 'Guitar',
        sourceBankId: 'source-audio-1',
        captureInputRouting: 'Ext. In',
        captureInputSubRouting: '1',
        idleInputRouting: 'No Input',
      },
    },
    activeSources: ['Guitar'],
  });
  assert.deepEqual(await controller.set('Guitar', true), {
    source: 'Guitar',
    track: 'Guitar',
    sourceBankId: 'source-audio-1',
    requested: true,
    inputEnabled: true,
    inputRouting: 'Ext. In',
    monitoringState: 'in',
    muted: false,
  });
  assert.equal((await direct.inspectTrack('Guitar')).inputSubRouting, '1');
  assert.equal((await controller.set('Guitar', false)).inputRouting, 'No Input');
  assert.equal((await direct.inspectTrack('Guitar')).monitoringState, 'in');

  const thruOnly = new FakeLive({ directMonitoring: false });
  await thruOnly.createAudioTrack('Vocal');
  thruOnly.setInputGate = undefined;
  assert.deepEqual(
    await new MonitorController({ adapter: thruOnly, activeSources: ['Vocal'] }).set('Vocal', true),
    {
      source: 'Vocal',
      track: 'Vocal',
      sourceBankId: 'Vocal',
      requested: true,
      inputEnabled: true,
      thru: true,
      muted: false,
    },
  );
  assert.equal((await thruOnly.findTracks())[0].monitoringState, 'off');
});

test('capture overlay opens the gate over planned-off state and restores on drop', async () => {
  const fake = new FakeLive();
  await fake.createAudioTrack('Guitar');
  const controller = new MonitorController({
    adapter: fake,
    sourceInputs: {
      Guitar: {
        track: 'Guitar',
        sourceBankId: 'source-audio-1',
        captureInputRouting: 'Ext. In',
        captureInputSubRouting: '1',
        idleInputRouting: 'No Input',
      },
    },
    initialStates: { Guitar: false },
  });

  const opened = await controller.openCapture('Guitar');
  assert.equal(opened.inputEnabled, true);
  assert.equal(opened.inputRouting, 'Ext. In');
  assert.equal(controller.desired.get('Guitar'), false);
  assert.equal(controller.captureOpen.has('Guitar'), true);

  const closed = await controller.closeCapture('Guitar');
  assert.equal(closed.inputEnabled, false);
  assert.equal(closed.inputRouting, 'No Input');
  assert.equal(controller.captureOpen.size, 0);
});

test('capture overlay diagnostics time the setter read-back with a monotonic clock', async () => {
  const fake = new FakeLive();
  await fake.createAudioTrack('Guitar');
  const samples = [20, 32, 50, 57];
  const controller = new MonitorController({
    adapter: fake,
    sourceInputs: {
      Guitar: {
        track: 'Guitar',
        sourceBankId: 'source-audio-1',
        captureInputRouting: 'Ext. In',
        idleInputRouting: 'No Input',
      },
    },
    activeSources: ['Guitar'],
    now: () => samples.shift(),
  });

  assert.deepEqual(await controller.openCapture('Guitar'), {
    source: 'Guitar', track: 'Guitar', sourceBankId: 'source-audio-1',
    requested: true, inputEnabled: true, inputRouting: 'Ext. In', monitoringState: 'in',
    requestedAtMs: 20, completedAtMs: 32, durationMs: 12, muted: false,
  });
  assert.deepEqual(await controller.closeCapture('Guitar'), {
    source: 'Guitar', track: 'Guitar', sourceBankId: 'source-audio-1',
    requested: false, inputEnabled: false, inputRouting: 'No Input', monitoringState: 'in',
    requestedAtMs: 50, completedAtMs: 57, durationMs: 7, muted: false,
  });
});

test('planned monitor changes mutate desired only while a capture overlay holds the gate', async () => {
  const fake = new FakeLive();
  await fake.createAudioTrack('Guitar');
  const controller = new MonitorController({
    adapter: fake,
    sourceInputs: {
      Guitar: {
        track: 'Guitar',
        sourceBankId: 'source-audio-1',
        captureInputRouting: 'Ext. In',
        idleInputRouting: 'No Input',
      },
    },
  });

  assert.equal((await controller.set('Guitar', true)).inputEnabled, true);
  await controller.openCapture('Guitar');
  const plannedOff = await controller.set('Guitar', false);
  assert.equal(plannedOff.inputEnabled, true);
  assert.equal(controller.desired.get('Guitar'), false);
  assert.equal((await controller.closeCapture('Guitar')).inputEnabled, false);

  await controller.set('Guitar', true);
  await controller.openCapture('Guitar');
  const restored = await controller.closeCapture('Guitar');
  assert.equal(restored.inputEnabled, true);
  assert.equal(restored.inputRouting, 'Ext. In');
});

test('capture overlays share the physical Source Bank gate with planned states', async () => {
  const fake = new FakeLive();
  await fake.createAudioTrack('ARR-Shared-Source');
  const shared = {
    track: 'ARR-Shared-Source',
    sourceBankId: 'source-audio-1',
    captureInputRouting: 'Ext. In',
    idleInputRouting: 'No Input',
  };
  const controller = new MonitorController({
    adapter: fake,
    sourceInputs: { 'Guitar 1': shared, 'Guitar 2': shared },
    initialStates: { 'Guitar 1': false, 'Guitar 2': false },
  });

  assert.equal((await controller.openCapture('Guitar 1')).inputEnabled, true);
  assert.equal((await controller.set('Guitar 2', true)).inputEnabled, true);
  const stillHeld = await controller.closeCapture('Guitar 1');
  assert.equal(stillHeld.inputEnabled, true);
  assert.equal((await controller.set('Guitar 2', false)).inputEnabled, false);
});

test('redundant applies skip the adapter when the effective gate is unchanged', async () => {
  const fake = new FakeLive();
  await fake.createAudioTrack('Guitar');
  const controller = new MonitorController({
    adapter: fake,
    sourceInputs: {
      Guitar: {
        track: 'Guitar',
        sourceBankId: 'source-audio-1',
        captureInputRouting: 'Ext. In',
        idleInputRouting: 'No Input',
      },
    },
  });

  assert.equal((await controller.set('Guitar', true)).inputEnabled, true);
  const writes = fake.timeline.length;
  const overlay = await controller.openCapture('Guitar');
  assert.equal(overlay.inputEnabled, true);
  assert.equal(overlay.inputRouting, 'Ext. In');
  assert.equal(overlay.monitoringState, 'in');
  assert.equal((await controller.set('Guitar', true)).inputEnabled, true);
  assert.equal(fake.timeline.length, writes);
  const closed = await controller.closeCapture('Guitar');
  assert.equal(closed.inputEnabled, true);
  assert.equal(fake.timeline.length, writes);
  assert.equal((await controller.set('Guitar', false)).inputEnabled, false);
  assert.equal((await fake.inspectTrack('Guitar')).inputRouting, 'No Input');
});

test('clearing capture overlays drops state without touching the adapter', async () => {
  const fake = new FakeLive();
  await fake.createAudioTrack('Guitar');
  const controller = new MonitorController({
    adapter: fake,
    sourceInputs: {
      Guitar: {
        track: 'Guitar',
        sourceBankId: 'source-audio-1',
        captureInputRouting: 'Ext. In',
        idleInputRouting: 'No Input',
      },
    },
  });

  await controller.openCapture('Guitar');
  const timelineLength = fake.timeline.length;
  controller.clearCaptureOverlays();
  assert.equal(controller.captureOpen.size, 0);
  assert.equal(fake.timeline.length, timelineLength);
  assert.equal((await fake.inspectTrack('Guitar')).inputRouting, 'Ext. In');
});

test('monitor actions resolve logical Sources to provisioned Live tracks', async () => {
  const fake = new FakeLive({ directMonitoring: false });
  await fake.createAudioTrack('ARR-Tone');
  const monitor = new MonitorController({
    adapter: fake,
    sourceTracks: { Tone: 'ARR-Tone' },
    activeSources: ['Tone'],
  });

  assert.deepEqual(await monitor.set('Tone', true), {
    source: 'Tone',
    track: 'ARR-Tone',
    sourceBankId: 'ARR-Tone',
    requested: true,
    inputEnabled: true,
    thru: true,
    muted: false,
  });
  assert.equal((await fake.findTracks())[0].thru, true);
});

test('shared logical Sources aggregate one physical Source Bank input gate', async () => {
  const fake = new FakeLive();
  await fake.createAudioTrack('ARR-Shared-Source');
  const shared = {
    track: 'ARR-Shared-Source',
    sourceBankId: 'source-audio-1',
    captureInputRouting: 'Ext. In',
    captureInputSubRouting: '1',
    idleInputRouting: 'No Input',
  };
  const monitor = new MonitorController({
    adapter: fake,
    sourceInputs: { 'Guitar 1': shared, 'Guitar 2': shared },
    initialStates: { 'Guitar 1': false, 'Guitar 2': true },
  });

  assert.equal((await monitor.set('Guitar 1', true)).inputEnabled, true);
  assert.equal((await monitor.set('Guitar 2', false)).inputEnabled, true);
  const final = await monitor.set('Guitar 1', false);
  assert.equal(final.inputEnabled, false);
  assert.equal(final.inputRouting, 'No Input');
  assert.equal((await fake.inspectTrack('ARR-Shared-Source')).monitoringState, 'in');
});

test('a failed gate write is not recorded as applied, so the retry really writes', async () => {
  const fake = new FakeLive();
  await fake.createAudioTrack('Guitar');
  const realSetInputGate = fake.setInputGate.bind(fake);
  let calls = 0;
  let failNext = true;
  fake.setInputGate = async (track, options) => {
    calls += 1;
    if (failNext) {
      failNext = false;
      throw new Error('bridge hiccup');
    }
    return realSetInputGate(track, options);
  };
  const controller = new MonitorController({
    adapter: fake,
    sourceInputs: {
      Guitar: {
        track: 'Guitar',
        sourceBankId: 'source-audio-1',
        captureInputRouting: 'Ext. In',
        idleInputRouting: 'No Input',
      },
    },
  });
  await assert.rejects(() => controller.set('Guitar', true), /bridge hiccup/);
  const retry = await controller.set('Guitar', true);
  assert.equal(calls, 2, 'retry must reach the adapter, not be skipped as unchanged');
  assert.equal(retry.inputRouting, 'Ext. In');
  assert.equal((await fake.inspectTrack('Guitar')).inputRouting, 'Ext. In');
});

test('a failed openCapture rolls the overlay back so the next tick can retry', async () => {
  const fake = new FakeLive();
  await fake.createAudioTrack('Guitar');
  const realSetInputGate = fake.setInputGate.bind(fake);
  let failNext = true;
  fake.setInputGate = async (track, options) => {
    if (failNext) { failNext = false; throw new Error('bridge hiccup'); }
    return realSetInputGate(track, options);
  };
  const controller = new MonitorController({
    adapter: fake,
    sourceInputs: {
      Guitar: {
        track: 'Guitar', sourceBankId: 'source-audio-1',
        captureInputRouting: 'Ext. In', idleInputRouting: 'No Input',
      },
    },
  });
  await assert.rejects(() => controller.openCapture('Guitar'), /bridge hiccup/);
  assert.equal(controller.captureOpen.has('Guitar'), false, 'overlay must roll back');
  assert.equal(controller.bankEnabled('source-audio-1'), false, 'bank must not report open');
  const retry = await controller.openCapture('Guitar');
  assert.equal(retry.inputRouting, 'Ext. In');
  assert.equal(controller.captureOpen.has('Guitar'), true);
});

test('a failed closeCapture keeps the overlay so the close retries', async () => {
  const fake = new FakeLive();
  await fake.createAudioTrack('Guitar');
  const controller = new MonitorController({
    adapter: fake,
    sourceInputs: {
      Guitar: {
        track: 'Guitar', sourceBankId: 'source-audio-1',
        captureInputRouting: 'Ext. In', idleInputRouting: 'No Input',
      },
    },
  });
  await controller.openCapture('Guitar');
  const realSetInputGate = fake.setInputGate.bind(fake);
  let failNext = true;
  fake.setInputGate = async (track, options) => {
    if (failNext) { failNext = false; throw new Error('bridge hiccup'); }
    return realSetInputGate(track, options);
  };
  await assert.rejects(() => controller.closeCapture('Guitar'), /bridge hiccup/);
  assert.equal(controller.captureOpen.has('Guitar'), true, 'overlay must survive a failed close');
  const retry = await controller.closeCapture('Guitar');
  assert.equal(retry.inputRouting, 'No Input');
  assert.equal(controller.captureOpen.has('Guitar'), false);
});

test('concurrent applies on one bank serialize: no phantom success off a failed write', async () => {
  const fake = new FakeLive();
  await fake.createAudioTrack('Guitar');
  const realSetInputGate = fake.setInputGate.bind(fake);
  let calls = 0;
  let failFirst = true;
  let releaseFirst;
  const firstStarted = new Promise((resolve) => { releaseFirst = resolve; });
  fake.setInputGate = async (track, options) => {
    calls += 1;
    if (failFirst) {
      failFirst = false;
      releaseFirst();
      await new Promise((resolve) => setTimeout(resolve, 10));
      throw new Error('bridge hiccup');
    }
    return realSetInputGate(track, options);
  };
  const controller = new MonitorController({
    adapter: fake,
    sourceInputs: {
      Guitar: {
        track: 'Guitar', sourceBankId: 'source-audio-1',
        captureInputRouting: 'Ext. In', idleInputRouting: 'No Input',
      },
    },
  });
  const first = controller.set('Guitar', true);
  await firstStarted;
  const second = controller.openCapture('Guitar');
  await assert.rejects(() => first, /bridge hiccup/);
  const result = await second;
  assert.equal(calls, 2, 'second caller must reach the adapter after the first write failed');
  assert.equal(result.inputRouting, 'Ext. In');
  assert.equal((await fake.inspectTrack('Guitar')).inputRouting, 'Ext. In');
});

// S2e: the performer overlay sits beside the capture overlay. Effective =
// planned OR capture OR performer; within the overlay one MIDI Source at
// most (radio) and any audio Sources (toggles); a selection replaces the
// previous one atomically and writes only the banks whose effective state
// changed; it never closes a gate the plan opened.
function performerRig() {
  const fake = new FakeLive();
  const inputs = {};
  const build = async (source, track, type) => {
    if (type === 'midi') await fake.createMidiTrack(track);
    else await fake.createAudioTrack(track);
    inputs[source] = {
      track,
      sourceBankId: source,
      captureInputRouting: type === 'midi' ? 'All Ins' : 'Ext. In',
      idleInputRouting: 'No Input',
    };
  };
  return {
    fake,
    inputs,
    async ready() {
      await build('source-audio-1', 'ARR-S1-Audio', 'audio');
      await build('source-audio-2', 'ARR-S2-Audio', 'audio');
      await build('source-midi-1', 'ARR-S1-MIDI', 'midi');
      await build('source-midi-2', 'ARR-S2-MIDI', 'midi');
      // The S2e gate proofs treat every Source as the Song's own (bound, so
      // unmuted by the transition): the overlay's mute is proved separately.
      return new MonitorController({ adapter: fake, sourceInputs: inputs, activeSources: Object.keys(inputs) });
    },
    async routing(track) {
      return (await fake.inspectTrack(track)).inputRouting;
    },
    gateWrites() {
      return fake.timeline.filter(({ kind }) => kind === 'inputGate').length;
    },
  };
}

test('S2e: the performer overlay opens a Source the plan left closed and is ORed with the plan', async () => {
  const rig = performerRig();
  const controller = await rig.ready();
  await controller.setAll({ 'source-audio-1': false, 'source-midi-1': false });

  const selected = await controller.selectPerformer({ midi: 'source-midi-1', audio: ['source-audio-1'] });
  assert.deepEqual(selected.midi, 'source-midi-1');
  assert.deepEqual(selected.audio, ['source-audio-1']);
  assert.equal(await rig.routing('ARR-S1-MIDI'), 'All Ins');
  assert.equal(await rig.routing('ARR-S1-Audio'), 'Ext. In');
  assert.equal(controller.desired.get('source-midi-1'), false, 'the plan is untouched');
  assert.equal(controller.bankEnabled('source-midi-1'), true);
  assert.equal(controller.performerOpen.has('source-midi-1'), true);
  assert.equal(controller.performerOpen.has('source-audio-1'), true);
});

test('S2e: one MIDI Source at a time — a new MIDI selection closes the previous one and writes only what changed', async () => {
  const rig = performerRig();
  const controller = await rig.ready();
  await controller.selectPerformer({ midi: 'source-midi-1', audio: ['source-audio-1'] });
  const writes = rig.gateWrites();

  const result = await controller.selectPerformer({ midi: 'source-midi-2', audio: ['source-audio-1'] });
  assert.equal(await rig.routing('ARR-S1-MIDI'), 'No Input');
  assert.equal(await rig.routing('ARR-S2-MIDI'), 'All Ins');
  assert.equal(await rig.routing('ARR-S1-Audio'), 'Ext. In');
  assert.deepEqual(
    result.applied.map(({ sourceBankId, inputEnabled }) => [sourceBankId, inputEnabled]),
    [['source-midi-1', false], ['source-midi-2', true]],
    'the unchanged audio bank is not rewritten',
  );
  assert.equal(rig.gateWrites(), writes + 2);
  assert.deepEqual([...controller.performerOpen].sort(), ['source-audio-1', 'source-midi-2']);

  const again = await controller.selectPerformer({ midi: 'source-midi-2', audio: ['source-audio-1'] });
  assert.deepEqual(again.applied, [], 'the same selection writes nothing');
});

test('S2e: the overlay never closes a gate the plan opened', async () => {
  const rig = performerRig();
  const controller = await rig.ready();
  await controller.set('source-midi-1', true);
  const writes = rig.gateWrites();

  await controller.selectPerformer({ midi: 'source-midi-1', audio: [] });
  assert.equal(rig.gateWrites(), writes, 'already open: nothing to write');
  const cleared = await controller.selectPerformer({ midi: null, audio: [] });
  assert.deepEqual(cleared.applied, []);
  assert.equal(await rig.routing('ARR-S1-MIDI'), 'All Ins', 'the planned gate stays open');
  assert.equal(controller.performerOpen.size, 0);

  // Switching the radio to another Source likewise leaves the planned one alone.
  await controller.selectPerformer({ midi: 'source-midi-2', audio: [] });
  assert.equal(await rig.routing('ARR-S1-MIDI'), 'All Ins');
  assert.equal(await rig.routing('ARR-S2-MIDI'), 'All Ins');
});

test('S2e: clearing the performer overlay re-applies the planned state', async () => {
  const rig = performerRig();
  const controller = await rig.ready();
  await controller.setAll({ 'source-audio-1': true, 'source-audio-2': false, 'source-midi-1': false });
  await controller.selectPerformer({ midi: 'source-midi-1', audio: ['source-audio-1', 'source-audio-2'] });
  assert.equal(await rig.routing('ARR-S2-Audio'), 'Ext. In');

  const cleared = await controller.clearPerformer();
  assert.deepEqual(
    cleared.applied.map(({ sourceBankId, inputEnabled }) => [sourceBankId, inputEnabled]).sort(),
    [['source-audio-2', false], ['source-midi-1', false]],
  );
  assert.equal(await rig.routing('ARR-S1-Audio'), 'Ext. In', 'planned on stays on');
  assert.equal(await rig.routing('ARR-S2-Audio'), 'No Input');
  assert.equal(await rig.routing('ARR-S1-MIDI'), 'No Input');
  assert.equal(controller.performerOpen.size, 0);
  assert.deepEqual(cleared.midi, null);
  assert.deepEqual(cleared.audio, []);
});

test('S2e: a planned change under a performer-held gate mutates desired only, and the plan wins when the overlay drops', async () => {
  const rig = performerRig();
  const controller = await rig.ready();
  await controller.selectPerformer({ midi: 'source-midi-1', audio: [] });
  const plannedOff = await controller.set('source-midi-1', false);
  assert.equal(plannedOff.inputEnabled, true, 'held open by the performer');
  const plannedOn = await controller.set('source-midi-1', true);
  assert.equal(plannedOn.inputEnabled, true);
  await controller.selectPerformer({ midi: null, audio: [] });
  assert.equal(await rig.routing('ARR-S1-MIDI'), 'All Ins', 'planned on survives the overlay drop');
});

test('S2e: a malformed performer selection is refused before any write', async () => {
  const rig = performerRig();
  const controller = await rig.ready();
  const writes = rig.gateWrites();
  const refused = { code: 'monitor.performer_selection' };
  await assert.rejects(() => controller.selectPerformer({ midi: 3, audio: [] }), refused);
  await assert.rejects(() => controller.selectPerformer({ midi: null, audio: 'source-audio-1' }), refused);
  await assert.rejects(() => controller.selectPerformer({ midi: null, audio: [null] }), refused);
  assert.equal(rig.gateWrites(), writes);
  assert.equal(controller.performerOpen.size, 0);
});

// S2f: the HUD needs to know which banks the show itself holds open (planned
// or capture) so those cells render lit-but-locked beside the performer's own.
test('S2f: plannedOpenBanks names the banks the show holds open, never the performer\'s own', async () => {
  const rig = performerRig();
  const controller = await rig.ready();
  await controller.setAll({ 'source-audio-1': true, 'source-midi-1': false, 'source-midi-2': false });
  await controller.selectPerformer({ midi: 'source-midi-2', audio: ['source-audio-2'] });
  assert.deepEqual([...controller.plannedOpenBanks()].sort(), ['source-audio-1']);

  await controller.openCapture('source-midi-1');
  assert.deepEqual([...controller.plannedOpenBanks()].sort(), ['source-audio-1', 'source-midi-1']);

  // A planned On under the performer's own Source makes it the show's too.
  await controller.set('source-midi-2', true);
  assert.deepEqual(
    [...controller.plannedOpenBanks()].sort(),
    ['source-audio-1', 'source-midi-1', 'source-midi-2'],
  );
  await controller.closeCapture('source-midi-1');
  await controller.set('source-audio-1', false);
  assert.deepEqual([...controller.plannedOpenBanks()].sort(), ['source-midi-2']);
});

// The maintainer at the rig (2026-09-09): the transition mutes every Source the Song
// does not use, so an overlay gate opened on an unused MIDI Source read back
// fine and sounded nothing. Effective mute = NOT (planned active OR performer
// open): a Source enters the overlay unmuted and leaves it at the plan's mute.
function mutedRig() {
  const rig = performerRig();
  const muteWrites = [];
  return {
    ...rig,
    muteWrites,
    async ready({ activeSources = [] } = {}) {
      const controller = await rig.ready();
      // The transition's routing pass left the Song's own Sources unmuted.
      for (const source of activeSources) {
        await rig.fake.configureTrack(rig.inputs[source].track, { muted: false });
      }
      const original = rig.fake.configureTrack.bind(rig.fake);
      rig.fake.configureTrack = async (track, options) => {
        if (options?.muted !== undefined) muteWrites.push([track, options.muted]);
        return original(track, options);
      };
      return new MonitorController({ adapter: rig.fake, sourceInputs: rig.inputs, activeSources });
    },
    async muted(track) {
      return (await rig.fake.inspectTrack(track)).muted;
    },
  };
}

test('S2f mute: the overlay unmutes a Source the plan does not use and OFF re-mutes it', async () => {
  const rig = mutedRig();
  const controller = await rig.ready({ activeSources: ['source-midi-1'] });
  assert.equal(await rig.muted('ARR-S2-MIDI'), true, 'provisioned muted');

  const picked = await controller.selectPerformer({ midi: 'source-midi-2', audio: [] });
  assert.equal(await rig.muted('ARR-S2-MIDI'), false);
  assert.equal(await rig.routing('ARR-S2-MIDI'), 'All Ins');
  assert.deepEqual(picked.applied.map(({ sourceBankId, inputEnabled, muted }) => [sourceBankId, inputEnabled, muted]), [['source-midi-2', true, false]]);
  assert.deepEqual(rig.muteWrites, [['ARR-S2-MIDI', false]]);

  const off = await controller.selectPerformer({ midi: null, audio: [] });
  assert.equal(await rig.muted('ARR-S2-MIDI'), true, 'back to the plan: muted, unused');
  assert.equal(await rig.routing('ARR-S2-MIDI'), 'No Input');
  assert.deepEqual(off.applied.map(({ sourceBankId, muted }) => [sourceBankId, muted]), [['source-midi-2', true]]);
  assert.deepEqual(rig.muteWrites, [['ARR-S2-MIDI', false], ['ARR-S2-MIDI', true]]);
});

test('S2f mute: a Source the plan uses stays unmuted through the overlay and after OFF, with no mute write', async () => {
  const rig = mutedRig();
  const controller = await rig.ready({ activeSources: ['source-midi-1'] });
  await controller.set('source-midi-1', false);
  assert.equal(await rig.muted('ARR-S1-MIDI'), false);

  await controller.selectPerformer({ midi: 'source-midi-1', audio: [] });
  assert.equal(await rig.muted('ARR-S1-MIDI'), false);
  assert.equal(await rig.routing('ARR-S1-MIDI'), 'All Ins');
  await controller.selectPerformer({ midi: null, audio: [] });
  assert.equal(await rig.muted('ARR-S1-MIDI'), false, 'the plan keeps its Source unmuted');
  assert.equal(await rig.routing('ARR-S1-MIDI'), 'No Input');
  assert.deepEqual(rig.muteWrites, [], 'nothing to write: the mute never changed');
});

test('S2f mute: the radio moving re-mutes the Source it leaves and unmutes the one it enters', async () => {
  const rig = mutedRig();
  const controller = await rig.ready({ activeSources: ['source-audio-1'] });
  await controller.selectPerformer({ midi: 'source-midi-1', audio: ['source-audio-1'] });
  assert.equal(await rig.muted('ARR-S1-MIDI'), false);
  assert.equal(await rig.muted('ARR-S1-Audio'), false);

  await controller.selectPerformer({ midi: 'source-midi-2', audio: ['source-audio-1'] });
  assert.equal(await rig.muted('ARR-S1-MIDI'), true);
  assert.equal(await rig.muted('ARR-S2-MIDI'), false);
  assert.equal(await rig.muted('ARR-S1-Audio'), false, 'the unchanged audio bank is untouched');
  assert.deepEqual(rig.muteWrites, [['ARR-S1-MIDI', false], ['ARR-S1-MIDI', true], ['ARR-S2-MIDI', false]]);
});

test('S2f mute: a failed mute write rejects, leaves the selection standing, and the next selection retries it', async () => {
  const rig = mutedRig();
  const controller = await rig.ready({ activeSources: [] });
  const original = rig.fake.configureTrack;
  let failures = 1;
  rig.fake.configureTrack = async (track, options) => {
    if (options?.muted !== undefined && failures > 0) {
      failures -= 1;
      throw new AdapterError('bridge.failed', 'mute write failed');
    }
    return original(track, options);
  };
  await assert.rejects(() => controller.selectPerformer({ midi: 'source-midi-1', audio: [] }), { code: 'bridge.failed' });
  assert.equal(controller.performerOpen.has('source-midi-1'), true, 'the selection stands');
  assert.equal(await rig.muted('ARR-S1-MIDI'), true);

  const retried = await controller.selectPerformer({ midi: 'source-midi-1', audio: [] });
  assert.equal(await rig.muted('ARR-S1-MIDI'), false, 'the same selection retries the mute');
  assert.deepEqual(retried.applied.map(({ sourceBankId, muted }) => [sourceBankId, muted]), [['source-midi-1', false]]);
});

test('S2f mute: a mute read-back on the wrong value is an adapter error', async () => {
  const rig = mutedRig();
  const controller = await rig.ready({ activeSources: [] });
  const original = rig.fake.configureTrack;
  rig.fake.configureTrack = async (track, options) => {
    const readback = await original(track, options);
    return options?.muted === undefined ? readback : { ...readback, muted: true };
  };
  await assert.rejects(
    () => controller.selectPerformer({ midi: 'source-midi-1', audio: [] }),
    { code: 'monitor.mute_readback' },
  );
});
