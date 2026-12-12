import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, readdir, stat } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { WebSocket } from 'ws';
import { AdapterError } from '../core/adapter/adapter.js';
import { compileSong } from '../core/compile/compile.js';
import { representativeFixedPoolShow } from '../core/fixtures/representative-12-bars.js';
import { migratePlanV1 } from '../core/model/migrate.js';
import { serializePlan } from '../core/model/normalize.js';
import { validatePlan } from '../core/model/schema.js';
import { migratePlan, resolveActiveSet } from '../core/model/sets.js';
import { createStarterShow } from '../core/model/starter.js';
import { createBinding, createBindingTable } from '../core/setup/binding.js';
import { buildRigProvisioningPlan } from '../core/setup/provision.js';
import { BRIDGE_BUILD } from '../device/src/builds.js';
import { decodePlanBlob } from '../device/src/plan-blob.mjs';
import { runRuntime } from '../device/src/runtime-main.mjs';
import { createSessionToken, writeSessionHandoff } from '../device/src/server.mjs';
import { readValidatedHandoff, requestRuntime } from '../harness/live/shell-runtime.mjs';

const EDITOR_PLAN = {
  schemaVersion: 1,
  name: 'Runtime editor test',
  warningBars: 2,
  songs: [{
    id: 'song',
    name: 'Song',
    bpm: 120,
    timeSig: { num: 4, den: 4 },
    sources: [],
    assets: [{ alias: 'Hit', kind: 'oneShot', quantization: 'beat' }],
    parts: [{
      id: 'part',
      name: 'Part',
      bars: 4,
      actions: [{ id: 'filter', type: 'setParam', bar: 1, target: 'Filter', value: 0.5, row: 0 }],
    }],
    arrangement: [{ partId: 'part', repeats: 1 }],
    transition: { mode: 'wait' },
  }],
};

function createMaxDouble({
  assetClips,
  rigPrepared = true,
  sourceTracks = [],
  // F12a: recorded takes sitting in Loop-lane / Print slots, read by the
  // per-slot `getSlot` and removed by `deleteClip` (the clearRig path).
  rigClips = [],
  findTracksDelayMs = 0,
  findTracksFailure = null,
  getSlotsDelayMs = 0,
  planBlobEchoDelayMs = 0,
  // T1: Live's transport as the bridge reads it. Playing by default, so a
  // test that does not ask for prepare-on-open never gets one.
  transportPlaying = true,
  // S3e: the Set's returns, as `automationTargets` names them per track.
  returnNames = [],
  // 2026-09-20: the Session's height, as Live enforces it. `null` is the old
  // double — every row exists. A number models a real Set: a read of a row at
  // or past it rejects the WHOLE batch with `slot.missing`, the way the
  // bridge does (device/src/lom-bridge/spike-v8.js), and `ensureSceneCount`
  // grows it.
  sceneCount = null,
} = {}) {
  const handlers = new Map();
  const messages = [];
  const session = { scenes: sceneCount };
  const rigClip = (track, slot) => rigClips.find((clip) => clip.track === track && clip.slot === slot);
  const assetState = {
    rigPrepared,
    slotReadPreparedStates: [],
    present: true,
    track: 'ARR-A1',
    slot: 0,
    name: 'Hit',
    filePath: '/fixtures/hit.wav',
  };
  const Max = {
    addHandler(name, handler) {
      handlers.set(name, handler);
    },
    post() {},
    async outlet(selector, ...values) {
      messages.push([selector, ...values]);
      if (selector === 'set_plan_blob') {
        const echo = () => handlers.get('plan_blob')(...values);
        if (planBlobEchoDelayMs > 0) setTimeout(echo, planBlobEchoDelayMs);
        else queueMicrotask(echo);
        return;
      }
      if (selector !== 'adapter_command') return;
      const [forwardedSelector, requestId, encoded] = values;
      assert.equal(forwardedSelector, 'adapter_command');
      const command = JSON.parse(decodeURIComponent(encoded));
      if (command.method === 'timeout') return;
      if (command.method === 'malformed') {
        queueMicrotask(() => handlers.get('adapter_result')(requestId, '%E0%A4%A'));
        return;
      }
      if (command.method === 'getSlots') {
        assetState.slotReadPreparedStates.push(assetState.rigPrepared);
      }
      const missingSlot = session.scenes === null ? null
        : (command.method === 'getSlots' ? command.args[0] : [])
          .find(({ slot }) => slot >= session.scenes)
        ?? (command.method === 'getSlot' && command.args[1] >= session.scenes
          ? { track: command.args[0], slot: command.args[1] }
          : null);
      const simulatedError = command.method === 'fail'
        ? { code: 'probe.failed', message: 'expected failure', details: { safe: true } }
        : command.method === 'findTracks' && findTracksFailure
          ? findTracksFailure
        : missingSlot
          ? {
              code: 'slot.missing',
              message: `clip slot does not exist: ${missingSlot.track}/${missingSlot.slot}`,
              details: { track: missingSlot.track, slot: missingSlot.slot },
            }
        : command.method === 'getSlots' && !assetState.rigPrepared
          ? {
              code: 'track.missing',
              message: 'track does not exist: ARR-A1',
              details: { track: 'ARR-A1' },
            }
          : null;
      const slotClips = [...(assetClips ?? [assetState]), ...rigClips];
      const envelope = simulatedError
        ? {
            ok: false,
            error: simulatedError,
          }
        : {
            ok: true,
            result: command.method === 'getTransport'
              ? { isPlaying: transportPlaying, tempo: 118, sigNum: 4, sigDen: 4 }
              : command.method === 'stop'
                ? false
                : command.method === 'play'
                  ? true
                  : command.method === 'setSongTime'
                    ? command.args[0]
                    : command.method === 'setMetronome'
                      ? command.args[0]
              : command.method === 'ensureSceneCount'
                ? (() => {
                    const [count] = command.args;
                    if (session.scenes !== null) {
                      session.scenes = Math.max(session.scenes, count);
                      return session.scenes;
                    }
                    return count;
                  })()
              : command.method === 'startAssetInventoryObservation'
                ? { active: true, observedSlots: command.args[0].length }
                : command.method === 'stopAssetInventoryObservation'
                  ? { active: false, stopped: 64 }
              : command.method === 'getSlots'
                ? command.args[0].map(({ track, slot }) => ({
                    name: slotClips.find((clip) => (
                      clip.present !== false && track === clip.track && slot === clip.slot
                    ))?.name ?? '',
                    hasClip: slotClips.some((clip) => (
                      clip.present !== false && track === clip.track && slot === clip.slot
                    )),
                    hasStopButton: true,
                    filePath: slotClips.find((clip) => (
                      clip.present !== false && track === clip.track && slot === clip.slot
                    ))?.filePath ?? '',
                  }))
              : command.method === 'getSlot'
                ? {
                    name: rigClip(...command.args)?.name ?? '',
                    hasClip: Boolean(rigClip(...command.args)),
                    hasStopButton: true,
                    filePath: '',
                  }
              : command.method === 'deleteClip'
                ? (() => {
                    const index = rigClips.indexOf(rigClip(...command.args));
                    if (index >= 0) rigClips.splice(index, 1);
                    return { name: '', hasClip: false, hasStopButton: true, filePath: '' };
                  })()
              : command.method === 'findTracks'
                ? sourceTracks.map(({ name, type, index }, fallbackIndex) => ({
                    name, type, index: index ?? fallbackIndex,
                  }))
              : command.method === 'inspectTracks'
                ? command.args[0].map((name) => sourceTracks.find((track) => track.name === name))
              : command.method === 'automationTargets'
                ? (() => {
                    const [track] = command.args;
                    if (track === 'Main') {
                      return { track, volume: { target: 'Main/volume', value: 0.85 } };
                    }
                    return {
                      track,
                      volume: { target: `${track}/volume`, value: 0.85 },
                      pan: { target: `${track}/pan`, value: 0 },
                      sends: returnNames.map((name) => ({ name, target: `${track}/send/${name}`, value: 0 })),
                      macros: [],
                    };
                  })()
              : command.method === 'setParam'
                ? command.args[1]
              : command.method === 'configureTrack'
                // The overlay's mute write: the track descriptor read back,
                // carrying the mute just written.
                ? {
                    name: command.args[0],
                    ...(sourceTracks.find((track) => track.name === command.args[0]) ?? {}),
                    ...(command.args[1]?.muted === undefined ? {} : { muted: command.args[1].muted }),
                  }
              : command.method === 'setInputGate'
                // PF4: the gate's read-back, shaped as the bridge shapes it.
                ? {
                    enabled: command.args[1].enabled,
                    inputRouting: command.args[1].enabled
                      ? command.args[1].captureInputRouting
                      : command.args[1].idleInputRouting ?? 'No Input',
                    monitoringState: 'in',
                  }
              : command.method === 'getDiagnostics'
                // PF1: what the bridge reports about itself. `calls` is what
                // this double has actually been asked so far.
                ? {
                    liveObjectsHeld: 1,
                    liveObjectsCreated: 1,
                    calls: messages.filter(([selector]) => selector === 'adapter_command').length,
                    tempoReadMs: 0.2,
                    tempoReadSamples: 25,
                  }
                : { echoed: command },
          };
      const reply = () => handlers.get('adapter_result')(
        requestId,
        encodeURIComponent(JSON.stringify(envelope)),
      );
      const replyDelayMs = command.method === 'findTracks'
        ? findTracksDelayMs
        : command.method === 'getSlots' ? getSlotsDelayMs : 0;
      if (replyDelayMs > 0) {
        setTimeout(reply, replyDelayMs);
      } else {
        queueMicrotask(reply);
      }
    },
  };
  return { assetState, handlers, Max, messages, session };
}

function planBlobMessages(messages) {
  return messages.filter(([selector]) => selector === 'set_plan_blob');
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, reject, resolve };
}

function failedInitialTransition() {
  const error = new AdapterError('transition.failed', 'Initial song transition failed', {
    cause: new AdapterError('transition.readback', 'Bus mute read-back failed', {
      track: 'ARR-Bus', expected: true, actual: false,
    }),
    rollbackErrors: [new AdapterError('monitor.readback', 'Monitor rollback failed', {
      track: 'ARR-S1-Audio',
    })],
  });
  error.details.circular = error.details;
  return error;
}

async function waitFor(predicate, timeoutMs = 1_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.ok(predicate(), 'condition did not settle before timeout');
}

function adapterCommandCount(messages, method) {
  return messages
    .filter(([selector]) => selector === 'adapter_command')
    .map((message) => JSON.parse(decodeURIComponent(message[3])))
    .filter((command) => command.method === method).length;
}

async function createPlanLoadRuntime(context, label, starterFallbackMs = 20) {
  const directory = await mkdtemp(path.join(tmpdir(), `arranger-plan-load-${label}-`));
  const handoffFile = path.join(directory, 'server.json');
  const double = createMaxDouble();
  const runtime = await runRuntime({
    Max: double.Max,
    handoffFile,
    serverPort: 0,
    starterFallbackMs,
    installSignalHandlers: false,
  });
  context.after(() => runtime.stop());
  return {
    ...double,
    runtime,
    record: await readValidatedHandoff(handoffFile),
  };
}

// The stand-in performance. Its provisioning output is built from the plan
// the runtime hands over, the way provisionRig builds the real one (PF3:
// Reset and Restart Song clear takes BY that output's slot banks, so empty
// banks would make them look like no-ops).
function fixedSetupDouble(show, provisioningPlan) {
  if (!provisioningPlan) {
    return {
      plan: { kind: 'fixed-rig', tracks: [] },
      tracks: [],
      bindings: [],
      bindingTable: {},
      slotBanks: {
        songOrder: show.songs.map(({ id }) => id),
        bySong: Object.fromEntries(show.songs.map(({ id }) => [
          id,
          { songId: id, captureSlots: [], rerecordSlots: [], stopSlots: {} },
        ])),
      },
    };
  }
  const bindings = provisioningPlan.tracks.map((spec, index) => createBinding({
    alias: spec.alias,
    expectedName: spec.expectedName,
    lastIndex: index,
    type: spec.type,
    ...(spec.optionalGroup ? { optionalGroup: spec.optionalGroup } : {}),
  }));
  return {
    plan: provisioningPlan,
    tracks: [],
    bindings,
    bindingTable: createBindingTable(bindings),
    slotBanks: provisioningPlan.slotBanks,
  };
}

async function createPerformanceDouble({ show = EDITOR_PLAN, startSongIndex = 0, provisioningPlan } = {}) {
  const song = show.songs[startSongIndex];
  return {
    state: 'Idle',
    currentEngine: null,
    fixedSetup: fixedSetupDouble(show, provisioningPlan),
    // S2f: the ShowEngine's performer-overlay surface, recorded in order with
    // the lifecycle calls so a test can see the selection reach the show
    // before Start and the clear reach it before a stop.
    performerMonitor: { midi: null, audio: [] },
    plannedBanks: [],
    log: [],
    async selectPerformerMonitor({ midi = null, audio = [] } = {}) {
      this.performerMonitor = { midi, audio: [...audio] };
      this.log.push(['select', { midi, audio: [...audio] }]);
      return { midi, audio: [...audio], applied: [] };
    },
    plannedMonitorBanks() {
      return [...this.plannedBanks];
    },
    async start() {
      this.log.push(['start']);
      this.state = 'Running';
      this.currentEngine = { state: 'Running', stopTransportTicks() {} };
      return this.state;
    },
    async pause() {
      this.state = 'Paused';
      return this.state;
    },
    async resume() {
      this.state = 'Running';
      return this.state;
    },
    async stop() {
      this.log.push(['stop']);
      this.state = 'Complete';
      if (this.currentEngine) this.currentEngine.state = 'Complete';
      return this.state;
    },
    async hold() {
      return { queued: 'hold' };
    },
    async manualParamChange(alias, value) {
      return { queued: 'param', args: [alias, value] };
    },
    snapshot() {
      return {
        state: this.state,
        songId: song.id,
        nextSongId: null,
        waiting: false,
        songState: this.state,
      };
    },
  };
}

function twoSongPreparedAssetPlan() {
  const show = migratePlanV1(EDITOR_PLAN).plan;
  const first = show.songs[0];
  first.assets[0] = {
    ...first.assets[0],
    laneId: 'asset-audio-1',
    slot: 0,
    preparedId: 'asset-audio-1:0',
    label: 'First Hit',
    fileIdentity: '/fixtures/first-hit.wav',
  };
  const second = structuredClone(first);
  second.id = 'song-2';
  second.name = 'Song 2';
  second.parts[0].id = 'part-2';
  second.parts[0].name = 'Second Part';
  second.arrangement = [{ partId: 'part-2', repeats: 1 }];
  second.assets[0] = {
    ...second.assets[0],
    slot: 1,
    preparedId: 'asset-audio-1:1',
    label: 'Second Hit',
    fileIdentity: '/fixtures/second-hit.wav',
  };
  show.songs.push(second);
  return show;
}

test('Song navigation declines unresolved and invalid plan state without throwing', async (context) => {
  const directory = await mkdtemp(path.join(tmpdir(), 'arranger-runtime-null-navigation-'));
  const handoffFile = path.join(directory, 'server.json');
  const { handlers, Max } = createMaxDouble();
  const runtime = await runRuntime({
    Max,
    handoffFile,
    serverPort: 0,
    starterFallbackMs: 60_000,
    installSignalHandlers: false,
    createPerformance: createPerformanceDouble,
  });
  context.after(() => runtime.stop());
  const record = await readValidatedHandoff(handoffFile);

  const unresolved = await requestRuntime(record, {
    method: 'POST', route: '/performance/next-song',
  });
  assert.equal(unresolved.status, 409);
  assert.equal(unresolved.body.error, 'song_navigation.plan_missing');
  const unresolvedAsset = await requestRuntime(record, {
    method: 'POST',
    route: '/control',
    body: { control: 'asset', alias: 'Hit' },
  });
  assert.equal(unresolvedAsset.status, 422);
  assert.equal(unresolvedAsset.body.error, 'asset.plan_missing');

  handlers.get('plan_blob')(...Buffer.from('{invalid', 'utf8'));
  const invalid = await requestRuntime(record, {
    method: 'POST', route: '/performance/previous-song',
  });
  assert.equal(invalid.status, 409);
  assert.equal(invalid.body.error, 'song_navigation.plan_missing');
});

test('Next Song adopts observed routing and keeps response, engine, HUD, and manual Clip aligned', async (context) => {
  const directory = await mkdtemp(path.join(tmpdir(), 'arranger-runtime-navigation-refresh-'));
  const handoffFile = path.join(directory, 'server.json');
  const sourceTracks = [{
    name: 'ARR-S1-Audio', type: 'audio', index: 0,
    inputRouting: 'Ext. In', inputSubRouting: '2', outputRouting: 'No Output',
    availableInputRoutings: ['No Input', 'Ext. In'],
    availableInputSubRoutings: ['1', '2'], deviceCount: 0,
    monitoringState: 'in', muted: true, armed: false, canBeArmed: true, isFrozen: false,
  }];
  const assetClips = [{
    present: true,
    track: 'ARR-A1',
    slot: 0,
    name: 'First Hit',
    filePath: '/fixtures/first-hit.wav',
  }, {
    present: true,
    track: 'ARR-A1',
    slot: 1,
    name: 'Second Hit',
    filePath: '/fixtures/second-hit.wav',
  }];
  const { handlers, Max, messages } = createMaxDouble({ assetClips, sourceTracks });
  const preparations = [];
  let performanceAssetTriggers = 0;
  const runtime = await runRuntime({
    Max,
    handoffFile,
    serverPort: 0,
    installSignalHandlers: false,
    createPerformance: async (options) => {
      preparations.push({
        songIndex: options.startSongIndex,
        route: options.show.rig.sourceBank[0].captureInputRouting,
        subRoute: options.show.rig.sourceBank[0].captureInputSubRouting,
      });
      const performance = await createPerformanceDouble(options);
      performance.triggerAsset = async () => {
        performanceAssetTriggers += 1;
        return { unexpectedPerformanceTrigger: true };
      };
      return performance;
    },
  });
  context.after(() => runtime.stop());
  const record = await readValidatedHandoff(handoffFile);
  handlers.get('plan_blob')(...Buffer.from(serializePlan(twoSongPreparedAssetPlan()), 'utf8'));
  handlers.get('bridge_ready')(BRIDGE_BUILD, 'tempo', 118);

  const next = await requestRuntime(record, {
    method: 'POST', route: '/performance/next-song',
  });
  assert.equal(next.status, 202);
  assert.deepEqual(preparations, [{ songIndex: 1, route: 'Ext. In', subRoute: '2' }]);
  assert.equal(next.body.result.songId, 'song-2');
  assert.equal(next.body.result.songName, 'Song 2');
  assert.equal(next.body.result.songIndex, 1);

  const state = (await requestRuntime(record, { route: '/state' })).body.state;
  assert.equal(state.performance.songId, 'song-2');
  assert.equal(state.hud.show.index, 2);
  assert.equal(state.hud.show.song, 'Song 2');

  const beforeFire = messages.filter(([selector]) => selector === 'adapter_command').length;
  const manual = await requestRuntime(record, {
    method: 'POST',
    route: '/control',
    body: { control: 'asset', alias: 'Hit' },
  });
  assert.equal(manual.status, 202);
  assert.equal(performanceAssetTriggers, 0);
  const fire = messages
    .slice(beforeFire)
    .filter(([selector]) => selector === 'adapter_command')
    .map((message) => JSON.parse(decodeURIComponent(message[3])))
    .find(({ method }) => method === 'fireSlot');
  assert.deepEqual(fire, {
    method: 'fireSlot',
    args: ['ARR-A1', 1, { quantization: 'beat' }],
  });

  sourceTracks[0].inputRouting = 'A-Reverb';
  sourceTracks[0].inputSubRouting = 'Post Mixer';
  sourceTracks[0].availableInputRoutings.push('A-Reverb');
  sourceTracks[0].availableInputSubRoutings.push('Post Mixer');
  const previous = await requestRuntime(record, {
    method: 'POST', route: '/performance/previous-song',
  });
  assert.equal(previous.status, 202);
  assert.deepEqual(preparations.at(-1), {
    songIndex: 0,
    route: 'A-Reverb',
    subRoute: 'Post Mixer',
  });
  assert.equal(previous.body.result.songId, 'song');
  const previousState = (await requestRuntime(record, { route: '/state' })).body.state;
  assert.equal(previousState.performance.songId, 'song');
  assert.equal(previousState.hud.show.index, 1);
  assert.equal(previousState.hud.show.song, 'Song');
});

test('Source refresh serializes conflicting preparation options instead of inheriting them', async (context) => {
  const directory = await mkdtemp(path.join(tmpdir(), 'arranger-runtime-source-ordering-'));
  const handoffFile = path.join(directory, 'server.json');
  const { handlers, Max, messages } = createMaxDouble({ findTracksDelayMs: 30 });
  const creationStarted = deferred();
  const releaseCreation = deferred();
  const runtime = await runRuntime({
    Max,
    handoffFile,
    serverPort: 0,
    installSignalHandlers: false,
    createPerformance: async (options) => {
      creationStarted.resolve();
      await releaseCreation.promise;
      return createPerformanceDouble(options);
    },
  });
  context.after(() => runtime.stop());
  const record = await readValidatedHandoff(handoffFile);
  handlers.get('plan_blob')(...Buffer.from(serializePlan(EDITOR_PLAN), 'utf8'));
  handlers.get('bridge_ready')(BRIDGE_BUILD, 'tempo', 118);

  const preparing = requestRuntime(record, { method: 'POST', route: '/preflight' });
  await creationStarted.promise;
  releaseCreation.resolve();
  await waitFor(() => adapterCommandCount(messages, 'findTracks') >= 2);
  const editing = requestRuntime(record, { method: 'POST', route: '/editor/banks/refresh' });
  const [prepared, refreshed] = await Promise.all([preparing, editing]);

  assert.equal(prepared.status, 200);
  assert.equal(refreshed.status, 200, JSON.stringify(refreshed.body));
  assert.equal(adapterCommandCount(messages, 'findTracks'), 3);
});

test('Asset refresh preserves a queued invalidating caller after a safe preparation scan', async (context) => {
  const directory = await mkdtemp(path.join(tmpdir(), 'arranger-runtime-asset-ordering-'));
  const handoffFile = path.join(directory, 'server.json');
  const double = createMaxDouble({ rigPrepared: false, getSlotsDelayMs: 30 });
  const runtime = await runRuntime({
    Max: double.Max,
    handoffFile,
    serverPort: 0,
    installSignalHandlers: false,
    createPerformance: async (options) => {
      double.assetState.rigPrepared = true;
      return createPerformanceDouble(options);
    },
  });
  context.after(() => runtime.stop());
  const record = await readValidatedHandoff(handoffFile);
  double.handlers.get('plan_blob')(...Buffer.from(serializePlan(EDITOR_PLAN), 'utf8'));
  double.handlers.get('bridge_ready')(BRIDGE_BUILD, 'tempo', 118);

  const preparing = requestRuntime(record, { method: 'POST', route: '/preflight' });
  await waitFor(() => (
    double.assetState.rigPrepared
    && double.assetState.slotReadPreparedStates.some(Boolean)
  ));
  const explicitRefresh = requestRuntime(record, {
    method: 'POST', route: '/editor/assets/refresh',
  });
  const [prepared, refreshed] = await Promise.all([preparing, explicitRefresh]);

  assert.equal(prepared.status, 200);
  assert.equal(refreshed.status, 200, JSON.stringify(refreshed.body));
  assert.equal(refreshed.body.inventory.generation, 3);
  const state = (await requestRuntime(record, { route: '/state' })).body.state;
  assert.equal(state.performance.status, 'idle');
  assert.equal(state.preflight.status, 'not_run');
});

test('an Clip observation during performance creation wins as an explicit invalidation', async (context) => {
  const directory = await mkdtemp(path.join(tmpdir(), 'arranger-runtime-asset-invalidation-'));
  const handoffFile = path.join(directory, 'server.json');
  const { assetState, handlers, Max } = createMaxDouble();
  const creationStarted = deferred();
  const releaseCreation = deferred();
  const runtime = await runRuntime({
    Max,
    handoffFile,
    serverPort: 0,
    installSignalHandlers: false,
    createPerformance: async (options) => {
      creationStarted.resolve();
      await releaseCreation.promise;
      return createPerformanceDouble(options);
    },
  });
  context.after(() => runtime.stop());
  const record = await readValidatedHandoff(handoffFile);
  handlers.get('plan_blob')(...Buffer.from(serializePlan(EDITOR_PLAN), 'utf8'));
  handlers.get('bridge_ready')(BRIDGE_BUILD, 'tempo', 118);

  const preparing = requestRuntime(record, { method: 'POST', route: '/preflight' });
  await creationStarted.promise;
  handlers.get('asset_inventory_changed')(encodeURIComponent(JSON.stringify({
    track: assetState.track,
    slot: assetState.slot,
    kind: 'name',
    values: ['name', 'Changed during preparation'],
  })));
  releaseCreation.resolve();
  const refused = await preparing;

  assert.equal(refused.status, 422);
  assert.equal(refused.body.error, 'performance.invalidated');
  const state = (await requestRuntime(record, { route: '/state' })).body.state;
  assert.equal(state.performance.status, 'error');
  assert.equal(state.preflight.status, 'failed');
});

test('runtime forwards the Max/V8 transport timestamp unchanged', async (context) => {
  const directory = await mkdtemp(path.join(tmpdir(), 'arranger-runtime-adapter-'));
  const handoffFile = path.join(directory, 'server.json');
  const { handlers, Max, messages } = createMaxDouble();
  const runtime = await runRuntime({
    Max,
    handoffFile,
    serverPort: 0,
    adapterTimeoutMs: 20,
    installSignalHandlers: false,
  });
  context.after(() => runtime.stop());

  handlers.get('bridge_ready')(BRIDGE_BUILD, 'tempo', 118);
  handlers.get('transport_flags')(31);
  handlers.get('transport_signature')(7, 8);
  handlers.get('transport_bar')(4);
  handlers.get('transport_beat')(3);
  handlers.get('transport_fraction')(0.25);
  const record = await readValidatedHandoff(handoffFile);
  const events = [];
  const websocket = new WebSocket(
    `ws://${record.host}:${record.port}/events`,
    ['arranger-v1', `auth.${record.token}`],
    { origin: record.origin },
  );
  websocket.on('message', (data) => events.push(JSON.parse(String(data))));
  await new Promise((resolve, reject) => {
    websocket.once('open', resolve);
    websocket.once('error', reject);
  });
  context.after(() => websocket.close());
  const observedAtUnixMs = Date.now() - 25;
  handlers.get('transport_tick')(8.5, observedAtUnixMs);
  await waitFor(() => events.some(({ type }) => type === 'transportClock'));
  const sample = events.find(({ type }) => type === 'transportClock');
  assert.equal(sample.beat, 8.5);
  assert.equal(sample.observedAtUnixMs, observedAtUnixMs);
  assert.ok(sample.receivedAtUnixMs >= observedAtUnixMs);
  const state = (await requestRuntime(
    record,
    { route: '/state' },
  )).body.state;
  assert.deepEqual(state.plugsync, {
    status: 'ready',
    validityFlags: 31,
    signature: { num: 7, den: 8 },
    bar: 4,
    beat: 3,
    beatFraction: 0.25,
    totalPpq: 8.5,
    observedAtUnixMs: state.plugsync.observedAtUnixMs,
  });
  assert.equal(Number.isFinite(state.plugsync.observedAtUnixMs), true);
  assert.equal(state.transport.observedAtUnixMs, observedAtUnixMs);
  assert.equal(state.transport.receivedAtUnixMs, sample.receivedAtUnixMs);
  handlers.get('transport_tick')(9);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(events.filter(({ type }) => type === 'transportClock').length, 1);
  assert.deepEqual(await runtime.requestAdapter({ method: 'getTransport', args: [] }), {
    isPlaying: true,
    tempo: 118,
    sigNum: 4,
    sigDen: 4,
    beats: 8.5,
    bar: 3,
    beatInBar: 0.5,
  });
  const adapterMessage = messages.find(([selector]) => selector === 'adapter_command');
  assert.ok(adapterMessage);
  assert.deepEqual(JSON.parse(decodeURIComponent(adapterMessage[3])), {
    method: 'getTransport',
    args: [],
  });

  await runtime.requestAdapter({ method: 'setSongTime', args: [0] });
  const discontinuityObservedAtUnixMs = observedAtUnixMs + 1;
  handlers.get('transport_tick')(0, discontinuityObservedAtUnixMs);
  await waitFor(() => events.filter(({ type }) => type === 'transportClock').length === 2);
  const discontinuity = events.filter(({ type }) => type === 'transportClock').at(-1);
  assert.equal(discontinuity.observedAtUnixMs, discontinuityObservedAtUnixMs);
  assert.equal(discontinuity.discontinuity, 'rewind');

  await assert.rejects(
    runtime.requestAdapter({ method: 'fail', args: [] }),
    (error) => error.code === 'probe.failed' && error.details.safe === true,
  );
  await assert.rejects(
    runtime.requestAdapter({ method: 'timeout', args: [] }),
    (error) => error.code === 'adapter.timeout',
  );
  await assert.rejects(
    runtime.requestAdapter({ method: 'malformed', args: [] }),
    (error) => {
      assert.equal(error.code, 'adapter.response');
      assert.equal(error.details.method, 'malformed');
      assert.equal(error.details.responseLength, 8);
      assert.match(error.details.cause, /URI malformed/u);
      assert.equal('response' in error.details, false);
      return true;
    },
  );
  await assert.rejects(
    runtime.requestAdapter({ args: [] }),
    (error) => error.code === 'adapter.command',
  );
});

test('blank device creates, persists, and reloads a starter Show and opens its current editor URL', async (context) => {
  const directory = await mkdtemp(path.join(tmpdir(), 'arranger-runtime-starter-'));
  const handoffFile = path.join(directory, 'server.json');
  const { handlers, Max, messages } = createMaxDouble();
  const runtime = await runRuntime({
    Max,
    handoffFile,
    serverPort: 0,
    starterFallbackMs: 5,
    installSignalHandlers: false,
  });
  context.after(() => runtime.stop());
  const record = await readValidatedHandoff(handoffFile);

  handlers.get('plan_blob')();
  await new Promise((resolve) => setTimeout(resolve, 15));
  const plan = (await requestRuntime(record, { route: '/plan' })).body.plan;
  assert.equal(plan.name, 'Untitled Set');
  assert.equal(plan.rig.id, 'standard-4a6m');
  assert.deepEqual(validatePlan(plan), { ok: true, errors: [] });
  // F12f: the Blob holds the schema-v3 library; the plan is its active set.
  const persisted = messages.filter(([selector]) => selector === 'set_plan_blob').at(-1);
  const persistedLibrary = decodePlanBlob(persisted.slice(1));
  assert.equal(persistedLibrary.schemaVersion, 3);
  assert.deepEqual(resolveActiveSet(persistedLibrary), plan);

  await handlers.get('open_editor')();
  const opened = messages.filter(([selector]) => selector === 'open_editor_url').at(-1);
  assert.equal(opened[1], `${record.origin}/editor/#token=${record.token}`);

  const renamed = await requestRuntime(record, {
    method: 'POST',
    route: '/editor/command',
    body: { command: { type: 'renameShow', name: 'Persisted Starter' } },
  });
  assert.equal(renamed.body.editor.plan.name, 'Persisted Starter');
  const renamedBlob = messages.filter(([selector]) => selector === 'set_plan_blob').at(-1);

  const replaced = await requestRuntime(record, { method: 'POST', route: '/editor/new' });
  assert.equal(replaced.status, 200);
  assert.equal(replaced.body.editor.plan.name, 'Untitled Set');

  await runtime.stop();
  const reopenedHandoffFile = path.join(directory, 'reopened-server.json');
  const reopenedDouble = createMaxDouble();
  const reopenedRuntime = await runRuntime({
    Max: reopenedDouble.Max,
    handoffFile: reopenedHandoffFile,
    serverPort: 0,
    starterFallbackMs: 5,
    installSignalHandlers: false,
  });
  context.after(() => reopenedRuntime.stop());
  const reopenedRecord = await readValidatedHandoff(reopenedHandoffFile);
  reopenedDouble.handlers.get('plan_blob')(...renamedBlob.slice(1));
  await new Promise((resolve) => setTimeout(resolve, 15));
  const reopenedPlan = (await requestRuntime(reopenedRecord, { route: '/plan' })).body.plan;
  assert.equal(reopenedPlan.name, 'Persisted Starter');
  assert.equal(
    serializePlan(reopenedPlan),
    serializePlan(resolveActiveSet(decodePlanBlob(renamedBlob.slice(1)))),
  );
});

// S3R walk (maintainer, 2026-09-11): reopening the editor reuses its Chrome tab
// instead of leaving a dead one per session. The runtime asks the injected
// tab finder first and opens a new tab only when it finds none.
test('S3R: Open Editor reuses an editor tab when one is found, else opens one', async (context) => {
  const directory = await mkdtemp(path.join(tmpdir(), 'arranger-runtime-editor-tab-'));
  const handoffFile = path.join(directory, 'server.json');
  const { handlers, Max, messages } = createMaxDouble();
  const asked = [];
  let found = true;
  const runtime = await runRuntime({
    Max, handoffFile, serverPort: 0, starterFallbackMs: 5, installSignalHandlers: false,
    reuseEditorTab: async (url) => {
      asked.push(url);
      return found;
    },
  });
  context.after(() => runtime.stop());
  const record = await readValidatedHandoff(handoffFile);
  const opened = () => messages.filter(([selector]) => selector === 'open_editor_url');
  await handlers.get('open_editor')();
  assert.deepEqual(asked, [`${record.origin}/editor/#token=${record.token}`]);
  assert.equal(opened().length, 0);
  found = false;
  await handlers.get('open_editor')();
  assert.equal(opened().length, 1);
  assert.equal(opened()[0][1], `${record.origin}/editor/#token=${record.token}`);
});

test('persisting an editor mutation waits for the exact Max plan Blob read-back', async (context) => {
  const directory = await mkdtemp(path.join(tmpdir(), 'arranger-runtime-plan-readback-'));
  const handoffFile = path.join(directory, 'server.json');
  const { handlers, Max } = createMaxDouble({ planBlobEchoDelayMs: 50 });
  const runtime = await runRuntime({
    Max,
    handoffFile,
    serverPort: 0,
    starterFallbackMs: 1_000,
    installSignalHandlers: false,
  });
  context.after(() => runtime.stop());
  const record = await readValidatedHandoff(handoffFile);
  handlers.get('plan_blob')(...Buffer.from(serializePlan(EDITOR_PLAN), 'utf8'));

  const startedAt = performance.now();
  const renamed = await requestRuntime(record, {
    method: 'POST',
    route: '/editor/command',
    body: { command: { type: 'renameShow', name: 'Read-back confirmed' } },
  });
  assert.equal(renamed.status, 200);
  assert.equal(renamed.body.editor.plan.name, 'Read-back confirmed');
  assert.ok(performance.now() - startedAt >= 40);
});

test('Max blank pattr zero sentinel initializes the starter Show', async (context) => {
  const directory = await mkdtemp(path.join(tmpdir(), 'arranger-runtime-zero-blob-'));
  const handoffFile = path.join(directory, 'server.json');
  const { handlers, Max, messages } = createMaxDouble();
  const runtime = await runRuntime({
    Max,
    handoffFile,
    serverPort: 0,
    starterFallbackMs: 1_000,
    installSignalHandlers: false,
  });
  context.after(() => runtime.stop());
  const record = await readValidatedHandoff(handoffFile);

  handlers.get('plan_blob')(0);
  const plan = (await requestRuntime(record, { route: '/plan' })).body.plan;
  assert.equal(plan.name, 'Untitled Set');
  assert.deepEqual(resolveActiveSet(decodePlanBlob(
    messages.filter(([selector]) => selector === 'set_plan_blob').at(-1).slice(1),
  )), plan);
});

// KL (maintainer at the rig, 2026-09-23): a saved plan that only breaks a content
// rule loads with its errors showing; only a structural fault refuses the Set.
test('KL: a Blob whose PLAY in degrees has no key loads invalid, editable, and is not rewritten', async (context) => {
  const show = createStarterShow();
  const song = show.songs[0];
  song.sources.push({ alias: 'Bass', type: 'midi', sourceBankId: 'source-midi-1', loops: ['Bass A'] });
  song.parts[0].actions.push({
    id: 'rec-bass', type: 'recordLoop', bar: 1, durationBars: 2, source: 'Bass', loop: 'Bass A',
    quantization: 'bar', warningBars: 0,
  }, {
    id: 'play-deg', type: 'playLoop', bar: 3, durationBars: 2, source: 'Bass', loop: 'Bass A',
    quantization: 'bar', warningBars: 0, transpose: { unit: 'degrees', amount: 4 },
  });
  const loaded = await createPlanLoadRuntime(context, 'content-invalid', 30);
  loaded.handlers.get('plan_blob')(...Buffer.from(serializePlan(show), 'utf8'));
  const state = (await requestRuntime(loaded.record, { route: '/state' })).body.state;
  assert.equal(state.planStatus, 'invalid');
  assert.equal(state.planLoadStatus, 'valid');
  assert.equal(state.planLoadError, null);
  const editor = (await requestRuntime(loaded.record, { method: 'POST', route: '/editor/state' })).body.editor;
  assert.equal(editor.planLoadError, null);
  assert.equal(editor.validation.ok, false);
  assert.ok(editor.validation.errors.some(({ code }) => code === 'transpose.no_key'));
  assert.equal(editor.plan.songs[0].parts[0].actions[1].id, 'play-deg');
  // The editor puts it right: a Part key, and the plan is ready.
  const fixed = await requestRuntime(loaded.record, {
    method: 'POST', route: '/editor/command',
    body: { command: { type: 'setPartKey', songId: 'song-1', partId: song.parts[0].id, key: { root: 'A', scale: 'Dorian' } } },
  });
  assert.equal(fixed.status, 200, JSON.stringify(fixed.body).slice(0, 300));
  assert.equal(fixed.body.editor.validation.ok, true);
  assert.equal((await requestRuntime(loaded.record, { route: '/state' })).body.state.planStatus, 'ready');
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.ok(planBlobMessages(loaded.messages).length >= 1, 'the fix was persisted, the broken load was not');
});

// S3b: no backward compatibility. A Blob that uses a retired action is
// refused by name, the editor is told which action, and the Blob is kept.
test('S3b: a Blob holding a stopLoop is refused naming the action, and not rewritten', async (context) => {
  const retired = createStarterShow();
  const song = retired.songs[0];
  song.sources.push({ alias: 'Guitar', type: 'audio', sourceBankId: 'source-audio-1', loops: ['Guitar A'] });
  song.parts[0].actions.push({
    id: 'old-stop', type: 'stopLoop', bar: 2, source: 'Guitar', loop: 'Guitar A',
    quantization: 'bar', warningBars: 0,
  });
  const loaded = await createPlanLoadRuntime(context, 'retired', 30);
  loaded.handlers.get('plan_blob')(...Buffer.from(serializePlan(retired), 'utf8'));
  const state = (await requestRuntime(loaded.record, { route: '/state' })).body.state;
  assert.equal(state.planStatus, 'invalid');
  assert.equal(state.planLoadError.code, 'plan_blob.invalid');
  const issue = state.planLoadError.issues.find(({ code }) => code === 'action.retired');
  assert.equal(issue.actionId, 'old-stop');
  // S3R walk: the type rides with it, so the panel can say "Stop old-stop".
  assert.equal(issue.actionType, 'stopLoop');
  assert.equal(issue.partName, 'Part 1');
  assert.match(issue.message, /^stopLoop was retired in Series 3: /u);
  const editor = (await requestRuntime(loaded.record, {
    method: 'POST', route: '/editor/state',
  })).body.editor;
  assert.deepEqual(editor.planLoadError, state.planLoadError);
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.equal(planBlobMessages(loaded.messages).length, 0);
});

test('plan-blob load ordering keeps unresolved fallback provisional and saved data authoritative', async (context) => {
  const migrated = migratePlanV1(EDITOR_PLAN);
  assert.equal(migrated.ok, true);
  const savedPlan = migrated.plan;
  const savedBytes = [...Buffer.from(serializePlan(savedPlan), 'utf8')];
  // F12f: a saved schema-v2 Show loads as a one-set library and the Blob is
  // rewritten as schema 3; /plan still reads as the schema-v2 active set.
  const savedLibrary = migratePlan(savedPlan).plan;

  const unresolved = await createPlanLoadRuntime(context, 'unresolved', 5);
  await new Promise((resolve) => setTimeout(resolve, 15));
  assert.equal(planBlobMessages(unresolved.messages).length, 0);
  assert.equal((await requestRuntime(unresolved.record, { route: '/state' }))
    .body.state.planLoadStatus, 'unresolved');
  assert.equal((await requestRuntime(unresolved.record, { route: '/plan' })).body.plan.name,
    'Untitled Set');
  const unresolvedEdit = await requestRuntime(unresolved.record, {
    method: 'POST',
    route: '/editor/command',
    body: { command: { type: 'renameShow', name: 'Must Not Persist' } },
  });
  assert.equal(unresolvedEdit.status, 400);
  assert.equal(unresolvedEdit.body.error, 'plan.load_unresolved');
  assert.equal(planBlobMessages(unresolved.messages).length, 0);

  unresolved.handlers.get('plan_blob')(...savedBytes);
  assert.equal((await requestRuntime(unresolved.record, { route: '/state' }))
    .body.state.planLoadStatus, 'migrated');
  assert.equal(
    serializePlan((await requestRuntime(unresolved.record, { route: '/plan' })).body.plan),
    serializePlan(savedPlan),
  );
  assert.equal(planBlobMessages(unresolved.messages).length, 1);
  assert.equal(
    serializePlan(decodePlanBlob(planBlobMessages(unresolved.messages)[0].slice(1))),
    serializePlan(savedLibrary),
  );

  const onTime = await createPlanLoadRuntime(context, 'on-time', 30);
  onTime.handlers.get('plan_blob')(...savedBytes);
  await new Promise((resolve) => setTimeout(resolve, 40));
  const onTimeState = (await requestRuntime(onTime.record, { route: '/state' })).body.state;
  assert.equal(onTimeState.planLoadStatus, 'migrated');
  assert.equal(planBlobMessages(onTime.messages).length, 1);
  assert.deepEqual(onTimeState.setList, {
    activeSetId: 'set-1',
    sets: [{
      id: 'set-1',
      name: 'Runtime editor test',
      songs: [{ id: 'song', name: 'Song', bpm: 120, follow: 'wait' }],
    }],
  });
  const onTimeAgain = await createPlanLoadRuntime(context, 'on-time-v3', 30);
  onTimeAgain.handlers.get('plan_blob')(...Buffer.from(serializePlan(savedLibrary), 'utf8'));
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.equal((await requestRuntime(onTimeAgain.record, { route: '/state' }))
    .body.state.planLoadStatus, 'valid');
  assert.equal(planBlobMessages(onTimeAgain.messages).length, 0);

  for (const [label, bytes] of [['empty', []], ['zero', [0]]]) {
    const blank = await createPlanLoadRuntime(context, label, 30);
    blank.handlers.get('plan_blob')(...bytes);
    const state = (await requestRuntime(blank.record, { route: '/state' })).body.state;
    assert.equal(state.planLoadStatus, 'blank');
    assert.equal(state.planStatus, 'ready');
    assert.equal(planBlobMessages(blank.messages).length, 1);
    assert.equal(decodePlanBlob(planBlobMessages(blank.messages)[0].slice(1)).sets[0].name,
      'Untitled Set');
  }

  const fallbackBlank = await createPlanLoadRuntime(context, 'fallback-blank', 5);
  await new Promise((resolve) => setTimeout(resolve, 15));
  assert.equal(planBlobMessages(fallbackBlank.messages).length, 0);
  fallbackBlank.handlers.get('plan_blob')(0);
  assert.equal((await requestRuntime(fallbackBlank.record, { route: '/state' }))
    .body.state.planLoadStatus, 'blank');
  assert.equal(planBlobMessages(fallbackBlank.messages).length, 1);
  assert.equal(decodePlanBlob(planBlobMessages(fallbackBlank.messages)[0].slice(1)).sets[0].name,
    'Untitled Set');

  fallbackBlank.handlers.get('plan_blob')(...savedBytes);
  assert.equal((await requestRuntime(fallbackBlank.record, { route: '/state' }))
    .body.state.planLoadStatus, 'migrated');
  assert.equal(planBlobMessages(fallbackBlank.messages).length, 2);
  assert.equal(
    serializePlan(decodePlanBlob(planBlobMessages(fallbackBlank.messages)[1].slice(1))),
    serializePlan(savedLibrary),
  );

  const legacy = await createPlanLoadRuntime(context, 'migrated', 30);
  legacy.handlers.get('plan_blob')(...Buffer.from(serializePlan(EDITOR_PLAN), 'utf8'));
  assert.equal((await requestRuntime(legacy.record, { route: '/state' }))
    .body.state.planLoadStatus, 'migrated');
  assert.equal(planBlobMessages(legacy.messages).length, 1);
  assert.equal(decodePlanBlob(planBlobMessages(legacy.messages)[0].slice(1)).schemaVersion, 3);

  const invalid = await createPlanLoadRuntime(context, 'invalid', 5);
  await new Promise((resolve) => setTimeout(resolve, 15));
  invalid.handlers.get('plan_blob')(255, 254, 253);
  const invalidState = (await requestRuntime(invalid.record, { route: '/state' })).body.state;
  assert.equal(invalidState.planLoadStatus, 'invalid');
  assert.equal(invalidState.planStatus, 'invalid');
  assert.deepEqual(invalidState.planLoadError, {
    code: 'plan_blob.invalid',
    message: 'The saved Set Blob is invalid and was not replaced',
    issues: [],
  });
  assert.equal((await requestRuntime(invalid.record, { route: '/plan' })).body.plan, null);
  assert.equal(planBlobMessages(invalid.messages).length, 0);

  const onTimeInvalid = await createPlanLoadRuntime(context, 'on-time-invalid', 30);
  onTimeInvalid.handlers.get('plan_blob')(255, 254, 253);
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.equal((await requestRuntime(onTimeInvalid.record, { route: '/state' }))
    .body.state.planLoadStatus, 'invalid');
  assert.equal((await requestRuntime(onTimeInvalid.record, { route: '/plan' })).body.plan,
    null);
  assert.equal(planBlobMessages(onTimeInvalid.messages).length, 0);

  const shutdown = await createPlanLoadRuntime(context, 'shutdown', 10);
  await shutdown.runtime.stop();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(planBlobMessages(shutdown.messages).length, 0);

  const shutdownAfterFallback = await createPlanLoadRuntime(context, 'fallback-shutdown', 5);
  await new Promise((resolve) => setTimeout(resolve, 15));
  assert.equal(planBlobMessages(shutdownAfterFallback.messages).length, 0);
  await shutdownAfterFallback.runtime.stop();
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(planBlobMessages(shutdownAfterFallback.messages).length, 0);
});

test('Prepare & Preflight provisions a fresh fixed Rig before retrying Asset discovery', async (context) => {
  const directory = await mkdtemp(path.join(tmpdir(), 'arranger-runtime-fresh-rig-'));
  const handoffFile = path.join(directory, 'server.json');
  const { assetState, handlers, Max, messages } = createMaxDouble({ rigPrepared: false });
  const phases = [];
  const runtime = await runRuntime({
    Max,
    handoffFile,
    serverPort: 0,
    installSignalHandlers: false,
    createPerformance: async (options) => {
      phases.push('provision');
      assetState.rigPrepared = true;
      return createPerformanceDouble(options);
    },
  });
  context.after(() => runtime.stop());
  const record = await readValidatedHandoff(handoffFile);
  handlers.get('plan_blob')(0);
  handlers.get('bridge_ready')(BRIDGE_BUILD, 'tempo', 120);

  const prematureRefresh = await requestRuntime(record, {
    method: 'POST', route: '/editor/banks/refresh',
  });
  assert.equal(prematureRefresh.status, 200);
  assert.equal(prematureRefresh.body.refresh.assets, null);
  assert.equal(prematureRefresh.body.refresh.issues[0].code, 'asset_refresh.rig_missing');
  assert.match(prematureRefresh.body.refresh.issues[0].message, /Run Prepare & Preflight first/u);
  assetState.slotReadPreparedStates.length = 0;
  messages.length = 0;

  const preflight = await requestRuntime(record, { method: 'POST', route: '/preflight' });
  assert.equal(preflight.status, 200, JSON.stringify(preflight.body));
  assert.equal(preflight.body.result.status, 'passed');
  assert.deepEqual(phases, ['provision']);

  // E4 regression (ten-song gate, 2026-09-16): several operations are handed
  // to `runPerformanceOperation` BY REFERENCE — this route passes
  // `preparePerformance` itself — so the wrapper must call them with no
  // arguments. A `.then(operation)` fed it whatever the preceding step
  // resolved to, and E4's listen-stop resolves to `null` once a performance
  // exists, which `preparePerformance(options = {})` does not default away.
  // The FIRST preflight is green either way (there is no performance yet to
  // stop listening on), so only a second one shows it.
  const second = await requestRuntime(record, { method: 'POST', route: '/preflight' });
  assert.equal(second.status, 200, JSON.stringify(second.body));
  assert.equal(second.body.result.status, 'passed');
  const slotReads = messages
    .filter(([selector]) => selector === 'adapter_command')
    .map((message) => JSON.parse(decodeURIComponent(message[3])))
    .filter(({ method }) => method === 'getSlots');
  assert.equal(slotReads.length, assetState.slotReadPreparedStates.length);
  const firstPreparedRead = assetState.slotReadPreparedStates.findIndex(Boolean);
  assert.ok(firstPreparedRead > 0);
  assert.ok(assetState.slotReadPreparedStates.slice(0, firstPreparedRead).every((value) => !value));
  assert.ok(assetState.slotReadPreparedStates.slice(firstPreparedRead).every(Boolean));
  const state = (await requestRuntime(record, { route: '/state' })).body.state;
  assert.equal(state.assets.status, 'ready');
  assert.equal(state.assets.inventory.length, 64);
  assert.equal(state.performance.status, 'prepared');
});

test('preparation publishes setup phases and returns source, asset, and total wall metrics', async (context) => {
  const directory = await mkdtemp(path.join(tmpdir(), 'arranger-runtime-setup-metrics-'));
  const handoffFile = path.join(directory, 'server.json');
  const { handlers, Max } = createMaxDouble();
  const runtime = await runRuntime({
    Max,
    handoffFile,
    serverPort: 0,
    installSignalHandlers: false,
    createPerformance: async (options) => {
      options.onSetupMetric?.({ phase: 'migration', status: 'started' });
      // CY5 review round 1: actually spend the 2 ms this reports, rather
      // than fabricating a durationMs no real time backs. CY5 removed the
      // synchronous per-event journal writes that used to pad real prepare
      // time past a fabricated number by accident; the double must now earn
      // its own number so the activationMs >= phases.migration invariant
      // below is real, not a race against incidental overhead.
      await new Promise((resolve) => setTimeout(resolve, 2));
      options.onSetupMetric?.({ phase: 'migration', status: 'completed', durationMs: 2 });
      const performance = await createPerformanceDouble(options);
      const snapshot = performance.snapshot.bind(performance);
      performance.snapshot = () => ({
        ...snapshot(),
        metrics: { setup: { activationMs: 2, phases: { migration: 2 } } },
      });
      return performance;
    },
  });
  context.after(() => runtime.stop());
  const record = await readValidatedHandoff(handoffFile);
  handlers.get('plan_blob')(0);
  handlers.get('bridge_ready')(BRIDGE_BUILD, 'tempo', 120);
  const events = [];
  const websocket = new WebSocket(
    `ws://${record.host}:${record.port}/events`,
    ['arranger-v1', `auth.${record.token}`],
    { origin: record.origin },
  );
  websocket.on('message', (data) => events.push(JSON.parse(String(data))));
  await new Promise((resolve, reject) => {
    websocket.once('open', resolve);
    websocket.once('error', reject);
  });
  context.after(() => websocket.close());

  const response = await requestRuntime(record, { method: 'POST', route: '/preflight' });
  assert.equal(response.status, 200, JSON.stringify(response.body));
  const phases = response.body.result.metrics.phases;
  assert.ok(phases.sourceRefresh >= 0);
  assert.ok(phases.assetRefresh >= 0);
  assert.ok(response.body.result.metrics.activationMs >= phases.migration);
  await waitFor(() => events.some(({ type, phase }) => type === 'setupMetric' && phase === 'total'));
  assert.ok(events.some(({ type, phase, status }) => (
    type === 'setupMetric' && phase === 'sourceRefresh' && status === 'started'
  )));
  assert.ok(events.some(({ type, phase, status }) => (
    type === 'setupMetric' && phase === 'migration' && status === 'completed'
  )));
  assert.ok(events.some(({ type, phase, status }) => (
    type === 'setupMetric' && phase === 'total' && status === 'completed'
  )));
});

// S3e: the editor offers only targets Live has: after a prepare and after
// Refresh banks the runtime reads `automationTargets` for Main and every
// Source Bank track, publishes them, and a drop naming a send the Set lacks
// is refused at the command route in words.
test('S3e: automationTargets are read after prepare and after Refresh banks, and checked at the drop', async (context) => {
  const directory = await mkdtemp(path.join(tmpdir(), 'arranger-runtime-automation-targets-'));
  const handoffFile = path.join(directory, 'server.json');
  const returnNames = ['Reverb'];
  const { handlers, Max } = createMaxDouble({ returnNames });
  const runtime = await runRuntime({
    Max, handoffFile, serverPort: 0, installSignalHandlers: false,
    createPerformance: createPerformanceDouble,
  });
  context.after(() => runtime.stop());
  const record = await readValidatedHandoff(handoffFile);
  handlers.get('plan_blob')(0);
  handlers.get('bridge_ready')(BRIDGE_BUILD, 'tempo', 120);
  const editor = async () => (await requestRuntime(record, {
    method: 'POST', route: '/editor/state',
  })).body.editor;
  assert.equal((await editor()).automationTargets, null);

  const command = (body) => requestRuntime(record, {
    method: 'POST', route: '/editor/command', body: { command: body },
  });
  const created = await command({
    type: 'addPreparedAction', songId: 'song-1', partId: 'song-1-part-1', validateDrop: true,
    preparedSource: { sourceBankId: 'source-audio-1', alias: 'Guitar' }, createLoop: true,
    action: { id: 'rec', type: 'recordLoop', bar: 1, durationBars: 1, loop: 'Guitar A' },
  });
  assert.equal(created.status, 200, JSON.stringify(created.body));
  const sendDrop = (id, name) => command({
    type: 'addAction', songId: 'song-1', partId: 'song-1-part-1', validateDrop: true,
    action: { id, type: 'setParam', bar: 2, target: `Guitar/send/${name}`, value: 0.5, row: 0 },
  });
  // Before any prepare, a send waits for Preflight.
  const early = await sendDrop('early', 'Reverb');
  assert.equal(early.status, 400);
  assert.match(early.body.message, /not read from Live yet — Preflight/u);

  const prepared = await requestRuntime(record, { method: 'POST', route: '/preflight' });
  assert.equal(prepared.status, 200, JSON.stringify(prepared.body));
  const afterPrepare = (await editor()).automationTargets;
  assert.equal(afterPrepare.Main.volume.target, 'Main/volume');
  assert.deepEqual(afterPrepare['source-audio-1'].sends.map(({ name }) => name), ['Reverb']);
  assert.equal(afterPrepare['source-midi-6'].track, 'ARR-S6-MIDI');
  assert.equal((await sendDrop('reverb', 'Reverb')).status, 200);
  const missing = await sendDrop('verb', 'Verb');
  assert.equal(missing.status, 400);
  assert.match(missing.body.message, /the Set has no return named Verb/u);

  returnNames.push('Delay');
  const refresh = await requestRuntime(record, { method: 'POST', route: '/editor/banks/refresh' });
  assert.equal(refresh.status, 200, JSON.stringify(refresh.body));
  assert.deepEqual(
    (await editor()).automationTargets['source-audio-1'].sends.map(({ name }) => name),
    ['Reverb', 'Delay'],
  );
  assert.equal((await sendDrop('delay', 'Delay')).status, 200);
});

test('PF1: /state carries the bridge diagnostics and counts every prepare', async (context) => {
  const directory = await mkdtemp(path.join(tmpdir(), 'arranger-runtime-diagnostics-'));
  const handoffFile = path.join(directory, 'server.json');
  const { handlers, Max } = createMaxDouble();
  const runtime = await runRuntime({
    Max,
    handoffFile,
    serverPort: 0,
    installSignalHandlers: false,
    createPerformance: createPerformanceDouble,
  });
  context.after(() => runtime.stop());
  const record = await readValidatedHandoff(handoffFile);
  handlers.get('plan_blob')(0);

  const diagnostics = async () => (await requestRuntime(record, { route: '/state' }))
    .body.state.adapter.diagnostics;
  // Before the bridge has answered anything the counters are null, not
  // invented, and nothing has been prepared.
  assert.deepEqual(await diagnostics(), {
    liveObjectsHeld: null,
    liveObjectsCreated: null,
    calls: null,
    tempoReadMs: null,
    tempoReadSamples: null,
    prepares: 0,
    observedAtUnixMs: null,
  });

  handlers.get('bridge_ready')(BRIDGE_BUILD, 'tempo', 120);
  const preflight = await requestRuntime(record, { method: 'POST', route: '/preflight' });
  assert.equal(preflight.status, 200, JSON.stringify(preflight.body));
  // CY2: the read runs a macrotask after the prepare answers, off Start's
  // path, so /state carries it a moment later rather than with the reply.
  const settled = async (predicate) => {
    const deadline = Date.now() + 1_000;
    for (;;) {
      const value = await diagnostics();
      if (predicate(value) || Date.now() > deadline) return value;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  };
  const afterPreflight = await settled((value) => value.observedAtUnixMs !== null);
  assert.equal(afterPreflight.prepares, 1);
  assert.equal(afterPreflight.liveObjectsHeld, 1);
  assert.equal(afterPreflight.tempoReadMs, 0.2);
  assert.equal(afterPreflight.tempoReadSamples, 25);
  assert.ok(afterPreflight.calls > 0);
  assert.ok(afterPreflight.observedAtUnixMs > 0);

  const reset = await requestRuntime(record, { method: 'POST', route: '/performance/reset' });
  assert.equal(reset.status, 202, JSON.stringify(reset.body));
  const afterReset = await settled((value) => value.calls > afterPreflight.calls);
  assert.equal(afterReset.prepares, 2, 'Reset runs a full prepare and it is counted');
  assert.ok(afterReset.calls > afterPreflight.calls, 'the read after Reset is fresh');
});

// CY2 (2026-09-22, Techno set journal): the editor's 60 s bank refresh read
// `automationTargets` 26 times while a performance was Running, and one Main
// read took 3,952 ms beside a 4,359 ms transport-tick gap. A `timer` refresh
// while the transport moves never reaches the bridge: it says it was deferred
// and hands back the last snapshot. A `performer` refresh reads as before.
test('CY2: a timer bank refresh while Running is deferred and never reaches the bridge', async (context) => {
  const directory = await mkdtemp(path.join(tmpdir(), 'arranger-runtime-deferred-refresh-'));
  const handoffFile = path.join(directory, 'server.json');
  const { handlers, Max, messages } = createMaxDouble();
  let performance;
  const runtime = await runRuntime({
    Max, handoffFile, serverPort: 0, installSignalHandlers: false,
    createPerformance: async (options) => {
      performance = await createPerformanceDouble(options);
      return performance;
    },
  });
  context.after(() => runtime.stop());
  const record = await readValidatedHandoff(handoffFile);
  handlers.get('plan_blob')(0);
  handlers.get('bridge_ready')(BRIDGE_BUILD, 'tempo', 120);
  const plan = (await requestRuntime(record, { method: 'POST', route: '/editor/state' })).body.editor.plan;
  const sourceBank = plan.rig.sourceBank.length;
  assert.ok(sourceBank > 0);

  assert.equal((await requestRuntime(record, { method: 'POST', route: '/preflight' })).status, 200);
  const prepared = (await requestRuntime(record, {
    method: 'POST', route: '/editor/state',
  })).body.editor.automationTargets;
  assert.ok(prepared.Main);
  assert.equal((await requestRuntime(record, { method: 'POST', route: '/performance' })).status, 202);
  await waitFor(() => performance?.state === 'Running');

  let mark = messages.length;
  const deferredRefresh = await requestRuntime(record, {
    method: 'POST', route: '/editor/banks/refresh', body: { reason: 'timer' },
  });
  assert.equal(deferredRefresh.status, 200, JSON.stringify(deferredRefresh.body));
  assert.equal(deferredRefresh.body.ok, true);
  assert.equal(deferredRefresh.body.deferred, true);
  assert.deepEqual(deferredRefresh.body.refresh.automationTargets, prepared);
  assert.equal(adapterCommandCount(messages.slice(mark), 'automationTargets'), 0);

  mark = messages.length;
  await requestRuntime(record, {
    method: 'POST', route: '/editor/banks/refresh', body: { reason: 'performer' },
  });
  assert.equal(adapterCommandCount(messages.slice(mark), 'automationTargets'), 1 + sourceBank);
  // No reason is a performer's: the default reads as today.
  mark = messages.length;
  await requestRuntime(record, { method: 'POST', route: '/editor/banks/refresh' });
  assert.equal(adapterCommandCount(messages.slice(mark), 'automationTargets'), 1 + sourceBank);
});

// CY2: PF1's post-prepare `getDiagnostics` (25 tempo reads on the bridge) was
// awaited inside the prepare's `finally`, so Start waited for it. It now runs
// a macrotask after the prepare has answered, and still lands in /state.
test('CY2: a prepare answers before the bridge diagnostics are read', async (context) => {
  const directory = await mkdtemp(path.join(tmpdir(), 'arranger-runtime-diagnostics-deferred-'));
  const handoffFile = path.join(directory, 'server.json');
  const { handlers, Max, messages } = createMaxDouble();
  const runtime = await runRuntime({
    Max, handoffFile, serverPort: 0, installSignalHandlers: false,
    createPerformance: createPerformanceDouble,
  });
  context.after(() => runtime.stop());
  const record = await readValidatedHandoff(handoffFile);
  handlers.get('plan_blob')(0);
  handlers.get('bridge_ready')(BRIDGE_BUILD, 'tempo', 120);

  // The moment the prepare's result is written back is the moment it
  // resolved: writeJson runs in the same microtask chain as the await.
  const diagnosticsAtAnswer = [];
  const { writeHead } = http.ServerResponse.prototype;
  http.ServerResponse.prototype.writeHead = function recordAnswer(...args) {
    if (this.req?.url === '/preflight') {
      diagnosticsAtAnswer.push(adapterCommandCount(messages, 'getDiagnostics'));
    }
    return writeHead.apply(this, args);
  };
  context.after(() => { http.ServerResponse.prototype.writeHead = writeHead; });

  const preflight = await requestRuntime(record, { method: 'POST', route: '/preflight' });
  assert.equal(preflight.status, 200, JSON.stringify(preflight.body));
  assert.deepEqual(diagnosticsAtAnswer, [0]);
  await waitFor(() => adapterCommandCount(messages, 'getDiagnostics') === 1);
  const state = (await requestRuntime(record, { route: '/state' })).body.state;
  assert.equal(state.adapter.diagnostics.tempoReadSamples, 25);
});

// PFR (2026-09-08): PF2 wrapped Preflight, Reset, Restart Song and the Rig
// clear in Song.begin_undo_step/end_undo_step. Live 12.4.5 has no such
// attribute (docs/platform-capabilities.md): each call logged an error to the
// Max console at the rig, two per operation, and the measurement had already
// shown the undo history was not the cost. The runtime never opens one.
test('PFR: Preflight, Reset, Restart Song and Rig clear open no undo step', async (context) => {
  const directory = await mkdtemp(path.join(tmpdir(), 'arranger-runtime-no-undo-step-'));
  const handoffFile = path.join(directory, 'server.json');
  const { handlers, Max, messages } = createMaxDouble();
  const runtime = await runRuntime({
    Max,
    handoffFile,
    serverPort: 0,
    installSignalHandlers: false,
    createPerformance: createPerformanceDouble,
  });
  context.after(() => runtime.stop());
  const record = await readValidatedHandoff(handoffFile);
  handlers.get('plan_blob')(0);
  handlers.get('bridge_ready')(BRIDGE_BUILD, 'tempo', 120);

  const methodsSince = (mark) => messages
    .slice(mark)
    .filter(([selector]) => selector === 'adapter_command')
    .map((message) => JSON.parse(decodeURIComponent(message[3])).method);

  for (const [label, route, expectedStatus, body] of [
    ['Preflight', '/preflight', 200],
    ['Reset', '/performance/reset', 202],
    ['Restart Song', '/performance/restart-song', 202],
    ['Rig clear', '/rig/clear', 200],
  ]) {
    const mark = messages.length;
    const response = await requestRuntime(record, { method: 'POST', route, body });
    assert.equal(response.status, expectedStatus, `${label}: ${JSON.stringify(response.body)}`);
    const methods = methodsSince(mark);
    assert.ok(methods.length > 0, `${label}: reached Live`);
    assert.ok(
      !methods.some((method) => ['beginUndoStep', 'endUndoStep', 'getUndoState'].includes(method)),
      `${label}: no undo step call, saw ${JSON.stringify(methods)}`,
    );
  }
});

// PFR (2026-09-08): at the rig, "song transition rolled back safely" outlived
// the Reset that cleared it and "Nothing recorded on Piano · Piano A ·
// skipped" sat under READY for the rest of the session. The runtime rebuilds
// its snapshot from the previous view, so a reduced toast rode every 5 s
// heartbeat. A toast belongs to the publication that carries its event and
// to no later snapshot.
test('PFR: a warning rides the publication of its event once, never a later snapshot', async (context) => {
  const directory = await mkdtemp(path.join(tmpdir(), 'arranger-runtime-toast-once-'));
  const handoffFile = path.join(directory, 'server.json');
  const { handlers, Max } = createMaxDouble();
  let emit = null;
  const runtime = await runRuntime({
    Max,
    handoffFile,
    serverPort: 0,
    hudHeartbeatMs: 10,
    installSignalHandlers: false,
    createPerformance: async (options) => {
      emit = options.onHudEvent;
      return createPerformanceDouble(options);
    },
  });
  context.after(() => runtime.stop());
  const record = await readValidatedHandoff(handoffFile);
  handlers.get('plan_blob')(...Buffer.from(serializePlan(EDITOR_PLAN), 'utf8'));
  handlers.get('bridge_ready')(BRIDGE_BUILD, 'tempo', 118);

  const events = [];
  const websocket = new WebSocket(
    `ws://${record.host}:${record.port}/events`,
    ['arranger-v1', `auth.${record.token}`],
    { origin: record.origin },
  );
  websocket.on('message', (data) => events.push(JSON.parse(String(data))));
  await new Promise((resolve, reject) => {
    websocket.once('open', resolve);
    websocket.once('error', reject);
  });
  context.after(() => websocket.close());

  assert.equal((await requestRuntime(record, { method: 'POST', route: '/preflight' })).status, 200);
  assert.equal((await requestRuntime(record, { method: 'POST', route: '/performance' })).status, 202);
  await waitFor(() => typeof emit === 'function');
  const mark = events.length;
  emit({ type: 'missingLoop', source: 'Piano', loop: 'Piano A', beat: 5 });

  const text = 'Nothing recorded on Piano · Piano A · skipped';
  await waitFor(() => events.slice(mark).some((event) => (
    event.type === 'hudState' && event.state?.message?.text === text
  )));
  // The next heartbeat (10 ms) is a fresh snapshot: no toast.
  await waitFor(() => {
    const carried = events.slice(mark).findIndex((event) => (
      event.type === 'hudState' && event.state?.message?.text === text
    ));
    return events.slice(mark + carried + 1).some((event) => event.type === 'hudState');
  });
  const carriedAt = events.slice(mark).findIndex((event) => (
    event.type === 'hudState' && event.state?.message?.text === text
  ));
  const later = events.slice(mark + carriedAt + 1).filter((event) => event.type === 'hudState');
  assert.ok(later.length > 0);
  for (const snapshot of later) {
    assert.equal(snapshot.state.message, null, `a later snapshot carried the toast: ${JSON.stringify(snapshot.state.message)}`);
  }
});

// PF3 (the maintainer's ruling, 2026-09-08): the Rig is bound once per Set open; a full
// rebuild happens on Set open, a plan change, a Live topology change, or Check
// Rig - never from Perform. Reset and Restart Song clear takes and prepare over
// the bound Rig; Start runs only the song preflight.
test('PF3: bound once - Reset, Restart Song and navigation reuse the Rig; Start only preflights; plan or topology changes rebuild', async (context) => {
  const directory = await mkdtemp(path.join(tmpdir(), 'arranger-runtime-bound-once-'));
  const handoffFile = path.join(directory, 'server.json');
  const sourceTracks = [
    { name: 'ARR-Control', type: 'audio', index: 0 },
    { name: 'ARR-A1', type: 'audio', index: 1 },
  ];
  const { handlers, Max, messages } = createMaxDouble({ sourceTracks });
  const creations = [];
  const runtime = await runRuntime({
    Max,
    handoffFile,
    serverPort: 0,
    installSignalHandlers: false,
    createPerformance: async (options) => {
      const performance = await createPerformanceDouble(options);
      creations.push({ reuseSetup: options.reuseSetup ?? null, performance });
      return performance;
    },
  });
  context.after(() => runtime.stop());
  const record = await readValidatedHandoff(handoffFile);
  handlers.get('plan_blob')(...Buffer.from(serializePlan(EDITOR_PLAN), 'utf8'));
  handlers.get('bridge_ready')(BRIDGE_BUILD, 'tempo', 118);
  const events = [];
  const websocket = new WebSocket(
    `ws://${record.host}:${record.port}/events`,
    ['arranger-v1', `auth.${record.token}`],
    { origin: record.origin },
  );
  websocket.on('message', (data) => events.push(JSON.parse(String(data))));
  await new Promise((resolve, reject) => {
    websocket.once('open', resolve);
    websocket.once('error', reject);
  });
  context.after(() => websocket.close());
  const methodsSince = (mark) => messages
    .slice(mark)
    .filter(([selector]) => selector === 'adapter_command')
    .map((message) => JSON.parse(decodeURIComponent(message[3])));
  const provisioningMethods = ['provisionTracks', 'configureTracks', 'configureTrack', 'createAudioTrack', 'createMidiTrack', 'insertAudioTrack', 'ensureSceneCount'];
  const assertNoProvisioning = (commands, label) => {
    const seen = commands.map(({ method }) => method).filter((method) => provisioningMethods.includes(method));
    assert.deepEqual(seen, [], `${label}: no provisioning calls`);
  };
  const setupPhasesSince = (count) => events.slice(count)
    .filter(({ type, status }) => type === 'setupMetric' && status === 'completed');

  // Set open: the one full build.
  const preflight = await requestRuntime(record, { method: 'POST', route: '/preflight' });
  assert.equal(preflight.status, 200, JSON.stringify(preflight.body));
  assert.equal(creations.length, 1);
  assert.equal(creations[0].reuseSetup, null, 'the first prepare provisions');
  const bound = creations[0].performance.fixedSetup;

  // Reset: takes cleared per Song, Song Volume restored, prepare over the bound Rig.
  let mark = messages.length;
  let eventMark = events.length;
  const reset = await requestRuntime(record, { method: 'POST', route: '/performance/reset' });
  assert.equal(reset.status, 202, JSON.stringify(reset.body));
  assert.equal(creations.length, 2);
  assert.equal(creations[1].reuseSetup, bound, 'Reset prepares over the bound Rig');
  let commands = methodsSince(mark);
  assertNoProvisioning(commands, 'Reset');
  // The HTTP reply and the event socket are separate connections: the reply
  // can land first (it does on Linux), so wait for the journal to arrive.
  await waitFor(() => setupPhasesSince(eventMark).some(({ phase }) => phase === 'reuse'));
  const resetPhases = setupPhasesSince(eventMark);
  const reuse = resetPhases.find(({ phase }) => phase === 'reuse');
  assert.ok(reuse, `Reset journals a reuse phase: ${JSON.stringify(resetPhases.map(({ phase }) => phase))}`);
  assert.equal(reuse.reused, true);
  assert.match(reuse.reason, /bound/u);
  assert.ok(resetPhases.some(({ phase }) => phase === 'clearTakes'), 'Reset clears takes by the recorded list');
  assert.equal(resetPhases.some(({ phase }) => phase === 'clearRig'), false, 'no 32-slot scan from Perform');
  assert.equal(resetPhases.some(({ phase }) => phase === 'provision'), false);
  const volumeRestore = commands.find(({ method, args }) => method === 'setParam' && /\/Volume$/u.test(args[0]));
  assert.ok(volumeRestore, 'Reset restores Song Volume');
  assert.equal(volumeRestore.args[1], 1);

  // Restart Song: same reuse, same restore.
  mark = messages.length;
  const restarted = await requestRuntime(record, { method: 'POST', route: '/performance/restart-song' });
  assert.equal(restarted.status, 202, JSON.stringify(restarted.body));
  assert.equal(creations.length, 3);
  assert.equal(creations[2].reuseSetup, bound, 'Restart Song prepares over the bound Rig');
  commands = methodsSince(mark);
  assertNoProvisioning(commands, 'Restart Song');
  assert.ok(commands.some(({ method, args }) => method === 'setParam' && /\/Volume$/u.test(args[0]) && args[1] === 1));

  // Start after a restart: the song preflight only. No refresh, no prepare.
  mark = messages.length;
  eventMark = events.length;
  const started = await requestRuntime(record, { method: 'POST', route: '/performance' });
  assert.equal(started.status, 202, JSON.stringify(started.body));
  assert.equal(creations.length, 3, 'Start does not prepare again');
  commands = methodsSince(mark);
  assertNoProvisioning(commands, 'Start');
  for (const method of ['findTracks', 'inspectTracks', 'inspectTrack']) {
    assert.equal(commands.some((command) => command.method === method), false, `Start makes no ${method} call`);
  }
  await waitFor(() => ['songPreflight', 'unfoldGroups'].every((wanted) => (
    setupPhasesSince(eventMark).some(({ phase }) => phase === wanted)
  )));
  assert.ok(setupPhasesSince(eventMark).some(({ phase, operation }) => phase === 'songPreflight' && operation === 'start'));
  // PFR: a fold made by hand between Reset and Start is undone by Start itself.
  assert.ok(commands.some((command) => command.method === 'unfoldGroupTracks'), 'Start unfolds group tracks');
  assert.ok(setupPhasesSince(eventMark).some(({ phase, operation }) => phase === 'unfoldGroups' && operation === 'start'));
  assert.equal((await requestRuntime(record, { method: 'POST', route: '/performance/stop' })).status, 202);

  // A plan change is a full rebuild.
  const edited = await requestRuntime(record, {
    method: 'POST',
    route: '/editor/command',
    body: { command: { type: 'renamePart', songId: 'song', partId: 'part', name: 'Opening' } },
  });
  assert.equal(edited.status, 200, JSON.stringify(edited.body));
  const rebuilt = await requestRuntime(record, { method: 'POST', route: '/preflight' });
  assert.equal(rebuilt.status, 200, JSON.stringify(rebuilt.body));
  assert.equal(creations.at(-1).reuseSetup, null, 'a changed plan rebuilds the Rig');
  const rebound = creations.at(-1).performance.fixedSetup;

  // A topology change (a renamed ARR- track) is a full rebuild too.
  const reusedAgain = await requestRuntime(record, { method: 'POST', route: '/performance/reset' });
  assert.equal(reusedAgain.status, 202, JSON.stringify(reusedAgain.body));
  assert.equal(creations.at(-1).reuseSetup, rebound, 'unchanged topology reuses');
  sourceTracks[1].name = 'ARR-A1-renamed';
  const afterRename = await requestRuntime(record, { method: 'POST', route: '/performance/reset' });
  assert.equal(afterRename.status, 202, JSON.stringify(afterRename.body));
  assert.equal(creations.at(-1).reuseSetup, null, 'a renamed ARR- track rebuilds the Rig');
});

// PF4 (the maintainer's ruling, 2026-09-08): a Ready-only sound check. Every prepared
// Source with a capture route opens so the performer can hear the instruments
// before Start; Start closes them first so the show begins from the plan's
// state; it is refused while the set moves - not a mid-show override.
// S2e: PF4's Sound Check becomes a Source selection — the HUD's monitor rail.
// One MIDI Source at most, any audio Sources; applied at Idle/Ready through
// the same gate write PF4 used; Start keeps it, Stop / Restart Set / Restart
// Song clear it; refused while the set moves until S2f routes it through the
// scheduler's MonitorController.
function monitorRailPlan() {
  const plan = createStarterShow();
  plan.songs[0].sources = [{
    alias: 'Guitar', type: 'audio', sourceBankId: 'source-audio-1', loops: ['Guitar A'],
  }, {
    alias: 'Keys', type: 'midi', sourceBankId: 'source-midi-1', loops: ['Keys A'], sound: 'Grand Piano',
  }];
  plan.songs[0].parts[0].actions = [{
    id: 'record-guitar', type: 'recordLoop', bar: 1, durationBars: 1,
    source: 'Guitar', loop: 'Guitar A',
  }, {
    id: 'play-guitar', type: 'playLoop', bar: 2, durationBars: 3,
    source: 'Guitar', loop: 'Guitar A',
  }];
  for (const entry of plan.rig.sourceBank) {
    Object.assign(entry, entry.type === 'midi'
      ? { captureInputRouting: 'All Ins', captureInputSubRouting: 'All Channels' }
      : { captureInputRouting: 'Ext. In', captureInputSubRouting: '1' });
  }
  return plan;
}

test('S2e: the monitor rail opens the chosen Source alone at Ready, survives Start, and Stop / Reset / Restart Song clear it', async (context) => {
  const plan = monitorRailPlan();
  const compiled = plan.songs.map((song) => compileSong(song, { schemaVersion: 2, rig: plan.rig }));
  const provisioning = buildRigProvisioningPlan(plan.rig, compiled, { printEnabled: true });
  // Every Source is routed and every MIDI Source carries an instrument, so
  // all ten are prepared and the rail can choose any of them.
  const sourceTracks = provisioning.tracks.map(({ expectedName, type, role }, index) => ({
    name: expectedName, type, index, deviceCount: role === 'Source' && type === 'midi' ? 1 : 0,
  }));
  const directory = await mkdtemp(path.join(tmpdir(), 'arranger-runtime-monitor-rail-'));
  const handoffFile = path.join(directory, 'server.json');
  const { handlers, Max, messages } = createMaxDouble({ sourceTracks });
  const runtime = await runRuntime({
    Max,
    handoffFile,
    serverPort: 0,
    installSignalHandlers: false,
    createPerformance: createPerformanceDouble,
  });
  context.after(() => runtime.stop());
  const record = await readValidatedHandoff(handoffFile);
  handlers.get('plan_blob')(...Buffer.from(serializePlan(plan), 'utf8'));
  handlers.get('bridge_ready')(BRIDGE_BUILD, 'tempo', 120);
  const gatesSince = (mark) => messages
    .slice(mark)
    .filter(([selector]) => selector === 'adapter_command')
    .map((message) => JSON.parse(decodeURIComponent(message[3])))
    .filter(({ method }) => method === 'setInputGate')
    .map(({ args }) => [args[0], args[1].enabled]);
  // Monitor focus (maintainer, 2026-09-18): the track the direct path selected for
  // a MIDI pick, so Push shows that instrument at Ready.
  const selectsSince = (mark) => messages
    .slice(mark)
    .filter(([selector]) => selector === 'adapter_command')
    .map((message) => JSON.parse(decodeURIComponent(message[3])))
    .filter(({ method }) => method === 'selectTrack')
    .map(({ args }) => args[0]);
  const monitor = (body) => requestRuntime(record, {
    method: 'POST', route: '/control', body: { control: 'monitor', ...body },
  });
  const hud = async () => (await requestRuntime(record, { route: '/state' })).body.state.hud;
  const openIds = (state) => state.monitor.sources.filter(({ open }) => open).map(({ id }) => id);

  // Unprepared: nothing to open, and the refusal says what to do.
  const unprepared = await monitor({ midi: 'source-midi-3', audio: [] });
  assert.equal(unprepared.status, 422, JSON.stringify(unprepared.body));
  assert.equal(unprepared.body.error, 'control.monitor_unprepared');

  const preflight = await requestRuntime(record, { method: 'POST', route: '/preflight' });
  assert.equal(preflight.status, 200, JSON.stringify(preflight.body));
  const ready = await hud();
  assert.equal(ready.soundCheck, undefined, 'PF4 field is gone');
  assert.deepEqual({ midi: ready.monitor.midi, audio: ready.monitor.audio }, { midi: null, audio: [] });
  assert.deepEqual(ready.monitor.sources.map(({ id }) => id), plan.rig.sourceBank.map(({ id }) => id));
  assert.deepEqual(ready.monitor.sources[4], {
    id: 'source-midi-1', track: 'ARR-S1-MIDI', type: 'midi', sound: 'Grand Piano', open: false, planned: false, routed: true,
  });
  assert.deepEqual(ready.monitor.sources[6], {
    id: 'source-midi-3', track: 'ARR-S3-MIDI', type: 'midi', sound: null, open: false, planned: false, routed: true,
  });
  assert.deepEqual(ready.monitor.sources[0], {
    id: 'source-audio-1', track: 'ARR-S1-Audio', type: 'audio', sound: null, open: false, planned: false, routed: true,
  });

  // The Done-when: MIDI 3 opens ARR-S3-MIDI alone; nothing else is written.
  let mark = messages.length;
  const midi3 = await monitor({ midi: 'source-midi-3', audio: [] });
  assert.equal(midi3.status, 202, JSON.stringify(midi3.body));
  assert.deepEqual(gatesSince(mark), [['ARR-S3-MIDI', true]]);
  assert.deepEqual(selectsSince(mark), ['ARR-S3-MIDI'], 'Push follows the pick at Ready');
  assert.deepEqual(midi3.body.result, { midi: 'source-midi-3', audio: [], tracks: ['ARR-S3-MIDI'] });
  let state = await hud();
  assert.equal(state.monitor.midi, 'source-midi-3');
  assert.deepEqual(openIds(state), ['source-midi-3']);

  // The radio moves and an audio toggle joins: only the changed gates are
  // written, in Source order.
  mark = messages.length;
  const moved = await monitor({ midi: 'source-midi-2', audio: ['source-audio-1'] });
  assert.equal(moved.status, 202, JSON.stringify(moved.body));
  assert.deepEqual(gatesSince(mark), [['ARR-S1-Audio', true], ['ARR-S2-MIDI', true], ['ARR-S3-MIDI', false]]);
  assert.deepEqual(selectsSince(mark), ['ARR-S2-MIDI'], 'the MIDI pick is selected, the audio toggle is not');
  state = await hud();
  assert.deepEqual(openIds(state), ['source-audio-1', 'source-midi-2']);
  assert.deepEqual({ midi: state.monitor.midi, audio: state.monitor.audio }, { midi: 'source-midi-2', audio: ['source-audio-1'] });

  // The same selection again writes no gate; the pick is selected again, so
  // a tap brings Push back to the Source after a selection made by hand.
  mark = messages.length;
  assert.equal((await monitor({ midi: 'source-midi-2', audio: ['source-audio-1'] })).status, 202);
  assert.deepEqual(gatesSince(mark), []);
  assert.deepEqual(selectsSince(mark), ['ARR-S2-MIDI']);

  // Refusals: a malformed selection, an unknown Source, an audio id in the
  // MIDI column — none reach the bridge.
  mark = messages.length;
  for (const [body, code] of [
    [{ midi: 3, audio: [] }, 'controller.monitor_selection'],
    [{ midi: 'source-midi-9', audio: [] }, 'control.monitor_source'],
    [{ midi: 'source-audio-1', audio: [] }, 'control.monitor_source'],
    [{ midi: null, audio: ['source-midi-1'] }, 'control.monitor_source'],
  ]) {
    const refused = await monitor(body);
    assert.equal(refused.status, 422, JSON.stringify(refused.body));
    assert.equal(refused.body.error, code, JSON.stringify(refused.body));
  }
  assert.deepEqual(gatesSince(mark), []);
  assert.deepEqual(openIds(await hud()), ['source-audio-1', 'source-midi-2'], 'a refusal changes nothing');

  // Start keeps the selection (the improv case) and closes nothing.
  mark = messages.length;
  const started = await requestRuntime(record, { method: 'POST', route: '/performance' });
  assert.equal(started.status, 202, JSON.stringify(started.body));
  assert.deepEqual(gatesSince(mark), [], 'Start no longer closes the monitor gates');
  state = await hud();
  assert.equal(state.performanceState, 'Running');
  assert.deepEqual(openIds(state), ['source-audio-1', 'source-midi-2']);

  // S2f: mid-show the selection goes through the show's own controller, not
  // this direct path (proved in the S2f test below).
  mark = messages.length;
  const running = await monitor({ midi: 'source-midi-3', audio: [] });
  assert.equal(running.status, 202, JSON.stringify(running.body));
  assert.deepEqual(gatesSince(mark), [], 'no direct gate write while the show runs');
  assert.deepEqual(selectsSince(mark), [], 'mid-show the show\'s engine focuses, not this path');
  assert.equal((await monitor({ midi: 'source-midi-2', audio: ['source-audio-1'] })).status, 202);

  // Stop clears it: the gates on record close (the show has already idled
  // every Source, so on real Live these read back unchanged).
  mark = messages.length;
  const stopped = await requestRuntime(record, { method: 'POST', route: '/performance/stop' });
  assert.equal(stopped.status, 202, JSON.stringify(stopped.body));
  assert.deepEqual(gatesSince(mark), [['ARR-S1-Audio', false], ['ARR-S2-MIDI', false]]);
  assert.deepEqual(selectsSince(mark), [], 'a cleared selection leaves Push where it is');
  state = await hud();
  assert.deepEqual({ midi: state.monitor.midi, audio: state.monitor.audio }, { midi: null, audio: [] });
  assert.deepEqual(openIds(state), []);

  // Selectable again after Stop; Restart Set clears it.
  assert.equal((await monitor({ midi: 'source-midi-1', audio: [] })).status, 202);
  mark = messages.length;
  const reset = await requestRuntime(record, { method: 'POST', route: '/performance/reset' });
  assert.equal(reset.status, 202, JSON.stringify(reset.body));
  assert.deepEqual(gatesSince(mark).slice(0, 1), [['ARR-S1-MIDI', false]]);
  assert.deepEqual(openIds(await hud()), []);

  // Restart Song clears it too.
  assert.equal((await monitor({ midi: null, audio: ['source-audio-2'] })).status, 202);
  mark = messages.length;
  const restartSong = await requestRuntime(record, { method: 'POST', route: '/performance/restart-song' });
  assert.equal(restartSong.status, 202, JSON.stringify(restartSong.body));
  assert.deepEqual(gatesSince(mark).slice(0, 1), [['ARR-S2-Audio', false]]);
  assert.deepEqual(openIds(await hud()), []);

  // Off by hand: the empty selection.
  assert.equal((await monitor({ midi: 'source-midi-4', audio: ['source-audio-3'] })).status, 202);
  mark = messages.length;
  const off = await monitor({ midi: null, audio: [] });
  assert.equal(off.status, 202, JSON.stringify(off.body));
  assert.deepEqual(gatesSince(mark), [['ARR-S3-Audio', false], ['ARR-S4-MIDI', false]]);
  assert.deepEqual(off.body.result, { midi: null, audio: [], tracks: [] });
});

// Take traces (the maintainer's rig walk, 2026-09-19): with traces on, the journal
// carries a lane snapshot around every transport operation, one line per
// bridge call with the beat it was sent and the beat it was answered, and a
// hudState frame only once per heartbeat. Off (the default here), none of it.
// Series CY1 (2026-09-22): traces are opt-in. The production entry is run
// with Max and the runtime replaced, so what it passes is all that is read.
test('the production entry turns take traces on only for ARRANGER_TAKE_TRACES=on', () => {
  const module = (source) => `data:text/javascript,${encodeURIComponent(source)}`;
  const entry = new URL('../device/src/server-runtime.mjs', import.meta.url).href;
  const script = `
    import { registerHooks } from 'node:module';
    registerHooks({
      resolve(specifier, context, next) {
        if (specifier === 'max-api') return { url: ${JSON.stringify(module('export const post = () => {};'))}, shortCircuit: true };
        if (specifier === './runtime-main.mjs') {
          return {
            url: ${JSON.stringify(module('export const runRuntime = (options) => { process.stdout.write(JSON.stringify({ takeTraces: options.takeTraces })); };'))},
            shortCircuit: true,
          };
        }
        return next(specifier, context);
      },
    });
    await import(${JSON.stringify(entry)});
  `;
  const takeTracesWith = (value) => {
    const env = { ...process.env };
    delete env.ARRANGER_TAKE_TRACES;
    if (value !== undefined) env.ARRANGER_TAKE_TRACES = value;
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8', env });
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout).takeTraces;
  };
  assert.equal(takeTracesWith(undefined), false, 'unset: off');
  assert.equal(takeTracesWith('on'), true);
  assert.equal(takeTracesWith('off'), false);
  assert.equal(takeTracesWith('1'), false, 'anything but on leaves them off');
});

// CY1 review (2026-09-22, decision 8): the meter measures production. With
// traces off the journal still carries one adapterCall line per bridge call,
// and a bar tick reads nothing.
test('traces off: bridge calls are journaled, no lane reads, no "take traces on"', async (context) => {
  const plan = monitorRailPlan();
  const compiled = plan.songs.map((song) => compileSong(song, { schemaVersion: 2, rig: plan.rig }));
  const provisioning = buildRigProvisioningPlan(plan.rig, compiled, { printEnabled: true });
  const sourceTracks = provisioning.tracks.map(({ expectedName, type, role }, index) => ({
    name: expectedName, type, index, deviceCount: role === 'Source' && type === 'midi' ? 1 : 0,
  }));
  const directory = await mkdtemp(path.join(tmpdir(), 'arranger-runtime-traces-off-'));
  const handoffFile = path.join(directory, 'server.json');
  const journalDirectory = path.join(directory, 'journal');
  const { handlers, Max } = createMaxDouble({ sourceTracks });
  const posts = [];
  Max.post = (...values) => posts.push(values.join(' '));
  const runtime = await runRuntime({
    Max,
    handoffFile,
    serverPort: 0,
    installSignalHandlers: false,
    journalDirectory,
    takeTraces: false,
    createPerformance: createPerformanceDouble,
  });
  context.after(() => runtime.stop());
  const record = await readValidatedHandoff(handoffFile);
  handlers.get('plan_blob')(...Buffer.from(serializePlan(plan), 'utf8'));
  handlers.get('bridge_ready')(BRIDGE_BUILD, 'tempo', 120);
  handlers.get('transport_tick')(2.5, Date.now());
  const preflight = await requestRuntime(record, { method: 'POST', route: '/preflight' });
  assert.equal(preflight.status, 200, JSON.stringify(preflight.body));
  const picked = await requestRuntime(record, {
    method: 'POST', route: '/control', body: { control: 'monitor', midi: 'source-midi-3', audio: [] },
  });
  assert.equal(picked.status, 202, JSON.stringify(picked.body));
  handlers.get('transport_tick')(4.5, Date.now());
  await new Promise((resolve) => setTimeout(resolve, 50));

  const journalFiles = (await readdir(journalDirectory)).filter((name) => name.endsWith('.jsonl'));
  assert.equal(journalFiles.length, 1, JSON.stringify(journalFiles));
  const lines = (await readFile(path.join(journalDirectory, journalFiles[0]), 'utf8'))
    .split('\n').filter(Boolean).map((line) => JSON.parse(line));
  assert.deepEqual(lines.filter(({ type }) => ['laneState', 'gateMeter'].includes(type)), [], 'no lane reads with traces off');
  const gate = lines.find(({ type, payload }) => type === 'adapterCall' && payload.method === 'setInputGate' && payload.args[0] === 'ARR-S3-MIDI');
  assert.ok(gate, JSON.stringify(lines.filter(({ type }) => type === 'adapterCall').map(({ payload }) => payload.method)));
  assert.ok(!posts.some((line) => /take traces on/u.test(line)), JSON.stringify(posts));
});

test('take traces: lane snapshots around operations, one line per bridge call, heartbeat-only hudState', async (context) => {
  const plan = monitorRailPlan();
  const compiled = plan.songs.map((song) => compileSong(song, { schemaVersion: 2, rig: plan.rig }));
  const provisioning = buildRigProvisioningPlan(plan.rig, compiled, { printEnabled: true });
  const sourceTracks = provisioning.tracks.map(({ expectedName, type, role }, index) => ({
    name: expectedName, type, index, deviceCount: role === 'Source' && type === 'midi' ? 1 : 0,
  }));
  const directory = await mkdtemp(path.join(tmpdir(), 'arranger-runtime-take-traces-'));
  const handoffFile = path.join(directory, 'server.json');
  const journalDirectory = path.join(directory, 'journal');
  const { handlers, Max } = createMaxDouble({ sourceTracks });
  const runtime = await runRuntime({
    Max,
    handoffFile,
    serverPort: 0,
    installSignalHandlers: false,
    journalDirectory,
    takeTraces: true,
    createPerformance: createPerformanceDouble,
  });
  context.after(() => runtime.stop());
  const record = await readValidatedHandoff(handoffFile);
  handlers.get('plan_blob')(...Buffer.from(serializePlan(plan), 'utf8'));
  handlers.get('bridge_ready')(BRIDGE_BUILD, 'tempo', 120);
  handlers.get('transport_tick')(2.5, Date.now());
  const preflight = await requestRuntime(record, { method: 'POST', route: '/preflight' });
  assert.equal(preflight.status, 200, JSON.stringify(preflight.body));
  const picked = await requestRuntime(record, {
    method: 'POST', route: '/control', body: { control: 'monitor', midi: 'source-midi-3', audio: [] },
  });
  assert.equal(picked.status, 202, JSON.stringify(picked.body));
  handlers.get('transport_tick')(4.5, Date.now());
  await new Promise((resolve) => setTimeout(resolve, 50));

  const journalFiles = (await readdir(journalDirectory)).filter((name) => name.endsWith('.jsonl'));
  assert.equal(journalFiles.length, 1, JSON.stringify(journalFiles));
  const lines = (await readFile(path.join(journalDirectory, journalFiles[0]), 'utf8'))
    .split('\n').filter(Boolean).map((line) => JSON.parse(line));
  const snapshots = lines.filter(({ type }) => type === 'laneState');
  assert.ok(snapshots.some(({ payload }) => payload.reason === 'before Preflight'), JSON.stringify(snapshots.map(({ payload }) => payload.reason)));
  assert.ok(snapshots.some(({ payload }) => payload.reason === 'after Preflight'));
  assert.ok(snapshots.some(({ payload }) => payload.reason === 'bar'), 'a bar line a quarter beat in reads the lanes');
  for (const { payload } of snapshots) {
    assert.ok(Array.isArray(payload.slots), 'slots are a list even with nothing prepared');
    assert.ok(Array.isArray(payload.holds));
  }
  const calls = lines.filter(({ type }) => type === 'adapterCall');
  const gate = calls.find(({ payload }) => payload.method === 'setInputGate' && payload.args[0] === 'ARR-S3-MIDI');
  assert.ok(gate, JSON.stringify(calls.map(({ payload }) => payload.method)));
  assert.deepEqual(gate.payload.args, ['ARR-S3-MIDI', { enabled: true }]);
  assert.equal(gate.payload.ok, true);
  assert.equal(typeof gate.payload.sentBeat, 'number');
  assert.equal(typeof gate.payload.ms, 'number');
  assert.equal(typeof gate.beat, 'number');
  const select = calls.find(({ payload }) => payload.method === 'selectTrack');
  assert.deepEqual(select?.payload.args, ['ARR-S3-MIDI'], 'the focus move is a call line too');
  assert.equal(calls.some(({ payload }) => ['getLaunchDiagnostics', 'getTransport'].includes(payload.method)), false, 'the tracer\'s own reads are quiet');
  const frames = lines.filter(({ type }) => type === 'hudState');
  assert.ok(frames.length <= 2, `hudState frames journaled once per heartbeat, got ${frames.length}`);
});

// The maintainer at the rig (2026-09-09): provisioning mutes every Source and the
// transition keeps the unused ones muted, so a rail pick at Ready opened the
// input (read back fine) and sounded nothing. The direct path unmutes a
// Source it opens and restores the provisioning plan's mute when it closes
// it — one read-back each, in Source order, only for the tracks that change.
test('S2f mute: at Ready the rail unmutes the Source it opens and re-mutes it on OFF; Stop\'s clear re-mutes what it closes', async (context) => {
  const plan = monitorRailPlan();
  const compiled = plan.songs.map((song) => compileSong(song, { schemaVersion: 2, rig: plan.rig }));
  const provisioning = buildRigProvisioningPlan(plan.rig, compiled, { printEnabled: true });
  const sourceTracks = provisioning.tracks.map(({ expectedName, type, role }, index) => ({
    name: expectedName, type, index, deviceCount: role === 'Source' && type === 'midi' ? 1 : 0,
  }));
  const directory = await mkdtemp(path.join(tmpdir(), 'arranger-runtime-monitor-mute-'));
  const handoffFile = path.join(directory, 'server.json');
  const { handlers, Max, messages } = createMaxDouble({ sourceTracks });
  const runtime = await runRuntime({
    Max,
    handoffFile,
    serverPort: 0,
    installSignalHandlers: false,
    createPerformance: createPerformanceDouble,
  });
  context.after(() => runtime.stop());
  const record = await readValidatedHandoff(handoffFile);
  handlers.get('plan_blob')(...Buffer.from(serializePlan(plan), 'utf8'));
  handlers.get('bridge_ready')(BRIDGE_BUILD, 'tempo', 120);
  const sourceWritesSince = (mark) => messages
    .slice(mark)
    .filter(([selector]) => selector === 'adapter_command')
    .map((message) => JSON.parse(decodeURIComponent(message[3])))
    .filter(({ method }) => method === 'setInputGate' || method === 'configureTrack')
    .map(({ method, args }) => (method === 'setInputGate'
      ? ['gate', args[0], args[1].enabled]
      : ['mute', args[0], args[1].muted]));
  const monitor = (body) => requestRuntime(record, {
    method: 'POST', route: '/control', body: { control: 'monitor', ...body },
  });

  assert.equal((await requestRuntime(record, { method: 'POST', route: '/preflight' })).status, 200);
  assert.equal(provisioning.tracks.find(({ expectedName }) => expectedName === 'ARR-S3-MIDI').muted, true, 'provisioned muted');

  // The pick: the gate opens and the track is unmuted, each read back.
  let mark = messages.length;
  const picked = await monitor({ midi: 'source-midi-3', audio: [] });
  assert.equal(picked.status, 202, JSON.stringify(picked.body));
  assert.deepEqual(sourceWritesSince(mark), [['gate', 'ARR-S3-MIDI', true], ['mute', 'ARR-S3-MIDI', false]]);

  // The same selection writes nothing.
  mark = messages.length;
  assert.equal((await monitor({ midi: 'source-midi-3', audio: [] })).status, 202);
  assert.deepEqual(sourceWritesSince(mark), []);

  // The radio moves: the Source it leaves is closed and re-muted, the one it
  // enters opened and unmuted, in Source order.
  mark = messages.length;
  const moved = await monitor({ midi: 'source-midi-2', audio: ['source-audio-1'] });
  assert.equal(moved.status, 202, JSON.stringify(moved.body));
  assert.deepEqual(sourceWritesSince(mark), [
    ['gate', 'ARR-S1-Audio', true], ['mute', 'ARR-S1-Audio', false],
    ['gate', 'ARR-S2-MIDI', true], ['mute', 'ARR-S2-MIDI', false],
    ['gate', 'ARR-S3-MIDI', false], ['mute', 'ARR-S3-MIDI', true],
  ]);

  // OFF: back to the provisioning plan's mute.
  mark = messages.length;
  const off = await monitor({ midi: null, audio: [] });
  assert.equal(off.status, 202, JSON.stringify(off.body));
  assert.deepEqual(sourceWritesSince(mark), [
    ['gate', 'ARR-S1-Audio', false], ['mute', 'ARR-S1-Audio', true],
    ['gate', 'ARR-S2-MIDI', false], ['mute', 'ARR-S2-MIDI', true],
  ]);

  // Start keeps the selection; Stop's clear closes and re-mutes what it
  // opened (on real Live the show's finish has already idled every Source,
  // so these read back unchanged).
  assert.equal((await monitor({ midi: 'source-midi-4', audio: [] })).status, 202);
  mark = messages.length;
  assert.equal((await requestRuntime(record, { method: 'POST', route: '/performance' })).status, 202);
  assert.deepEqual(sourceWritesSince(mark), [], 'Start writes no Source');
  mark = messages.length;
  const stopped = await requestRuntime(record, { method: 'POST', route: '/performance/stop' });
  assert.equal(stopped.status, 202, JSON.stringify(stopped.body));
  assert.deepEqual(sourceWritesSince(mark), [['gate', 'ARR-S4-MIDI', false], ['mute', 'ARR-S4-MIDI', true]]);
});

// PF7: the runtime opens the patcher's transport gate when it is up and
// closes it before it goes away; a Push press toggles the sound check. S2e:
// the button keeps its id and name (the patcher waits for S2g) and now means
// "every audio Source on, MIDI 1 on" / "all off" on the monitor rail.
test('PF7: runtime_ready brackets the runtime, and the Push verb toggles Sound Check', async (context) => {
  const plan = monitorRailPlan();
  const compiled = plan.songs.map((song) => compileSong(song, { schemaVersion: 2, rig: plan.rig }));
  const provisioning = buildRigProvisioningPlan(plan.rig, compiled, { printEnabled: true });
  const sourceTracks = provisioning.tracks.map(({ expectedName, type, role }, index) => ({
    name: expectedName, type, index, deviceCount: role === 'Source' && type === 'midi' ? 1 : 0,
  }));
  const directory = await mkdtemp(path.join(tmpdir(), 'arranger-runtime-ready-'));
  const handoffFile = path.join(directory, 'server.json');
  const { handlers, Max, messages } = createMaxDouble({ sourceTracks });
  const runtime = await runRuntime({
    Max,
    handoffFile,
    serverPort: 0,
    installSignalHandlers: false,
    createPerformance: createPerformanceDouble,
  });
  // A failed assertion must not leave the server holding the process open.
  let stoppedByTest = false;
  context.after(() => (stoppedByTest ? undefined : runtime.stop()));
  const outlets = () => messages.filter(([selector]) => selector === 'runtime_ready').map((message) => message.slice(1));
  assert.deepEqual(outlets(), [[1]], 'the gate opens once the server is up');
  const record = await readValidatedHandoff(handoffFile);
  handlers.get('plan_blob')(...Buffer.from(serializePlan(plan), 'utf8'));
  handlers.get('bridge_ready')(BRIDGE_BUILD, 'tempo', 120);
  const preflight = await requestRuntime(record, { method: 'POST', route: '/preflight' });
  assert.equal(preflight.status, 200, JSON.stringify(preflight.body));

  const gatesSince = (mark) => messages
    .slice(mark)
    .filter(([selector]) => selector === 'adapter_command')
    .map((message) => JSON.parse(decodeURIComponent(message[3])))
    .filter(({ method }) => method === 'setInputGate')
    .map(({ args }) => [args[0], args[1].enabled]);
  const monitorState = async () => {
    const { monitor } = (await requestRuntime(record, { route: '/state' })).body.state.hud;
    return { midi: monitor.midi, audio: monitor.audio };
  };
  let mark = messages.length;
  const on = await handlers.get('controller')('soundcheck');
  assert.equal(on.performed, true, JSON.stringify(on));
  assert.deepEqual(gatesSince(mark), [
    ['ARR-S1-Audio', true], ['ARR-S2-Audio', true], ['ARR-S3-Audio', true], ['ARR-S4-Audio', true],
    ['ARR-S1-MIDI', true],
  ]);
  assert.deepEqual(await monitorState(), {
    midi: 'source-midi-1',
    audio: ['source-audio-1', 'source-audio-2', 'source-audio-3', 'source-audio-4'],
  });
  mark = messages.length;
  const off = await handlers.get('controller')('soundcheck');
  assert.equal(off.performed, true, JSON.stringify(off));
  assert.deepEqual(gatesSince(mark), [
    ['ARR-S1-Audio', false], ['ARR-S2-Audio', false], ['ARR-S3-Audio', false], ['ARR-S4-Audio', false],
    ['ARR-S1-MIDI', false],
  ]);
  assert.deepEqual(await monitorState(), { midi: null, audio: [] });
  // A partial rail selection counts as "on": the next press turns everything off.
  const partial = await requestRuntime(record, {
    method: 'POST', route: '/control', body: { control: 'monitor', midi: 'source-midi-2', audio: [] },
  });
  assert.equal(partial.status, 202, JSON.stringify(partial.body));
  const cleared = await handlers.get('controller')('soundcheck');
  assert.equal(cleared.performed, true, JSON.stringify(cleared));
  assert.deepEqual(await monitorState(), { midi: null, audio: [] });

  await handlers.get('stop_arranger')?.();
  stoppedByTest = true;
  await runtime.stop();
  assert.deepEqual(outlets().at(-1), [0], 'the gate closes before the script goes away');
});

// S2f (maintainer, 2026-09-09: "policy yes"): the rail serves the show too. While
// a Song is Running, Paused or Holding the selection is handed to the
// ShowEngine's performer overlay (its own MonitorController, so writes
// serialize per bank with planned and capture writes); Start hands the
// rail's selection to the show before it plays; Restart Song clears through
// the show while it moves; Transitioning is refused; the HUD marks the banks
// the show holds open as planned; the journal records `monitor.performer`.
test('S2f: mid-show the rail goes through the show — Running, Paused, Holding; Transitioning refused; planned cells and the journal', async (context) => {
  const plan = monitorRailPlan();
  const compiled = plan.songs.map((song) => compileSong(song, { schemaVersion: 2, rig: plan.rig }));
  const provisioning = buildRigProvisioningPlan(plan.rig, compiled, { printEnabled: true });
  const sourceTracks = provisioning.tracks.map(({ expectedName, type, role }, index) => ({
    name: expectedName, type, index, deviceCount: role === 'Source' && type === 'midi' ? 1 : 0,
  }));
  const directory = await mkdtemp(path.join(tmpdir(), 'arranger-runtime-monitor-show-'));
  const handoffFile = path.join(directory, 'server.json');
  const journalDirectory = path.join(directory, 'journal');
  const { handlers, Max, messages } = createMaxDouble({ sourceTracks });
  let performance;
  const runtime = await runRuntime({
    Max,
    handoffFile,
    serverPort: 0,
    installSignalHandlers: false,
    journalDirectory,
    createPerformance: async (options) => {
      performance = await createPerformanceDouble(options);
      return performance;
    },
  });
  context.after(() => runtime.stop());
  const record = await readValidatedHandoff(handoffFile);
  handlers.get('plan_blob')(...Buffer.from(serializePlan(plan), 'utf8'));
  handlers.get('bridge_ready')(BRIDGE_BUILD, 'tempo', 120);
  const gatesSince = (mark) => messages
    .slice(mark)
    .filter(([selector]) => selector === 'adapter_command')
    .map((message) => JSON.parse(decodeURIComponent(message[3])))
    .filter(({ method }) => method === 'setInputGate')
    .map(({ args }) => [args[0], args[1].enabled]);
  const monitor = (body) => requestRuntime(record, {
    method: 'POST', route: '/control', body: { control: 'monitor', ...body },
  });
  const hud = async () => (await requestRuntime(record, { route: '/state' })).body.state.hud;
  const cell = (state, id) => state.monitor.sources.find((source) => source.id === id);

  assert.equal((await requestRuntime(record, { method: 'POST', route: '/preflight' })).status, 200);
  // Ready: the direct path, as S2e left it; every cell carries `planned: false`.
  assert.equal((await monitor({ midi: 'source-midi-3', audio: [] })).status, 202);
  let state = await hud();
  assert.deepEqual(cell(state, 'source-midi-3'), {
    id: 'source-midi-3', track: 'ARR-S3-MIDI', type: 'midi', sound: null, open: true, planned: false, routed: true,
  });

  // Start hands the rail's selection to the show before it plays.
  const started = await requestRuntime(record, { method: 'POST', route: '/performance' });
  assert.equal(started.status, 202, JSON.stringify(started.body));
  assert.deepEqual(performance.log, [['select', { midi: 'source-midi-3', audio: [] }], ['start']]);

  // Running: the selection goes to the show, never the direct gate write;
  // the show's planned banks render lit-but-locked, the overlay's own pressed.
  performance.plannedBanks = ['source-midi-1'];
  let mark = messages.length;
  const running = await monitor({ midi: 'source-midi-2', audio: ['source-audio-1'] });
  assert.equal(running.status, 202, JSON.stringify(running.body));
  assert.deepEqual(gatesSince(mark), []);
  assert.deepEqual(performance.log.at(-1), ['select', { midi: 'source-midi-2', audio: ['source-audio-1'] }]);
  assert.deepEqual(running.body.result, {
    midi: 'source-midi-2', audio: ['source-audio-1'], tracks: ['ARR-S1-Audio', 'ARR-S2-MIDI'],
  });
  state = await hud();
  assert.equal(state.performanceState, 'Running');
  assert.deepEqual({ midi: state.monitor.midi, audio: state.monitor.audio }, { midi: 'source-midi-2', audio: ['source-audio-1'] });
  assert.deepEqual(cell(state, 'source-midi-1'), {
    id: 'source-midi-1', track: 'ARR-S1-MIDI', type: 'midi', sound: 'Grand Piano', open: false, planned: true, routed: true,
  });
  assert.deepEqual(cell(state, 'source-midi-2'), {
    id: 'source-midi-2', track: 'ARR-S2-MIDI', type: 'midi', sound: null, open: true, planned: false, routed: true,
  });
  assert.equal(cell(state, 'source-audio-1').open, true);

  // Refusals still never reach the show.
  const calls = performance.log.length;
  const refused = await monitor({ midi: 'source-audio-1', audio: [] });
  assert.equal(refused.status, 422);
  assert.equal(refused.body.error, 'control.monitor_source');
  assert.equal(performance.log.length, calls);

  // Paused and Holding serve the rail the same way.
  assert.equal((await requestRuntime(record, { method: 'POST', route: '/performance/toggle' })).status, 202);
  assert.equal((await hud()).performanceState, 'Paused');
  const paused = await monitor({ midi: null, audio: ['source-audio-2'] });
  assert.equal(paused.status, 202, JSON.stringify(paused.body));
  assert.deepEqual(performance.log.at(-1), ['select', { midi: null, audio: ['source-audio-2'] }]);
  assert.equal((await requestRuntime(record, { method: 'POST', route: '/performance/toggle' })).status, 202);
  performance.state = 'Holding';
  const holding = await monitor({ midi: 'source-midi-4', audio: [] });
  assert.equal(holding.status, 202, JSON.stringify(holding.body));
  assert.deepEqual(performance.log.at(-1), ['select', { midi: 'source-midi-4', audio: [] }]);

  // Transitioning: the Song change owns the gates for the moment.
  performance.state = 'Transitioning';
  mark = messages.length;
  const transitioning = await monitor({ midi: 'source-midi-5', audio: [] });
  assert.equal(transitioning.status, 422, JSON.stringify(transitioning.body));
  assert.equal(transitioning.body.error, 'control.monitor_state');
  assert.deepEqual(gatesSince(mark), []);
  assert.equal(performance.log.at(-1)[1].midi, 'source-midi-4', 'the show was not asked');
  performance.state = 'Running';

  // The journal carries every performer selection with its selection.
  const journalFiles = (await readdir(journalDirectory)).filter((name) => name.endsWith('.jsonl'));
  assert.equal(journalFiles.length, 1, JSON.stringify(journalFiles));
  const journal = (await readFile(path.join(journalDirectory, journalFiles[0]), 'utf8'))
    .split('\n').filter(Boolean).map((line) => JSON.parse(line))
    .filter(({ type }) => type === 'monitor.performer');
  assert.deepEqual(journal.map(({ payload }) => [payload.midi, payload.audio, payload.performanceState]), [
    ['source-midi-3', [], 'Ready'],
    ['source-midi-2', ['source-audio-1'], 'Running'],
    [null, ['source-audio-2'], 'Paused'],
    ['source-midi-4', [], 'Holding'],
  ]);

  // Restart Song while the show moves: the clear goes through the show,
  // before the stop, and no direct gate write follows.
  mark = messages.length;
  const moving = performance;
  const restartSong = await requestRuntime(record, { method: 'POST', route: '/performance/restart-song' });
  assert.equal(restartSong.status, 202, JSON.stringify(restartSong.body));
  assert.deepEqual(moving.log.slice(-2), [['select', { midi: null, audio: [] }], ['stop']]);
  assert.deepEqual(gatesSince(mark), []);
  state = await hud();
  assert.deepEqual({ midi: state.monitor.midi, audio: state.monitor.audio }, { midi: null, audio: [] });
  assert.equal(state.monitor.sources.every(({ planned, open }) => !planned && !open), true);
});

// S2g: Push's Monitor encoder (a live.menu: Off, MIDI 1 … MIDI 6) arrives as
// `controller_monitor <index>`; index 0 is Off and k is the k-th MIDI Source
// of the Set in profile order, the audio column riding along unchanged. Every
// path that changes the selection — rail, Push button, Push menu, Start's
// hand-off, the Stop / Restart Set / Restart Song clears — reflects the menu
// index back as `monitor_menu <index>` (the patcher turns it into `set`, which
// moves a live.menu without output), and a refusal or an echo of the current
// index reflects it too, so the Push display always agrees with the rail.
test('S2g: the Push Monitor menu selects MIDI Sources by index and every selection path reflects the index back', async (context) => {
  const plan = monitorRailPlan();
  const compiled = plan.songs.map((song) => compileSong(song, { schemaVersion: 2, rig: plan.rig }));
  const provisioning = buildRigProvisioningPlan(plan.rig, compiled, { printEnabled: true });
  const sourceTracks = provisioning.tracks.map(({ expectedName, type, role }, index) => ({
    name: expectedName, type, index, deviceCount: role === 'Source' && type === 'midi' ? 1 : 0,
  }));
  const directory = await mkdtemp(path.join(tmpdir(), 'arranger-runtime-monitor-menu-'));
  const handoffFile = path.join(directory, 'server.json');
  const { handlers, Max, messages } = createMaxDouble({ sourceTracks });
  let performance;
  const runtime = await runRuntime({
    Max,
    handoffFile,
    serverPort: 0,
    installSignalHandlers: false,
    createPerformance: async (options) => {
      performance = await createPerformanceDouble(options);
      return performance;
    },
  });
  context.after(() => runtime.stop());
  const reflected = (mark) => messages.slice(mark)
    .filter(([selector]) => selector === 'monitor_menu')
    .map((message) => message.slice(1));
  // Boot: the runtime starts at Off and says so, whatever value the Set restored
  // into the parameter, so the display agrees with the rail from the first frame.
  assert.deepEqual(reflected(0), [[0]]);
  const record = await readValidatedHandoff(handoffFile);
  handlers.get('plan_blob')(...Buffer.from(serializePlan(plan), 'utf8'));
  handlers.get('bridge_ready')(BRIDGE_BUILD, 'tempo', 120);
  const gatesSince = (mark) => messages
    .slice(mark)
    .filter(([selector]) => selector === 'adapter_command')
    .map((message) => JSON.parse(decodeURIComponent(message[3])))
    .filter(({ method }) => method === 'setInputGate')
    .map(({ args }) => [args[0], args[1].enabled]);
  const monitorState = async () => {
    const { monitor } = (await requestRuntime(record, { route: '/state' })).body.state.hud;
    return { midi: monitor.midi, audio: monitor.audio };
  };
  const menu = (index) => handlers.get('controller_monitor')(index);

  // Unprepared: refused, and the display snaps back to the real state (Off).
  let mark = messages.length;
  const unprepared = await menu(3);
  assert.equal(unprepared.performed, false);
  assert.equal(unprepared.code, 'control.monitor_unprepared', JSON.stringify(unprepared));
  assert.deepEqual(reflected(mark), [[0]]);

  assert.equal((await requestRuntime(record, { method: 'POST', route: '/preflight' })).status, 200);

  // The Push menu: index 3 is the third MIDI Source, opened alone.
  mark = messages.length;
  const midi3 = await menu(3);
  assert.equal(midi3.performed, true, JSON.stringify(midi3));
  assert.deepEqual(midi3.result, { midi: 'source-midi-3', audio: [], tracks: ['ARR-S3-MIDI'] });
  assert.deepEqual(gatesSince(mark), [['ARR-S3-MIDI', true]]);
  assert.deepEqual(await monitorState(), { midi: 'source-midi-3', audio: [] });
  assert.deepEqual(reflected(mark), [[3]]);

  // An echo of the current index is a no-op: nothing written, nothing dispatched.
  mark = messages.length;
  const echo = await menu('3');
  assert.equal(echo.performed, true, JSON.stringify(echo));
  assert.equal(echo.unchanged, true);
  assert.deepEqual(gatesSince(mark), []);
  assert.deepEqual(reflected(mark), [[3]]);

  // The rail: a selection with an audio Source reflects its MIDI index.
  mark = messages.length;
  const rail = await requestRuntime(record, {
    method: 'POST', route: '/control', body: { control: 'monitor', midi: 'source-midi-2', audio: ['source-audio-1'] },
  });
  assert.equal(rail.status, 202, JSON.stringify(rail.body));
  assert.deepEqual(reflected(mark), [[2]]);

  // The Push menu keeps the audio column as it moves the MIDI one, and Off clears only MIDI.
  mark = messages.length;
  assert.equal((await menu(5)).performed, true);
  assert.deepEqual(await monitorState(), { midi: 'source-midi-5', audio: ['source-audio-1'] });
  assert.deepEqual(gatesSince(mark), [['ARR-S2-MIDI', false], ['ARR-S5-MIDI', true]]);
  assert.deepEqual(reflected(mark), [[5]]);
  mark = messages.length;
  assert.equal((await menu(0)).performed, true);
  assert.deepEqual(await monitorState(), { midi: null, audio: ['source-audio-1'] });
  assert.deepEqual(gatesSince(mark), [['ARR-S5-MIDI', false]]);
  assert.deepEqual(reflected(mark), [[0]]);

  // An index the Set has no MIDI Source for is refused and the display snaps back.
  mark = messages.length;
  const bad = await menu(9);
  assert.equal(bad.performed, false);
  assert.equal(bad.code, 'controller.monitor_menu_index', JSON.stringify(bad));
  assert.deepEqual(gatesSince(mark), []);
  assert.deepEqual(await monitorState(), { midi: null, audio: ['source-audio-1'] });
  assert.deepEqual(reflected(mark), [[0]]);

  // The Push button: Sound Check off (a partial selection counts as on), then on.
  mark = messages.length;
  assert.equal((await handlers.get('controller')('soundcheck')).performed, true);
  assert.deepEqual(await monitorState(), { midi: null, audio: [] });
  assert.deepEqual(reflected(mark), [[0]]);
  mark = messages.length;
  assert.equal((await handlers.get('controller')('soundcheck')).performed, true);
  assert.equal((await monitorState()).midi, 'source-midi-1');
  assert.deepEqual(reflected(mark), [[1]]);

  // Start keeps the selection and hands it to the show; the index is restated.
  mark = messages.length;
  const started = await requestRuntime(record, { method: 'POST', route: '/performance' });
  assert.equal(started.status, 202, JSON.stringify(started.body));
  assert.deepEqual(performance.log.at(-2), ['select', {
    midi: 'source-midi-1', audio: ['source-audio-1', 'source-audio-2', 'source-audio-3', 'source-audio-4'],
  }]);
  assert.deepEqual(reflected(mark), [[1]]);

  // Running: the Push menu goes through the show, audio kept, index reflected.
  mark = messages.length;
  assert.equal((await menu(4)).performed, true);
  assert.deepEqual(performance.log.at(-1), ['select', {
    midi: 'source-midi-4', audio: ['source-audio-1', 'source-audio-2', 'source-audio-3', 'source-audio-4'],
  }]);
  assert.deepEqual(gatesSince(mark), []);
  assert.deepEqual(reflected(mark), [[4]]);

  // Stop, Restart Set and Restart Song clear the selection and say Off.
  mark = messages.length;
  assert.equal((await requestRuntime(record, { method: 'POST', route: '/performance/stop' })).status, 202);
  assert.deepEqual(await monitorState(), { midi: null, audio: [] });
  assert.deepEqual(reflected(mark), [[0]]);
  assert.equal((await menu(2)).performed, true);
  mark = messages.length;
  assert.equal((await requestRuntime(record, { method: 'POST', route: '/performance/reset' })).status, 202);
  assert.deepEqual(await monitorState(), { midi: null, audio: [] });
  assert.deepEqual(reflected(mark), [[0]]);
  assert.equal((await menu(6)).performed, true);
  mark = messages.length;
  assert.equal((await requestRuntime(record, { method: 'POST', route: '/performance/restart-song' })).status, 202);
  assert.deepEqual(await monitorState(), { midi: null, audio: [] });
  assert.deepEqual(reflected(mark), [[0]]);
});

test('a failed runtime refresh returns the actionable error with partial setup metrics', async (context) => {
  const directory = await mkdtemp(path.join(tmpdir(), 'arranger-runtime-setup-failure-'));
  const handoffFile = path.join(directory, 'server.json');
  const { handlers, Max } = createMaxDouble({
    findTracksFailure: {
      code: 'source.scan_failed',
      message: 'Prepared Source scan failed',
      details: { phase: 'findTracks' },
    },
  });
  const runtime = await runRuntime({
    Max, handoffFile, serverPort: 0, installSignalHandlers: false,
  });
  context.after(() => runtime.stop());
  const record = await readValidatedHandoff(handoffFile);
  handlers.get('plan_blob')(0);
  handlers.get('bridge_ready')(BRIDGE_BUILD, 'tempo', 120);

  const response = await requestRuntime(record, { method: 'POST', route: '/preflight' });
  assert.equal(response.status, 422);
  assert.equal(response.body.error, 'source.scan_failed');
  assert.equal(response.body.details.phase, 'findTracks');
  assert.ok(response.body.details.setupMetrics.activationMs >= 0);
  assert.ok(response.body.details.setupMetrics.phases.sourceRefresh >= 0);
  const state = (await requestRuntime(record, { route: '/state' })).body.state;
  assert.equal(state.preflight.status, 'failed');
  assert.equal(state.setup.status, 'failed');
  assert.equal(state.performance.error.code, 'source.scan_failed');
});

test('F8a preparation publishes the compiled songMap into hudState and once onto the event stream', async (context) => {
  const directory = await mkdtemp(path.join(tmpdir(), 'arranger-runtime-song-map-'));
  const handoffFile = path.join(directory, 'server.json');
  const { handlers, Max } = createMaxDouble();
  const runtime = await runRuntime({
    Max,
    handoffFile,
    serverPort: 0,
    installSignalHandlers: false,
    createPerformance: async (options) => {
      const performance = await createPerformanceDouble(options);
      const song = options.show.songs[options.startSongIndex ?? 0];
      const compiled = compileSong(song, { schemaVersion: 2, rig: options.show.rig });
      performance.cache = { current: { songId: song.id, compiled } };
      performance.start = async function start() {
        this.state = 'Running';
        this.currentEngine = {
          state: 'Running',
          currentPartIndex: 0,
          compiled,
          scheduler: { partStartBeat: () => 4, barBeats: 4 },
          stopTransportTicks() {},
        };
        return this.state;
      };
      return performance;
    },
  });
  context.after(() => runtime.stop());
  const record = await readValidatedHandoff(handoffFile);
  handlers.get('plan_blob')(0);
  handlers.get('bridge_ready')(BRIDGE_BUILD, 'tempo', 120);

  const events = [];
  const websocket = new WebSocket(
    `ws://${record.host}:${record.port}/events`,
    ['arranger-v1', `auth.${record.token}`],
    { origin: record.origin },
  );
  websocket.on('message', (data) => events.push(JSON.parse(String(data))));
  await new Promise((resolve, reject) => {
    websocket.once('open', resolve);
    websocket.once('error', reject);
  });
  context.after(() => websocket.close());

  const before = (await requestRuntime(record, { route: '/state' })).body.state;
  assert.equal(before.hud.songMap, null);

  assert.equal((await requestRuntime(record, { method: 'POST', route: '/preflight' })).status, 200);
  const state = (await requestRuntime(record, { route: '/state' })).body.state;
  const songMap = state.hud.songMap;
  assert.equal(songMap.songId, 'song-1');
  assert.equal(songMap.totalBars, 4);
  assert.equal(songMap.barBeats, 4);
  assert.deepEqual(songMap.timeSig, { num: 4, den: 4 });
  assert.deepEqual(songMap.parts, [
    { id: 'song-1-part-1', name: 'Part 1', occurrence: 1, bars: 4, startBar: 1 },
  ]);
  assert.deepEqual(songMap.markers, []);

  assert.equal((await requestRuntime(record, { method: 'POST', route: '/preflight' })).status, 200);
  await waitFor(() => events.some(({ type }) => type === 'songMap'));
  const songMapEvents = events.filter(({ type }) => type === 'songMap');
  assert.equal(songMapEvents.length, 1, 'songMap publishes once per prepared song');
  assert.deepEqual(songMapEvents[0].songMap, songMap);
  assert.ok(
    events.some(({ type, state: published }) => (
      type === 'hudState' && published?.songMap?.songId === 'song-1'
    )),
    'hudState snapshots carry the songMap',
  );

  // Starting exposes the interpolated-clock anchors: the compiled part index
  // and its absolute start beat.
  assert.equal((await requestRuntime(record, { method: 'POST', route: '/performance' })).status, 202);
  const running = (await requestRuntime(record, { route: '/state' })).body.state;
  assert.equal(running.hud.part.index, 0);
  assert.equal(running.hud.part.startBeat, 4);
  assert.equal(running.hud.songMap.songId, 'song-1');
});

test('editing refresh adopts a changed Live Source input and reports missing prepared tracks', async (context) => {
  const directory = await mkdtemp(path.join(tmpdir(), 'arranger-runtime-source-refresh-'));
  const handoffFile = path.join(directory, 'server.json');
  const sourceTracks = [{
    name: 'ARR-S1-Audio', type: 'audio', index: 0,
    inputRouting: 'A-Reverb', inputSubRouting: 'Post Mixer', outputRouting: 'ARR-Bus',
    availableInputRoutings: ['No Input', 'A-Reverb'],
    availableInputSubRoutings: ['Pre FX', 'Post FX', 'Post Mixer'], deviceCount: 0,
    monitoringState: 'in', muted: true, armed: false, canBeArmed: true, isFrozen: false,
  }];
  const { handlers, Max, messages } = createMaxDouble({ sourceTracks });
  const runtime = await runRuntime({
    Max, handoffFile, serverPort: 0, installSignalHandlers: false,
  });
  context.after(() => runtime.stop());
  const record = await readValidatedHandoff(handoffFile);
  // 2026-09-20: use declares a Source and nothing else does, so this test's
  // readiness ladder needs a Song that actually uses the two Sources it
  // drives. On the starter (`plan_blob(0)`) every status would now read
  // `empty` and the ladder would assert nothing.
  const usingPlan = createStarterShow();
  usingPlan.songs[0].sources = [
    { alias: 'Guitar', type: 'audio', sourceBankId: 'source-audio-1', loops: ['Guitar A'] },
    { alias: 'Synth', type: 'midi', sourceBankId: 'source-midi-1', loops: ['Synth A'] },
  ];
  usingPlan.songs[0].parts[0].actions = [{
    id: 'record-guitar', type: 'recordLoop', bar: 1, durationBars: 1, source: 'Guitar', loop: 'Guitar A',
  }, {
    id: 'record-synth', type: 'recordLoop', bar: 2, durationBars: 1, source: 'Synth', loop: 'Synth A',
  }];
  handlers.get('plan_blob')(...Buffer.from(serializePlan(usingPlan), 'utf8'));
  handlers.get('bridge_ready')(BRIDGE_BUILD, 'tempo', 120);

  const refresh = await requestRuntime(record, {
    method: 'POST', route: '/editor/banks/refresh',
  });
  assert.equal(refresh.status, 200);
  assert.equal(refresh.body.refresh.sources.entries[0].status, 'updated');
  assert.equal(refresh.body.refresh.sources.entries[1].status, 'missing');
  const plan = (await requestRuntime(record, { route: '/plan' })).body.plan;
  assert.equal(plan.rig.sourceBank[0].captureInputRouting, 'A-Reverb');
  assert.equal(plan.rig.sourceBank[0].captureInputSubRouting, 'Post Mixer');
  const editor = (await requestRuntime(record, {
    method: 'POST', route: '/editor/state',
  })).body.editor;
  assert.equal(editor.preflight.status, 'not_run');
  assert.equal(editor.sources.status, 'attention');

  // S3b: a block that crosses its Part's end is refused on import.
  const crossing = representativeFixedPoolShow();
  crossing.songs[0].parts.find(({ id }) => id === 'return').actions.push({
    id: 'crossing-play', type: 'playLoop', bar: 1, durationBars: 5,
    source: 'Guitar', loop: 'Guitar B',
  });
  const rejectedImport = await requestRuntime(record, {
    method: 'PUT', route: '/plan', body: crossing,
  });
  assert.equal(rejectedImport.status, 400);
  assert.equal(rejectedImport.body.error, 'invalid_plan');
  assert.ok(rejectedImport.body.details.some(({ code }) => code === 'action.out_of_bounds'));

  sourceTracks[0].inputSubRouting = 'Pre FX';
  sourceTracks[0].availableInputSubRoutings = ['Pre FX'];
  const unavailableSubInput = await requestRuntime(record, {
    method: 'POST', route: '/editor/banks/refresh',
  });
  assert.equal(unavailableSubInput.status, 200);
  assert.equal(unavailableSubInput.body.refresh.sources.entries[0].status, 'input_unavailable');
  assert.equal((await requestRuntime(record, { route: '/plan' })).body.plan
    .rig.sourceBank[0].captureInputSubRouting, 'Post Mixer');

  const legacyChannelPlan = (await requestRuntime(record, { route: '/plan' })).body.plan;
  legacyChannelPlan.rig.sourceBank[0].captureInputSubRouting = 'Input 1';
  const legacyPlanWrite = await requestRuntime(record, {
    method: 'PUT', route: '/plan', body: legacyChannelPlan,
  });
  assert.equal(legacyPlanWrite.status, 200);
  sourceTracks[0].inputSubRouting = '1';
  sourceTracks[0].availableInputSubRoutings = ['1'];
  const legacyChannelReady = await requestRuntime(record, {
    method: 'POST', route: '/editor/banks/refresh',
  });
  assert.equal(legacyChannelReady.status, 200);
  assert.equal(legacyChannelReady.body.refresh.sources.entries[0].status, 'ready');
  assert.equal((await requestRuntime(record, { route: '/plan' })).body.plan
    .rig.sourceBank[0].captureInputSubRouting, 'Input 1');

  sourceTracks[0].inputRouting = 'No Input';
  sourceTracks[0].inputSubRouting = '';
  sourceTracks[0].availableInputRoutings = ['No Input', 'Ext. In'];
  const unavailable = await requestRuntime(record, {
    method: 'POST', route: '/editor/banks/refresh',
  });
  assert.equal(unavailable.status, 200);
  assert.equal(unavailable.body.refresh.sources.entries[0].status, 'input_unavailable');
  assert.equal((await requestRuntime(record, { route: '/plan' })).body.plan
    .rig.sourceBank[0].captureInputRouting, 'A-Reverb');

  sourceTracks.push({
    name: 'ARR-S1-MIDI', type: 'midi', index: 1,
    inputRouting: 'All Ins', inputSubRouting: 'All Channels', outputRouting: 'No Output',
    availableInputRoutings: ['No Input', 'All Ins'],
    availableInputSubRoutings: ['All Channels'], deviceCount: 0,
    monitoringState: 'in', muted: true, armed: false, canBeArmed: true, isFrozen: false,
  });
  const missingInstrument = await requestRuntime(record, {
    method: 'POST', route: '/editor/banks/refresh',
  });
  assert.equal(missingInstrument.status, 200);
  assert.equal(missingInstrument.body.refresh.sources.entries
    .find(({ id }) => id === 'source-midi-1').status, 'needs_instrument');

  // S2a: the two grown MIDI Sources take the same readiness path as S1–S4.
  sourceTracks.push({
    name: 'ARR-S6-MIDI', type: 'midi', index: 2,
    inputRouting: 'All Ins', inputSubRouting: 'All Channels', outputRouting: 'No Output',
    availableInputRoutings: ['No Input', 'All Ins'],
    availableInputSubRoutings: ['All Channels'], deviceCount: 0,
    monitoringState: 'in', muted: true, armed: false, canBeArmed: true, isFrozen: false,
  });
  const sixthMissingInstrument = await requestRuntime(record, {
    method: 'POST', route: '/editor/banks/refresh',
  });
  assert.equal(sixthMissingInstrument.status, 200);
  assert.equal(sixthMissingInstrument.body.refresh.sources.entries.length, 12);
  // 2026-09-20, the maintainer at the rig, and this is the exact case: `source-midi-6`
  // is a grown MIDI Source that NO Song uses. Its track carries Live's default
  // "All Ins" and no instrument, and under the old rule that route declared it
  // and refused Start with "MIDI Source 6 needs an instrument". The maintainer: "i dont
  // see the track being used". Now it is `empty` and says so in an advisory.
  const sixth = sixthMissingInstrument.body.refresh.sources.entries
    .find(({ id }) => id === 'source-midi-6');
  assert.equal(sixth.status, 'empty');
  assert.match(sixth.advisory, /No Song uses it, so Start does not check it\./u);
  // A grown Source a Song DOES use still takes the full readiness path.
  assert.equal(sixthMissingInstrument.body.refresh.sources.entries
    .find(({ id }) => id === 'source-midi-1').status, 'needs_instrument');

  // S2b: a MIDI Source holding an Instrument Rack exposes the Rack's chains
  // and its selector on its readiness entry; one without exposes null. The
  // refresh asks the bridge for the Rack by name (`rack: true`), the way it
  // asks for the routing lists, so every other inspectTracks stays small.
  const s1 = sourceTracks.find(({ name }) => name === 'ARR-S1-MIDI');
  s1.deviceCount = 1;
  s1.rack = {
    device: { index: 0, name: 'Instrument Rack', className: 'InstrumentGroupDevice' },
    chains: ['Keys', 'Pad'],
    selector: { value: 0, min: 0, max: 127 },
  };
  sourceTracks.find(({ name }) => name === 'ARR-S6-MIDI').rack = null;
  // K5: the same bulk read carries each Source's variation summary; with no
  // saved Set (this double's getSetFilePath is no path) the labels are
  // `Variation N`, and a track with no Rack reads null.
  s1.firstDevice = { name: 'Drum Rack', className: 'DrumGroupDevice' };
  s1.variations = {
    device: { index: 0, name: 'Drum Rack', className: 'DrumGroupDevice' },
    variationCount: 3, selectedVariationIndex: -1, hasMacroMappings: true,
  };
  sourceTracks.find(({ name }) => name === 'ARR-S6-MIDI').variations = null;
  const rackMark = messages.length;
  const withRack = await requestRuntime(record, {
    method: 'POST', route: '/editor/banks/refresh',
  });
  assert.equal(withRack.status, 200);
  const rackEntries = withRack.body.refresh.sources.entries;
  assert.deepEqual(rackEntries.find(({ id }) => id === 'source-midi-1').rack, {
    chains: ['Keys', 'Pad'], selector: 0,
  });
  assert.equal(rackEntries.find(({ id }) => id === 'source-midi-1').status, 'ready');
  assert.equal(rackEntries.find(({ id }) => id === 'source-midi-6').rack, null);
  assert.deepEqual(rackEntries.find(({ id }) => id === 'source-midi-1').variations, {
    count: 3, labels: ['Variation 1', 'Variation 2', 'Variation 3'], hasMacroMappings: true, savedNames: false,
  });
  assert.equal(rackEntries.find(({ id }) => id === 'source-midi-6').variations, null);
  // K7: the entry names what is loaded on the track, null for an empty track.
  assert.deepEqual(rackEntries.find(({ id }) => id === 'source-midi-1').device, { name: 'Drum Rack', className: 'DrumGroupDevice' });
  assert.equal(rackEntries.find(({ id }) => id === 'source-midi-6').device, null);
  // KR walk: that name is written into the plan, because the card shows it and
  // default loop names follow the name the card shows. A track with nothing
  // loaded lends none.
  const named = (await requestRuntime(record, { route: '/plan' })).body.plan.rig.sourceBank;
  assert.equal(named.find(({ id }) => id === 'source-midi-1').deviceName, 'Drum Rack');
  assert.equal(named.find(({ id }) => id === 'source-midi-6').deviceName, undefined);
  const rackInspect = messages.slice(rackMark)
    .filter(([selector]) => selector === 'adapter_command')
    .map((message) => JSON.parse(decodeURIComponent(message[3])))
    .find((command) => command.method === 'inspectTracks');
  assert.deepEqual(rackInspect.args[1], { routings: true, rack: true, variations: true });
});

test('Source refresh rejects raw Push adoption and defaults only a used blank MIDI bank', async (context) => {
  const directory = await mkdtemp(path.join(tmpdir(), 'arranger-runtime-source-policy-'));
  const handoffFile = path.join(directory, 'server.json');
  const sourceTracks = [{
    name: 'ARR-S1-Audio', type: 'audio', index: 0,
    inputRouting: 'Push2 Input', inputSubRouting: 'Channel 1', outputRouting: 'ARR-Bus',
    availableInputRoutings: ['No Input', 'FromPush', 'Push2 Input'],
    availableInputSubRoutings: ['Channel 1'], deviceCount: 0,
    monitoringState: 'in', muted: true, armed: false, canBeArmed: true, isFrozen: false,
  }, ...[1, 2].map((ordinal, offset) => ({
    name: `ARR-S${ordinal}-MIDI`, type: 'midi', index: offset + 1,
    inputRouting: 'No Input', inputSubRouting: '', outputRouting: 'ARR-Bus',
    availableInputRoutings: ['No Input', 'All Ins'],
    availableInputSubRoutings: ['All Channels'], deviceCount: 1,
    monitoringState: 'in', muted: true, armed: false, canBeArmed: true, isFrozen: false,
  }))];
  const { handlers, Max } = createMaxDouble({ sourceTracks });
  const runtime = await runRuntime({
    Max, handoffFile, serverPort: 0, installSignalHandlers: false,
  });
  context.after(() => runtime.stop());
  const record = await readValidatedHandoff(handoffFile);
  const plan = createStarterShow();
  plan.songs[0].sources.push({
    alias: 'Keys', type: 'midi', sourceBankId: 'source-midi-1', loops: [],
  });
  handlers.get('plan_blob')(...Buffer.from(serializePlan(plan), 'utf8'));
  handlers.get('bridge_ready')(BRIDGE_BUILD, 'tempo', 120);

  const refresh = await requestRuntime(record, {
    method: 'POST', route: '/editor/banks/refresh',
  });
  assert.equal(refresh.status, 200);
  // E6 (maintainer at the rig, 2026-09-15): no Song uses this track, so nothing
  // about it may refuse Start. An incompatible route used to short-circuit
  // ahead of the declaration check, which is the typed-name fault one branch
  // higher up. It says what it is carrying instead.
  const spare = refresh.body.refresh.sources.entries.find(({ id }) => id === 'source-audio-1');
  assert.equal(spare.status, 'empty');
  assert.equal(
    spare.advisory,
    'Live shows an input on this track (Push2 Input). No Song uses it, so Start does not check it.',
  );
  // `missing` never blocks Start (this fixture supplies three of ten tracks);
  // what matters is that nothing blocking is left.
  assert.deepEqual(
    refresh.body.refresh.sources.issues.filter(({ status }) => status !== 'missing'),
    [],
  );
  const persisted = (await requestRuntime(record, { route: '/plan' })).body.plan;
  assert.equal(persisted.rig.sourceBank
    .find(({ id }) => id === 'source-audio-1').captureInputRouting, undefined);
  assert.deepEqual(
    persisted.rig.sourceBank.filter(({ id }) => ['source-midi-1', 'source-midi-2'].includes(id))
      .map(({ id, captureInputRouting, captureInputSubRouting }) => ({
        id, captureInputRouting, captureInputSubRouting,
      })),
    [{
      id: 'source-midi-1',
      captureInputRouting: 'All Ins',
      captureInputSubRouting: 'All Channels',
    }, {
      id: 'source-midi-2',
      captureInputRouting: undefined,
      captureInputSubRouting: undefined,
    }],
  );
});

// E6: the other half of the same rule. A Source a Song DOES use is deliberate,
// so a fault on it is a real fault and still refuses Start — with the banner
// naming which Source and why.
test('a Push-routed Source a Song uses still refuses Start, and the refusal names it', async (context) => {
  const directory = await mkdtemp(path.join(tmpdir(), 'arranger-runtime-source-used-'));
  const handoffFile = path.join(directory, 'server.json');
  const sourceTracks = [{
    name: 'ARR-S1-Audio', type: 'audio', index: 0,
    inputRouting: 'Push2 Input', inputSubRouting: 'Channel 1', outputRouting: 'ARR-Bus',
    availableInputRoutings: ['No Input', 'FromPush', 'Push2 Input'],
    availableInputSubRoutings: ['Channel 1'], deviceCount: 0,
    monitoringState: 'in', muted: true, armed: false, canBeArmed: true, isFrozen: false,
  }];
  const { handlers, Max } = createMaxDouble({ sourceTracks });
  const runtime = await runRuntime({
    Max, handoffFile, serverPort: 0, installSignalHandlers: false,
  });
  context.after(() => runtime.stop());
  const record = await readValidatedHandoff(handoffFile);
  const plan = createStarterShow();
  plan.rig.sourceBank.find(({ id }) => id === 'source-audio-1').preparedState = 'Room Mic';
  plan.songs[0].sources.push({
    alias: 'Mic', type: 'audio', sourceBankId: 'source-audio-1', loops: [],
  });
  handlers.get('plan_blob')(...Buffer.from(serializePlan(plan), 'utf8'));
  handlers.get('bridge_ready')(BRIDGE_BUILD, 'tempo', 120);

  const refresh = await requestRuntime(record, {
    method: 'POST', route: '/editor/banks/refresh',
  });
  assert.equal(refresh.status, 200);
  const used = refresh.body.refresh.sources.entries.find(({ id }) => id === 'source-audio-1');
  assert.equal(used.status, 'input_incompatible');
  assert.equal(used.advisory, null);
  // The refusal carries the name the Bank card shows, not just the alias, so
  // the HUD banner can say which Source rather than one generic sentence.
  assert.equal(used.name, 'Room Mic');
  assert.ok(refresh.body.refresh.sources.issues.some(({ id }) => id === 'source-audio-1'));
});

test('runtime editor persists canonical bytes and Play prepares, resets, and stops idempotently', async (context) => {
  const directory = await mkdtemp(path.join(tmpdir(), 'arranger-runtime-editor-'));
  const handoffFile = path.join(directory, 'server.json');
  const { handlers, Max, messages } = createMaxDouble({ findTracksDelayMs: 15 });
  const runtime = await runRuntime({
    Max,
    handoffFile,
    serverPort: 0,
    installSignalHandlers: false,
    createPerformance: createPerformanceDouble,
  });
  context.after(() => runtime.stop());
  const record = await readValidatedHandoff(handoffFile);
  handlers.get('plan_blob')(...Buffer.from(serializePlan(EDITOR_PLAN), 'utf8'));

  const renamed = await requestRuntime(record, {
    method: 'POST',
    route: '/editor/command',
    body: {
      command: {
        type: 'renamePart', songId: 'song', partId: 'part', name: 'Opening',
      },
    },
  });
  assert.equal(renamed.status, 200);
  assert.equal(renamed.body.editor.plan.schemaVersion, 2);
  assert.equal(renamed.body.editor.analysis.migrationRequired, false);
  assert.equal(renamed.body.editor.plan.songs[0].parts[0].name, 'Opening');
  const persisted = messages.filter(([selector]) => selector === 'set_plan_blob').at(-1);
  assert.deepEqual(resolveActiveSet(decodePlanBlob(persisted.slice(1))), renamed.body.editor.plan);
  assert.ok(persisted.length < Buffer.byteLength(renamed.body.editor.serialized));

  const refused = await requestRuntime(record, { method: 'POST', route: '/performance' });
  assert.equal(refused.status, 409);
  assert.equal(refused.body.error, 'source_refresh.adapter');
  handlers.get('bridge_ready')(BRIDGE_BUILD, 'tempo', 118);
  const findTracksBefore = messages
    .filter(([selector]) => selector === 'adapter_command')
    .map((message) => JSON.parse(decodeURIComponent(message[3])))
    .filter(({ method }) => method === 'findTracks').length;
  const concurrentRefreshes = await Promise.all([
    requestRuntime(record, { method: 'POST', route: '/editor/banks/refresh' }),
    requestRuntime(record, { method: 'POST', route: '/editor/banks/refresh' }),
  ]);
  assert.deepEqual(concurrentRefreshes.map(({ status }) => status), [200, 200]);
  const findTracksAfter = messages
    .filter(([selector]) => selector === 'adapter_command')
    .map((message) => JSON.parse(decodeURIComponent(message[3])))
    .filter(({ method }) => method === 'findTracks').length;
  assert.equal(findTracksAfter - findTracksBefore, 1);
  const refreshed = await requestRuntime(record, {
    method: 'POST', route: '/editor/assets/refresh',
  });
  assert.equal(refreshed.status, 200);
  assert.equal(refreshed.body.inventory.descriptors.length, 64);
  assert.equal(refreshed.body.inventory.stopRows.length, 8);
  assert.equal(refreshed.body.inventory.observation, 'manual-idle-refresh');
  const preflight = await requestRuntime(record, { method: 'POST', route: '/preflight' });
  assert.equal(preflight.status, 200);
  assert.equal(preflight.body.result.status, 'passed');
  assert.deepEqual(preflight.body.result.mutableSlots, []);
  const reset = await requestRuntime(record, {
    method: 'POST', route: '/reset-song', body: { songId: 'song' },
  });
  assert.equal(reset.status, 200);
  assert.deepEqual(reset.body.result, { songId: 'song', deleted: [], mutableSlots: [] });
  const playAttempts = await Promise.all([
    requestRuntime(record, { method: 'POST', route: '/performance' }),
    requestRuntime(record, { method: 'POST', route: '/performance' }),
  ]);
  const accepted = playAttempts.find(({ status }) => status === 202);
  const duplicatePlay = playAttempts.find(({ status }) => status === 409);
  assert.equal(accepted.status, 202);
  assert.equal(duplicatePlay.status, 409);
  // PF3: Start over a bound Rig is quick enough that the duplicate may land
  // after the first has finished - refused as active rather than busy.
  assert.ok(['performance.busy', 'performance.active'].includes(duplicatePlay.body.error), duplicatePlay.body.error);
  assert.equal((await requestRuntime(record, { route: '/state' })).body.state.preflight.status, 'passed');
  assert.ok(messages.some(([selector]) => selector === 'performance_start'));
  const adapterCommands = () => messages
    .filter(([selector]) => selector === 'adapter_command')
    .map((message) => JSON.parse(decodeURIComponent(message[3])));
  assert.deepEqual(adapterCommands().filter(({ method }) => method === 'setSongTime').at(-1).args, [0]);
  const stopped = await requestRuntime(record, {
    method: 'POST', route: '/performance/stop',
  });
  assert.equal(stopped.status, 202);
  assert.equal((await requestRuntime(record, { route: '/state' })).body.state
    .performance.status, 'stopped');
  const stoppedAgain = await requestRuntime(record, {
    method: 'POST', route: '/performance/stop',
  });
  assert.equal(stoppedAgain.status, 202);
  assert.equal(stoppedAgain.body.result.alreadyStopped, true);
  const restarted = await requestRuntime(record, {
    method: 'POST', route: '/performance/restart',
  });
  assert.equal(restarted.status, 202);
  assert.deepEqual(adapterCommands().filter(({ method }) => method === 'setSongTime').at(-1).args, [0]);
  assert.ok(messages.some(([selector]) => selector === 'performance_restart'));

  handlers.get('transport_tick')(12.25, Date.now());
  const beforeManualAsset = (await requestRuntime(record, { route: '/plan' })).body.plan;
  const manualAsset = await requestRuntime(record, {
    method: 'POST',
    route: '/control',
    body: { control: 'asset', alias: 'Hit' },
  });
  assert.equal(manualAsset.status, 202);
  const fire = messages
    .filter(([selector]) => selector === 'adapter_command')
    .map((message) => JSON.parse(decodeURIComponent(message[3])))
    .find((command) => command.method === 'fireSlot');
  assert.deepEqual(fire, {
    method: 'fireSlot',
    args: ['ARR-A1', 0, { quantization: 'beat' }],
  });
  assert.deepEqual((await requestRuntime(record, { route: '/plan' })).body.plan, beforeManualAsset);

  const slotReadsBeforeObservedChange = messages
    .filter(([selector]) => selector === 'adapter_command')
    .map((message) => JSON.parse(decodeURIComponent(message[3])))
    .filter(({ method }) => method === 'getSlots').length;
  handlers.get('asset_inventory_changed')(encodeURIComponent(JSON.stringify({
    track: 'ARR-A1', slot: 0, kind: 'name', values: ['name', 'Changed'],
  })));
  await new Promise((resolve) => setTimeout(resolve, 150));
  const slotReadsAfterObservedChange = messages
    .filter(([selector]) => selector === 'adapter_command')
    .map((message) => JSON.parse(decodeURIComponent(message[3])))
    .filter(({ method }) => method === 'getSlots').length;
  assert.equal(slotReadsAfterObservedChange, slotReadsBeforeObservedChange);
  assert.equal(
    (await requestRuntime(record, { route: '/state' })).body.state.assets.status,
    'stale',
  );

  const held = await handlers.get('controller')('hold');
  assert.equal(held.performed, true);
  assert.deepEqual(held.result, { queued: 'hold' });
  // Panel compaction (2026-10-02): no `controller_param` handler — the dials
  // that fed it left the device; the `param` verb stays a path in core.
  assert.equal(handlers.has('controller_param'), false);
  const controllerState = (await requestRuntime(record, { route: '/state' })).body.state.controller;
  assert.equal(controllerState.last.performed, true);
  assert.equal(controllerState.last.verb, 'hold');
});

// F12a: a lenient (takes-kept) preparation is Ready for the editor but never
// a passed preflight — Start runs the strict check before dispatching.
test('runtime Start after Reset Song runs a strict preflight', async (context) => {
  const directory = await mkdtemp(path.join(tmpdir(), 'arranger-runtime-reset-'));
  const handoffFile = path.join(directory, 'server.json');
  const { handlers, Max } = createMaxDouble();
  const preparationModes = [];
  const runtime = await runRuntime({
    Max,
    handoffFile,
    serverPort: 0,
    installSignalHandlers: false,
    createPerformance: async (options) => {
      preparationModes.push({
        mode: options.allowOccupiedCaptureSlots === true ? 'reset' : 'strict',
        printEnabled: options.printEnabled,
      });
      return createPerformanceDouble();
    },
  });
  context.after(() => runtime.stop());
  const record = await readValidatedHandoff(handoffFile);
  handlers.get('plan_blob')(...Buffer.from(serializePlan(EDITOR_PLAN), 'utf8'));
  handlers.get('bridge_ready')(BRIDGE_BUILD, 'tempo', 118);

  const reset = await requestRuntime(record, {
    method: 'POST', route: '/reset-song', body: { songId: 'song' },
  });
  assert.equal(reset.status, 200);
  assert.deepEqual(preparationModes, [{ mode: 'reset', printEnabled: true }]);
  const afterReset = (await requestRuntime(record, { route: '/state' })).body.state;
  assert.equal(afterReset.preflight.status, 'not_run');
  assert.equal(afterReset.performance.status, 'prepared');

  const played = await requestRuntime(record, { method: 'POST', route: '/performance' });
  assert.equal(played.status, 202);
  // PF3: over the bound Rig the strict check is Start's own capture probe,
  // not a second preparation; it passes and preflight reads 'passed'.
  assert.deepEqual(preparationModes, [{ mode: 'reset', printEnabled: true }]);
  assert.equal((await requestRuntime(record, { route: '/state' })).body.state.preflight.status, 'passed');
  assert.equal((await requestRuntime(record, { method: 'POST', route: '/performance/stop' })).status, 202);

  const noPrintPlan = structuredClone(migratePlanV1(EDITOR_PLAN).plan);
  delete noPrintPlan.rig.showPrint;
  const replaced = await requestRuntime(record, {
    method: 'PUT', route: '/plan', body: noPrintPlan,
  });
  assert.equal(replaced.status, 200);
  const strict = await requestRuntime(record, { method: 'POST', route: '/preflight' });
  assert.equal(strict.status, 200);
  assert.equal(strict.body.result.reused, false);
  const reused = await requestRuntime(record, { method: 'POST', route: '/preflight' });
  assert.equal(reused.status, 200);
  assert.deepEqual(
    { ...reused.body.result, metrics: undefined },
    { ...strict.body.result, reused: true, metrics: undefined },
  );
  assert.ok(reused.body.result.metrics.activationMs >= 0);
  assert.ok(reused.body.result.metrics.phases.sourceRefresh >= 0);
  assert.deepEqual(preparationModes.at(-1), { mode: 'strict', printEnabled: false });
});

test('primary transport paths are deterministic across pause, reset, and Song navigation', async (context) => {
  const directory = await mkdtemp(path.join(tmpdir(), 'arranger-runtime-transport-'));
  const handoffFile = path.join(directory, 'server.json');
  const { handlers, Max, messages } = createMaxDouble();
  const runtime = await runRuntime({
    Max,
    handoffFile,
    serverPort: 0,
    installSignalHandlers: false,
    createPerformance: createPerformanceDouble,
  });
  context.after(() => runtime.stop());
  const record = await readValidatedHandoff(handoffFile);
  const show = structuredClone(EDITOR_PLAN);
  show.songs.push({
    ...structuredClone(show.songs[0]),
    id: 'song-2',
    name: 'Song 2',
    parts: [{
      ...structuredClone(show.songs[0].parts[0]),
      id: 'part-2',
    }],
    arrangement: ['part-2'],
  });
  handlers.get('plan_blob')(...Buffer.from(serializePlan(show), 'utf8'));
  handlers.get('bridge_ready')(BRIDGE_BUILD, 'tempo', 118);

  const idleToggle = await requestRuntime(record, {
    method: 'POST', route: '/performance/toggle',
  });
  assert.equal(idleToggle.status, 409);
  assert.equal(idleToggle.body.error, 'performance.not_started');
  assert.match(idleToggle.body.message, /press Start first/iu);

  assert.equal((await requestRuntime(record, { method: 'POST', route: '/preflight' })).status, 200);
  assert.equal((await requestRuntime(record, { method: 'POST', route: '/performance' })).status, 202);
  assert.equal((await requestRuntime(record, { route: '/state' })).body.state.performance.status, 'active');
  const duplicateStart = await requestRuntime(record, { method: 'POST', route: '/performance' });
  assert.equal(duplicateStart.status, 409);
  assert.equal(duplicateStart.body.error, 'performance.active');
  assert.match(duplicateStart.body.message, /already running/iu);

  const paused = await requestRuntime(record, {
    method: 'POST', route: '/performance/toggle',
  });
  assert.equal(paused.status, 202);
  assert.equal(paused.body.result.action, 'paused');
  assert.equal((await requestRuntime(record, { route: '/state' })).body.state.performance.status, 'paused');
  const pausedRerecord = await requestRuntime(record, {
    method: 'POST', route: '/control', body: { control: 'rerecord' },
  });
  assert.equal(pausedRerecord.status, 422);
  assert.equal(pausedRerecord.body.error, 'control.not_running');
  assert.match(pausedRerecord.body.message, /only while a Song is running/iu);
  const resumed = await requestRuntime(record, {
    method: 'POST', route: '/performance/toggle',
  });
  assert.equal(resumed.status, 202);
  assert.equal(resumed.body.result.action, 'resumed');

  const next = await requestRuntime(record, {
    method: 'POST', route: '/performance/next-song',
  });
  assert.equal(next.status, 202);
  assert.equal(next.body.result.songId, 'song-2');
  assert.equal(next.body.result.waitingForStart, true);
  let state = (await requestRuntime(record, { route: '/state' })).body.state;
  assert.equal(state.performance.status, 'prepared');
  assert.equal(state.editor, undefined);
  assert.equal(state.hud.show.song, 'Song 2');
  const readyToggle = await requestRuntime(record, {
    method: 'POST', route: '/performance/toggle',
  });
  assert.equal(readyToggle.status, 409);
  assert.match(readyToggle.body.message, /press Start first/iu);
  assert.equal((await requestRuntime(record, { method: 'POST', route: '/performance' })).status, 202);
  const pastLast = await requestRuntime(record, {
    method: 'POST', route: '/performance/next-song',
  });
  assert.equal(pastLast.status, 409);
  assert.equal(pastLast.body.error, 'song_navigation.last');
  assert.match(pastLast.body.message, /Already at the last Song/iu);
  assert.equal(
    (await requestRuntime(record, { route: '/state' })).body.state.hud.show.song,
    'Song 2',
  );

  const previous = await requestRuntime(record, {
    method: 'POST', route: '/performance/previous-song',
  });
  assert.equal(previous.status, 202);
  assert.equal(previous.body.result.songId, 'song');
  assert.equal(previous.body.result.waitingForStart, true);
  const firstAgain = await requestRuntime(record, {
    method: 'POST', route: '/performance/previous-song',
  });
  assert.equal(firstAgain.status, 409);
  assert.equal(firstAgain.body.error, 'song_navigation.first');
  assert.match(firstAgain.body.message, /Already at the first Song/u);

  assert.equal((await requestRuntime(record, { method: 'POST', route: '/performance' })).status, 202);
  const reset = await requestRuntime(record, {
    method: 'POST', route: '/performance/reset',
  });
  assert.equal(reset.status, 202);
  assert.equal(reset.body.result.ready, true);
  state = (await requestRuntime(record, { route: '/state' })).body.state;
  assert.equal(state.performance.status, 'prepared');
  assert.equal(state.preflight.status, 'passed');
  assert.equal(state.hud.show.index, 1);
  assert.deepEqual(
    messages
      .filter(([selector]) => selector === 'adapter_command')
      .map((message) => JSON.parse(decodeURIComponent(message[3])))
      .filter(({ method }) => method === 'setSongTime')
      .at(-1).args,
    [0],
  );
});

test('runtime catalogue accepts rename, follows a replaced clip, and requires explicit remap for a move', async (context) => {
  const directory = await mkdtemp(path.join(tmpdir(), 'arranger-runtime-assets-'));
  const handoffFile = path.join(directory, 'server.json');
  const { assetState, handlers, Max } = createMaxDouble();
  const runtime = await runRuntime({
    Max,
    handoffFile,
    serverPort: 0,
    installSignalHandlers: false,
    createPerformance: createPerformanceDouble,
  });
  context.after(() => runtime.stop());
  const record = await readValidatedHandoff(handoffFile);
  handlers.get('plan_blob')(...Buffer.from(serializePlan(EDITOR_PLAN), 'utf8'));
  handlers.get('bridge_ready')(BRIDGE_BUILD, 'tempo', 118);

  const discovered = await requestRuntime(record, {
    method: 'POST', route: '/editor/assets/refresh',
  });
  assert.equal(discovered.status, 200);
  assert.equal(discovered.body.inventory.catalogue.entries[0].id, 'asset-audio-1:0');
  const adopt = (slot = 0, fileIdentity = assetState.filePath) => requestRuntime(record, {
    method: 'POST',
    route: '/editor/command',
    body: {
      command: {
        type: 'setAssetAssignment',
        songId: 'song',
        asset: 'Hit',
        laneId: 'asset-audio-1',
        slot,
        preparedId: `asset-audio-1:${slot}`,
        label: assetState.name,
        fileIdentity,
      },
    },
  });
  assert.equal((await adopt()).status, 200);
  assert.equal((await requestRuntime(record, { method: 'POST', route: '/preflight' })).status, 200);

  assetState.name = 'Hit Renamed';
  const renamed = await requestRuntime(record, {
    method: 'POST', route: '/editor/assets/refresh',
  });
  assert.equal(renamed.body.inventory.issues.length, 0);
  assert.equal(renamed.body.inventory.references.song.Hit.resolvedLabel, 'Hit Renamed');
  assert.equal((await requestRuntime(record, { route: '/state' })).body.state.preflight.status, 'passed');

  // A4 (maintainer, 2026-09-22): a new clip in the slot is followed - "changing an
  // Asset in the Set should automatically propagate into the Songs" - and the
  // scan reports what it followed. It used to demand an explicit remap.
  assetState.filePath = '/fixtures/replacement.wav';
  const replaced = await requestRuntime(record, {
    method: 'POST', route: '/editor/assets/refresh',
  });
  assert.equal(replaced.body.inventory.issues.length, 0);
  assert.deepEqual(replaced.body.inventory.followed.map(({ preparedId, assets, fileIdentity, songs }) => ({
    preparedId, assets, fileIdentity, songs,
  })), [{
    preparedId: 'asset-audio-1:0', assets: ['Hit'], fileIdentity: '/fixtures/replacement.wav', songs: 1,
  }]);
  const followedState = (await requestRuntime(record, { route: '/state' })).body.state;
  assert.equal(followedState.assets.status, 'ready');
  const editorView = (await requestRuntime(record, { method: 'POST', route: '/editor/state' })).body;
  const hit = (editorView.editor ?? editorView).plan.songs[0].assets.find(({ alias }) => alias === 'Hit');
  assert.equal(hit.fileIdentity, '/fixtures/replacement.wav', 'the Song follows the slot');
  assert.equal((await requestRuntime(record, { method: 'POST', route: '/preflight' })).status, 200);

  assetState.slot = 1;
  const moved = await requestRuntime(record, {
    method: 'POST', route: '/editor/assets/refresh',
  });
  assert.equal(moved.body.inventory.issues[0].code, 'asset.missing');
  assert.equal((await adopt(1, assetState.filePath)).status, 200);
  assert.equal((await requestRuntime(record, { method: 'POST', route: '/preflight' })).status, 200);
});

test('preparation resets bridge observation and disposes only superseded performances', async (context) => {
  const directory = await mkdtemp(path.join(tmpdir(), 'arranger-runtime-prepare-release-'));
  const handoffFile = path.join(directory, 'server.json');
  const sourceTracks = [{
    name: 'ARR-S1-Audio', type: 'audio', index: 0,
    inputRouting: 'Ext. In', inputSubRouting: '2', outputRouting: 'No Output',
    availableInputRoutings: ['No Input', 'Ext. In'],
    availableInputSubRoutings: ['1', '2'], deviceCount: 0,
    monitoringState: 'in', muted: true, armed: false, canBeArmed: true, isFrozen: false,
  }];
  const assetClips = [{
    present: true,
    track: 'ARR-A1',
    slot: 0,
    name: 'First Hit',
    filePath: '/fixtures/first-hit.wav',
  }, {
    present: true,
    track: 'ARR-A1',
    slot: 1,
    name: 'Second Hit',
    filePath: '/fixtures/second-hit.wav',
  }];
  const { handlers, Max, messages } = createMaxDouble({ assetClips, sourceTracks });
  const performances = [];
  const runtime = await runRuntime({
    Max,
    handoffFile,
    serverPort: 0,
    installSignalHandlers: false,
    createPerformance: async (options) => {
      const performance = await createPerformanceDouble(options);
      performance.disposeCalls = 0;
      performance.dispose = () => { performance.disposeCalls += 1; };
      performances.push(performance);
      return performance;
    },
  });
  context.after(() => runtime.stop());
  const record = await readValidatedHandoff(handoffFile);
  handlers.get('plan_blob')(...Buffer.from(serializePlan(twoSongPreparedAssetPlan()), 'utf8'));
  handlers.get('bridge_ready')(BRIDGE_BUILD, 'tempo', 118);

  const first = await requestRuntime(record, { method: 'POST', route: '/preflight' });
  assert.equal(first.status, 200, JSON.stringify(first.body));
  assert.equal(first.body.result.reused, false);
  assert.equal(adapterCommandCount(messages, 'resetObservation'), 1);
  assert.equal(performances.length, 1);

  const reused = await requestRuntime(record, { method: 'POST', route: '/preflight' });
  assert.equal(reused.status, 200);
  assert.equal(reused.body.result.reused, true);
  assert.equal(adapterCommandCount(messages, 'resetObservation'), 2);
  assert.equal(performances.length, 1, 'reuse must not build a replacement performance');
  assert.equal(performances[0].disposeCalls, 0, 'reuse must not dispose the performance it reuses');

  const next = await requestRuntime(record, { method: 'POST', route: '/performance/next-song' });
  assert.equal(next.status, 202, JSON.stringify(next.body));
  assert.equal(performances.length, 2);
  assert.equal(performances[0].disposeCalls, 1, 'a superseded performance must be disposed');
  assert.equal(performances[1].disposeCalls, 0);
  assert.equal(adapterCommandCount(messages, 'resetObservation'), 3);
});

function requestWithSessionCookie(record, cookieToken) {
  return new Promise((resolve, reject) => {
    const call = http.request({
      host: record.host,
      port: record.port,
      path: '/health',
      headers: {
        host: `${record.host}:${record.port}`,
        origin: record.origin,
        cookie: `arranger_session=${cookieToken}`,
      },
    }, (response) => {
      let body = '';
      response.setEncoding('utf8');
      response.on('data', (chunk) => { body += chunk; });
      response.on('end', () => resolve({
        status: response.statusCode,
        body: JSON.parse(body),
        setCookie: response.headers['set-cookie'],
      }));
    });
    call.once('error', reject);
    call.end();
  });
}

test('a restarted runtime honours the previous handoff token as a cookie and rotates it', async (context) => {
  const directory = await mkdtemp(path.join(tmpdir(), 'arranger-runtime-succession-'));
  const handoffFile = path.join(directory, 'server.json');
  const predecessorToken = createSessionToken();
  // A device reload replaces the node process, so the predecessor handoff
  // belongs to a process that no longer exists — succession must not require
  // the recorded processId to be alive.
  await writeSessionHandoff(handoffFile, {
    schemaVersion: 1,
    build: 'predecessor-build',
    host: '127.0.0.1',
    origin: 'http://127.0.0.1:65000',
    port: 65000,
    token: predecessorToken,
    processId: 2 ** 22 + 1,
    shellBuild: 'predecessor-shell',
  });
  const { Max } = createMaxDouble();
  const runtime = await runRuntime({
    Max,
    handoffFile,
    serverPort: 0,
    starterFallbackMs: 60_000,
    installSignalHandlers: false,
  });
  context.after(() => runtime.stop());

  const record = await readValidatedHandoff(handoffFile);
  assert.equal((await stat(handoffFile)).mode & 0o777, 0o600);
  assert.notEqual(record.token, predecessorToken);
  const accepted = await requestWithSessionCookie(record, predecessorToken);
  assert.equal(accepted.status, 200, JSON.stringify(accepted.body));
  assert.ok(accepted.setCookie.some((value) => (
    value.includes(`arranger_session=${record.token}`) && value.includes('HttpOnly')
  )), 'a predecessor-cookie request must be rotated to the new session token');
});

test('Preflight refuses while a Show is active instead of disposing the live engine', async (context) => {
  const directory = await mkdtemp(path.join(tmpdir(), 'arranger-runtime-preflight-guard-'));
  const handoffFile = path.join(directory, 'server.json');
  const { handlers, Max } = createMaxDouble();
  let disposals = 0;
  const runtime = await runRuntime({
    Max,
    handoffFile,
    serverPort: 0,
    installSignalHandlers: false,
    createPerformance: async (options) => {
      const performance = await createPerformanceDouble(options);
      const originalDispose = performance.dispose?.bind(performance);
      performance.dispose = () => { disposals += 1; originalDispose?.(); };
      return performance;
    },
  });
  context.after(() => runtime.stop());
  const record = await readValidatedHandoff(handoffFile);
  handlers.get('plan_blob')(...Buffer.from(serializePlan(EDITOR_PLAN), 'utf8'));
  handlers.get('bridge_ready')(BRIDGE_BUILD, 'tempo', 118);

  const prepared = await requestRuntime(record, { method: 'POST', route: '/preflight' });
  assert.equal(prepared.status, 200);
  const started = await requestRuntime(record, { method: 'POST', route: '/performance' });
  assert.equal(started.status, 202);
  await waitFor(async () => {
    const { body } = await requestRuntime(record, { method: 'GET', route: '/state' });
    return body.state?.performance?.state === 'Running';
  });
  const disposalsWhileRunning = disposals;

  const refused = await requestRuntime(record, { method: 'POST', route: '/preflight' });
  assert.equal(refused.status, 409);
  assert.equal(refused.body.error, 'preflight.performance_active');
  assert.equal(disposals, disposalsWhileRunning, 'a running performance must not be disposed');
});

// Editor lock (controller ruling, 2026-09-22): the editor locks while a Show
// is in progress. The raw performance status cannot say so on its own — a
// refused prepare writes `error` over a Show that plays on — so the editor
// state carries the runtime's own check, the one it refuses a prepare on.
test('/editor/state reports showInProgress from the Show itself, even under a refused prepare\'s error', async (context) => {
  const directory = await mkdtemp(path.join(tmpdir(), 'arranger-runtime-show-in-progress-'));
  const handoffFile = path.join(directory, 'server.json');
  const { handlers, Max } = createMaxDouble();
  const runtime = await runRuntime({
    Max,
    handoffFile,
    serverPort: 0,
    installSignalHandlers: false,
    createPerformance: async (options) => {
      const performance = await createPerformanceDouble(options);
      performance.panic = async function panic() {
        this.state = 'Complete';
        return { panicked: true };
      };
      return performance;
    },
  });
  context.after(() => runtime.stop());
  const record = await readValidatedHandoff(handoffFile);
  handlers.get('plan_blob')(...Buffer.from(serializePlan(EDITOR_PLAN), 'utf8'));
  handlers.get('bridge_ready')(BRIDGE_BUILD, 'tempo', 118);
  const editorView = async () => (
    await requestRuntime(record, { method: 'POST', route: '/editor/state' })
  ).body.editor;

  // No performance at all: nothing in progress.
  assert.equal((await editorView()).showInProgress, false);
  // Prepared (Idle): nothing in progress.
  assert.equal((await requestRuntime(record, { method: 'POST', route: '/preflight' })).status, 200);
  assert.equal((await editorView()).showInProgress, false);
  assert.equal((await requestRuntime(record, { method: 'POST', route: '/performance' })).status, 202);
  await waitFor(async () => {
    const { body } = await requestRuntime(record, { method: 'GET', route: '/state' });
    return body.state?.performance?.state === 'Running';
  });
  assert.equal((await editorView()).showInProgress, true);
  // A refused prepare writes `error` over the Show that plays on.
  const refused = await requestRuntime(record, { method: 'POST', route: '/preflight' });
  assert.equal(refused.body.error, 'preflight.performance_active');
  const underError = await editorView();
  assert.equal(underError.performanceStatus, 'error');
  assert.equal(underError.showInProgress, true);
  // Complete: nothing in progress.
  const panicked = await requestRuntime(record, {
    method: 'POST', route: '/control', body: { control: 'panic' },
  });
  assert.equal(panicked.status, 202, JSON.stringify(panicked.body));
  assert.equal((await editorView()).showInProgress, false);
});

test('Panic reaches the engine from Paused — terminal from every state', async (context) => {
  const directory = await mkdtemp(path.join(tmpdir(), 'arranger-runtime-paused-panic-'));
  const handoffFile = path.join(directory, 'server.json');
  const { handlers, Max } = createMaxDouble();
  const runtime = await runRuntime({
    Max,
    handoffFile,
    serverPort: 0,
    installSignalHandlers: false,
    createPerformance: async (options) => {
      const performance = await createPerformanceDouble(options);
      performance.panic = async function panic() {
        this.state = 'Complete';
        return { panicked: true };
      };
      return performance;
    },
  });
  context.after(() => runtime.stop());
  const record = await readValidatedHandoff(handoffFile);
  handlers.get('plan_blob')(...Buffer.from(serializePlan(EDITOR_PLAN), 'utf8'));
  handlers.get('bridge_ready')(BRIDGE_BUILD, 'tempo', 118);

  assert.equal((await requestRuntime(record, { method: 'POST', route: '/preflight' })).status, 200);
  assert.equal((await requestRuntime(record, { method: 'POST', route: '/performance' })).status, 202);
  await waitFor(async () => {
    const { body } = await requestRuntime(record, { method: 'GET', route: '/state' });
    return body.state?.performance?.state === 'Running';
  });
  assert.equal((await requestRuntime(record, { method: 'POST', route: '/performance/toggle' })).status, 202);
  await waitFor(async () => {
    const { body } = await requestRuntime(record, { method: 'GET', route: '/state' });
    return body.state?.performance?.state === 'Paused';
  });
  const panicked = await requestRuntime(record, {
    method: 'POST', route: '/control', body: { control: 'panic' },
  });
  assert.equal(panicked.status, 202, JSON.stringify(panicked.body));
  assert.equal(panicked.body.result?.panicked, true);
});

test('Panic latches every later runtime state publication until Complete', async (context) => {
  const directory = await mkdtemp(path.join(tmpdir(), 'arranger-runtime-panic-latch-'));
  const handoffFile = path.join(directory, 'server.json');
  const { handlers, Max } = createMaxDouble();
  const releasePanic = deferred();
  const runtime = await runRuntime({
    Max,
    handoffFile,
    serverPort: 0,
    hudHeartbeatMs: 10,
    installSignalHandlers: false,
    createPerformance: async (options) => {
      const performance = await createPerformanceDouble(options);
      performance.panicked = false;
      performance.panic = async function panic() {
        this.panicked = true;
        options.onHudEvent({ type: 'panic', beat: 12 });
        // Model an already-in-flight inner-engine callback arriving after
        // Panic and before the Show's terminal Complete state.
        options.onHudEvent({ type: 'state', state: 'Running', beat: 12.1 });
        options.onHudEvent({
          type: 'position', beat: 12.2, partId: 'part', partBar: 2, partBars: 4,
        });
        await releasePanic.promise;
        this.state = 'Complete';
        options.onHudEvent({ type: 'showState', state: 'Complete', beat: 13 });
        return { panicked: true };
      };
      return performance;
    },
  });
  context.after(() => runtime.stop());
  const record = await readValidatedHandoff(handoffFile);
  handlers.get('plan_blob')(...Buffer.from(serializePlan(EDITOR_PLAN), 'utf8'));
  handlers.get('bridge_ready')(BRIDGE_BUILD, 'tempo', 118);

  const events = [];
  const websocket = new WebSocket(
    `ws://${record.host}:${record.port}/events`,
    ['arranger-v1', `auth.${record.token}`],
    { origin: record.origin },
  );
  websocket.on('message', (data) => events.push(JSON.parse(String(data))));
  await new Promise((resolve, reject) => {
    websocket.once('open', resolve);
    websocket.once('error', reject);
  });
  context.after(() => websocket.close());

  assert.equal((await requestRuntime(record, { method: 'POST', route: '/preflight' })).status, 200);
  assert.equal((await requestRuntime(record, { method: 'POST', route: '/performance' })).status, 202);
  const panicRequest = requestRuntime(record, {
    method: 'POST', route: '/control', body: { control: 'panic' },
  });
  await waitFor(() => events.some(({ type }) => type === 'panic'));
  await waitFor(() => events.filter(({ type }) => type === 'hudState').length >= 2);

  const pendingState = (await requestRuntime(record, { route: '/state' })).body.state;
  assert.equal(pendingState.hud.performanceState, 'Panic');
  const panicIndex = events.findIndex(({ type }) => type === 'panic');
  const publishedStates = events.slice(panicIndex + 1).flatMap((event) => {
    if (event.type === 'hudState') return [event.state?.performanceState];
    if (['state', 'showState'].includes(event.type)) return [event.state];
    return [];
  }).filter(Boolean);
  assert.ok(publishedStates.length > 0);
  assert.deepEqual(
    publishedStates.filter((state) => !['Panic', 'Complete'].includes(state)),
    [],
    `non-terminal states followed Panic: ${publishedStates.join(', ')}`,
  );

  releasePanic.resolve();
  const panicked = await panicRequest;
  assert.equal(panicked.status, 202, JSON.stringify(panicked.body));
  await waitFor(() => events.some(({ type, state }) => type === 'showState' && state === 'Complete'));
});

// F8b/F12a: refusals caused by an active or occupied state teach the recipe's
// next step (Stop → Reset → Start), and the control internally named panic
// is presented as Stop.
test('teaching refusals name the next step in the reset recipe', async (context) => {
  const directory = await mkdtemp(path.join(tmpdir(), 'arranger-runtime-teaching-'));
  const handoffFile = path.join(directory, 'server.json');
  const { handlers, Max } = createMaxDouble();
  const runtime = await runRuntime({
    Max,
    handoffFile,
    serverPort: 0,
    installSignalHandlers: false,
    createPerformance: createPerformanceDouble,
  });
  context.after(() => runtime.stop());
  const record = await readValidatedHandoff(handoffFile);
  handlers.get('plan_blob')(...Buffer.from(serializePlan(EDITOR_PLAN), 'utf8'));
  handlers.get('bridge_ready')(BRIDGE_BUILD, 'tempo', 118);

  const idleStop = await requestRuntime(record, {
    method: 'POST', route: '/control', body: { control: 'panic' },
  });
  assert.equal(idleStop.status, 422);
  assert.equal(idleStop.body.error, 'control.not_running');
  assert.equal(idleStop.body.message, 'Stop is available only while a Song is running');

  assert.equal((await requestRuntime(record, { method: 'POST', route: '/preflight' })).status, 200);
  assert.equal((await requestRuntime(record, { method: 'POST', route: '/performance' })).status, 202);

  const clearRefused = await requestRuntime(record, { method: 'POST', route: '/rig/clear' });
  assert.equal(clearRefused.status, 422);
  assert.equal(clearRefused.body.error, 'rig_clear.active');
  assert.equal(clearRefused.body.message, 'Set is active — Stop or Reset first');

  const preflightRefused = await requestRuntime(record, { method: 'POST', route: '/preflight' });
  assert.equal(preflightRefused.status, 409);
  assert.equal(preflightRefused.body.error, 'preflight.performance_active');
  assert.equal(preflightRefused.body.message, 'Set is active — Stop or Reset first');
});

test('Start with occupied capture slots names the takes and the control that clears them', async (context) => {
  const directory = await mkdtemp(path.join(tmpdir(), 'arranger-runtime-occupied-'));
  const handoffFile = path.join(directory, 'server.json');
  const { handlers, Max } = createMaxDouble();
  const runtime = await runRuntime({
    Max,
    handoffFile,
    serverPort: 0,
    installSignalHandlers: false,
    createPerformance: async () => {
      throw new AdapterError('preflight.song', 'prepared song bank failed preflight', {
        songId: 'song',
        issues: [{ code: 'slot.capture_occupied', track: 'ARR-L1-Audio', slot: 0 }],
      });
    },
  });
  context.after(() => runtime.stop());
  const record = await readValidatedHandoff(handoffFile);
  handlers.get('plan_blob')(...Buffer.from(serializePlan(EDITOR_PLAN), 'utf8'));
  handlers.get('bridge_ready')(BRIDGE_BUILD, 'tempo', 118);

  const refused = await requestRuntime(record, { method: 'POST', route: '/performance' });
  assert.equal(refused.status, 409);
  assert.equal(refused.body.error, 'preflight.song');
  // The maintainer at the rig, 2026-09-21: name the control that is ON the screen. The
  // HUD has called this Restart Set since PF6; "Reset" is only our word for it.
  assert.equal(refused.body.message, 'Recorded takes on another Song — hold Restart Set, then Start');
});

// Two Songs, each recording Guitar A; a take left on Song 2's capture slot.
async function occupiedSongTwoRuntime(context, { stubborn = false, prepareFailure = null } = {}) {
  const plan = createStarterShow();
  plan.songs[0].sources = [{
    alias: 'Guitar',
    type: 'audio',
    sourceBankId: 'source-audio-1',
    loops: ['Guitar A'],
  }];
  plan.songs[0].parts[0].actions = [{
    id: 'record-guitar',
    type: 'recordLoop',
    bar: 1,
    durationBars: 1,
    source: 'Guitar',
    loop: 'Guitar A',
  }, {
    id: 'play-guitar',
    type: 'playLoop',
    bar: 2,
    durationBars: 3,
    source: 'Guitar',
    loop: 'Guitar A',
  }];
  const second = structuredClone(plan.songs[0]);
  second.id = 'song-2';
  second.name = 'Song 2';
  second.parts = second.parts.map((part, index) => ({
    ...part,
    id: `${part.id}-song-2`,
    actions: part.actions.map((action) => ({ ...action, id: `${action.id}-song-2` })),
  }));
  second.arrangement = second.arrangement.map((entry) => ({
    ...entry,
    partId: `${entry.partId}-song-2`,
  }));
  plan.songs.push(second);
  const compiled = plan.songs.map((song) => compileSong(song, {
    schemaVersion: 2,
    rig: plan.rig,
  }));
  const provisioning = buildRigProvisioningPlan(plan.rig, compiled, { printEnabled: true });
  const capture = provisioning.slotBanks.bySong['song-2'].captureSlots[0];
  const track = provisioning.tracks.find(({ alias }) => alias === capture.laneId);
  const directory = await mkdtemp(path.join(tmpdir(), 'arranger-runtime-fast-occupied-'));
  const handoffFile = path.join(directory, 'server.json');
  const rigClips = [{
    track: track.expectedName,
    slot: capture.slot,
    name: `${capture.loop} · take 1`,
  }];
  // A take Live will not let go of: deleteClip reads back empty (the double
  // answers for the slot) but the clip is still there on the next read.
  if (stubborn) rigClips.splice = () => [];
  const double = createMaxDouble({
    sourceTracks: [{ name: track.expectedName, type: track.type, index: 0 }],
    rigClips,
  });
  const counts = { preparations: 0 };
  const runtime = await runRuntime({
    Max: double.Max,
    handoffFile,
    serverPort: 0,
    installSignalHandlers: false,
    createPerformance: async (options) => {
      counts.preparations += 1;
      if (prepareFailure) throw prepareFailure;
      return createPerformanceDouble(options);
    },
  });
  context.after(() => runtime.stop());
  const record = await readValidatedHandoff(handoffFile);
  double.handlers.get('plan_blob')(...Buffer.from(serializePlan(plan), 'utf8'));
  double.handlers.get('bridge_ready')(BRIDGE_BUILD, 'tempo', 120);
  const events = [];
  const websocket = new WebSocket(
    `ws://${record.host}:${record.port}/events`,
    ['arranger-v1', `auth.${record.token}`],
    { origin: record.origin },
  );
  websocket.on('message', (data) => events.push(JSON.parse(String(data))));
  await new Promise((resolve, reject) => {
    websocket.once('open', resolve);
    websocket.once('error', reject);
  });
  context.after(() => websocket.close());
  double.messages.length = 0;
  return { record, double, events, rigClips, capture, track, counts };
}

// B1 (maintainer at the rig, 2026-09-22): "I thought Restart Song was supposed to do
// everything in one button?" Takes on Song 1, the performer on Song 2, and
// Start refused with advice to go and hold another control. Start now follows
// Perform's recipe: takes that are the ONLY thing in the way are cleared -
// exactly the Songs holding them, only the managed capture slots - and Start
// goes, saying what it cleared.
test('Start clears recorded takes that are the only thing in its way, on any Song, and says so', async (context) => {
  const { record, double, events, rigClips, capture, track } = await occupiedSongTwoRuntime(context);

  const started = await requestRuntime(record, { method: 'POST', route: '/performance' });
  assert.equal(started.status, 202, JSON.stringify(started.body));
  assert.deepEqual(rigClips, [], 'the take on Song 2 is gone');
  assert.deepEqual(
    double.messages
      .filter(([selector]) => selector === 'adapter_command')
      .map((message) => JSON.parse(decodeURIComponent(message[3])))
      .filter(({ method }) => method === 'deleteClip')
      .map(({ args }) => args),
    [[track.expectedName, capture.slot]],
    'only the capture slot Song 2 declares is touched',
  );
  const cleared = events.filter(({ type }) => type === 'takesCleared');
  assert.equal(cleared.length, 1);
  assert.deepEqual(cleared[0].songs, ['Song 2']);
  assert.equal(cleared[0].count, 1);
  assert.equal(events.some(({ type }) => type === 'error'), false, 'no refusal reaches the HUD');

  const reset = await requestRuntime(record, { method: 'POST', route: '/performance/reset' });
  assert.equal(reset.status, 202, JSON.stringify(reset.body));
  const state = (await requestRuntime(record, { route: '/state' })).body.state;
  assert.equal(state.hud.performanceState, 'Ready');
  assert.equal(state.hud.recoveryAction, null);
});

// A1 (2026-09-22, at the rig): with an Asset flagged, the editor's Clear takes
// failed with "Prerecorded Clip references are missing or changed" - it prepared
// a whole performance to find the Song's slots, and the prepare refreshes
// Assets first. A flagged Asset must not lock the performer out of clearing
// takes: the slots come from the plan's own banks.
test('Clear takes clears a Song even while its prepare is refused', async (context) => {
  const refusal = Object.assign(new Error('Prerecorded Clip references are missing or changed'), {
    code: 'asset_preflight_stale',
    details: { issues: [{ code: 'asset.changed' }] },
  });
  const { record, double, rigClips, capture, track } = await occupiedSongTwoRuntime(
    context,
    { prepareFailure: refusal },
  );
  const cleared = await requestRuntime(record, {
    method: 'POST', route: '/reset-song', body: { songId: 'song-2' },
  });
  assert.equal(cleared.status, 200, JSON.stringify(cleared.body));
  assert.deepEqual(rigClips, [], 'the take is gone');
  assert.deepEqual(
    double.messages
      .filter(([selector]) => selector === 'adapter_command')
      .map((message) => JSON.parse(decodeURIComponent(message[3])))
      .filter(({ method }) => method === 'deleteClip')
      .map(({ args }) => args),
    [[track.expectedName, capture.slot]],
  );
});

// B3 (maintainer, 2026-09-22): from a Hold, the way back to a Song's restart is a
// tap on it in the Set List - it clears that Song's takes and lands on its
// bar 1. Next Song keeps them, as it always has.
test('a Set List tap clears the tapped Song\'s takes; Next Song keeps them', async (context) => {
  const { record, events, rigClips } = await occupiedSongTwoRuntime(context);
  const next = await requestRuntime(record, { method: 'POST', route: '/performance/next-song' });
  assert.equal(next.status, 202, JSON.stringify(next.body));
  assert.equal(rigClips.length, 1, 'Next Song leaves the take where it is');

  const back = await requestRuntime(record, { method: 'POST', route: '/performance/previous-song' });
  assert.equal(back.status, 202, JSON.stringify(back.body));
  const tapped = await requestRuntime(record, {
    method: 'POST', route: '/performance/select-song', body: { index: 1 },
  });
  assert.equal(tapped.status, 202, JSON.stringify(tapped.body));
  assert.deepEqual(rigClips, [], 'the tap cleared Song 2');
  assert.deepEqual(
    events.filter(({ type }) => type === 'takesCleared').map(({ songs, count }) => ({ songs, count })),
    [{ songs: ['Song 2'], count: 1 }],
  );
  const started = await requestRuntime(record, { method: 'POST', route: '/performance' });
  assert.equal(started.status, 202, JSON.stringify(started.body));
});

// B2 (2026-09-22, at the rig): the refusal read "hold Restart Set" while the
// big panel offered RESTART SONG, because Start stamped its blanket `reset`
// over the refusal's own recovery. And the recipe is two passes at most: takes
// that survive the clear are a real refusal, reported once, face and words
// agreeing.
test('takes that survive the clear refuse Start once, and the face matches the words', async (context) => {
  const { record, double, events, capture, track, counts } = await occupiedSongTwoRuntime(
    context,
    { stubborn: true },
  );

  const refused = await requestRuntime(record, { method: 'POST', route: '/performance' });
  assert.equal(refused.status, 409);
  assert.equal(refused.body.error, 'slot.capture_occupied');
  // Name WHICH Song holds them: not saying so is what made this read as a
  // dead end on the maintainer's Set, with the takes on Song 2 and the performer on 1.
  assert.equal(refused.body.message, 'Recorded takes on Song 2 — hold Restart Set, then Start');
  assert.equal(refused.body.details.recoveryAction, 'restart-set');
  assert.deepEqual(refused.body.details.occupiedCaptures, [{
    songId: 'song-2',
    source: capture.source,
    loop: capture.loop,
    laneId: capture.laneId,
    track: track.expectedName,
    slot: capture.slot,
  }]);
  assert.equal(adapterCommandCount(double.messages, 'deleteClip'), 1, 'one clear, then report');
  let state = (await requestRuntime(record, { route: '/state' })).body.state;
  assert.equal(state.hud.recoveryAction, 'restart-set', 'the panel offers what the words say');
  assert.ok(events.some(({ type, code, recoveryAction }) => (
    type === 'error' && code === 'slot.capture_occupied' && recoveryAction === 'restart-set'
  )));

  // 2026-09-08, at the rig: with the takes on the Song in hand the recovery is
  // Restart Song, not a whole-Setlist Reset.
  const onSongTwo = await requestRuntime(record, {
    method: 'POST', route: '/performance/select-song', body: { index: 1 },
  });
  assert.equal(onSongTwo.status, 202, JSON.stringify(onSongTwo.body));
  const preparationsBefore = counts.preparations;
  const refusedHere = await requestRuntime(record, { method: 'POST', route: '/performance' });
  assert.equal(refusedHere.status, 409);
  assert.equal(refusedHere.body.error, 'slot.capture_occupied');
  assert.equal(
    refusedHere.body.details.recoveryAction,
    'restart-song',
    'takes on the current Song are a Restart Song, not a whole-Setlist Reset',
  );
  assert.match(refusedHere.body.message, /Restart Song/u);
  assert.ok(counts.preparations >= preparationsBefore);
  state = (await requestRuntime(record, { route: '/state' })).body.state;
  assert.equal(state.hud.recoveryAction, 'restart-song');
});

// 2026-09-20, at the rig: "it worked when i just had one song but when i
// duplicated and made a total of four i got the error." Songs do not share
// rows - each bank stacks below the last (core/setup/slot-banks.js) - so the
// Session height a plan needs grows with the Setlist. The Set held the nine
// rows one Song needed; four needed sixteen, and the prepare died reading
// ARR-L1-MIDI/10 in the captureProbe phase. The rows were only ever created
// by provisionRig, which runs LATER, so a Set that already held the Loop
// lanes could never grow into its own plan.
test('a Setlist taller than the Session grows the Set instead of refusing the prepare', async (context) => {
  const plan = createStarterShow();
  plan.songs[0].sources = [{
    alias: 'Guitar',
    type: 'audio',
    sourceBankId: 'source-audio-1',
    loops: ['Guitar A'],
  }];
  plan.songs[0].parts[0].actions = [{
    id: 'record-guitar',
    type: 'recordLoop',
    bar: 1,
    durationBars: 1,
    source: 'Guitar',
    loop: 'Guitar A',
  }, {
    id: 'play-guitar',
    type: 'playLoop',
    bar: 2,
    durationBars: 3,
    source: 'Guitar',
    loop: 'Guitar A',
  }];
  // The maintainer's Set exactly: one Song, duplicated to four.
  for (const index of [2, 3, 4]) {
    const copy = structuredClone(plan.songs[0]);
    copy.id = `song-${index}`;
    copy.name = `Song ${index}`;
    copy.parts = copy.parts.map((part) => ({
      ...part,
      id: `${part.id}-song-${index}`,
      actions: part.actions.map((action) => ({ ...action, id: `${action.id}-song-${index}` })),
    }));
    copy.arrangement = copy.arrangement.map((entry) => ({
      ...entry,
      partId: `${entry.partId}-song-${index}`,
    }));
    plan.songs.push(copy);
  }
  const compiled = plan.songs.map((song) => compileSong(song, {
    schemaVersion: 2,
    rig: plan.rig,
  }));
  const provisioning = buildRigProvisioningPlan(plan.rig, compiled, { printEnabled: true });
  const banks = provisioning.slotBanks;
  const lastSong = banks.bySong[banks.songOrder.at(-1)];
  const firstSong = banks.bySong[banks.songOrder[0]];
  assert.ok(
    lastSong.captureSlots.some(({ slot }) => slot >= firstSong.height),
    'the fourth Song must sit below the rows the first one needs',
  );
  // The Set one Song fits in - short of the four-Song plan, as the maintainer's was.
  const startingScenes = firstSong.height;
  assert.ok(provisioning.requiredScenes > startingScenes);
  const capture = lastSong.captureSlots[0];
  const track = provisioning.tracks.find(({ alias }) => alias === capture.laneId);
  const directory = await mkdtemp(path.join(tmpdir(), 'arranger-runtime-short-session-'));
  const handoffFile = path.join(directory, 'server.json');
  const double = createMaxDouble({
    // The Loop lane already exists: this is a Set that was provisioned when
    // the Setlist was one Song long, not a fresh one.
    sourceTracks: [{ name: track.expectedName, type: track.type, index: 0 }],
    sceneCount: startingScenes,
  });
  const runtime = await runRuntime({
    Max: double.Max,
    handoffFile,
    serverPort: 0,
    installSignalHandlers: false,
    createPerformance: async (options) => createPerformanceDouble(options),
  });
  context.after(() => runtime.stop());
  const record = await readValidatedHandoff(handoffFile);
  double.handlers.get('plan_blob')(...Buffer.from(serializePlan(plan), 'utf8'));
  double.handlers.get('bridge_ready')(BRIDGE_BUILD, 'tempo', 120);
  double.messages.length = 0;

  const prepared = await requestRuntime(record, { method: 'POST', route: '/performance' });
  assert.notEqual(prepared.body?.error, 'slot.missing', JSON.stringify(prepared.body));
  assert.equal(prepared.status, 202, JSON.stringify(prepared.body));
  assert.ok(
    double.session.scenes >= provisioning.requiredScenes,
    `the Session grew to the plan's height (${double.session.scenes} of ${provisioning.requiredScenes})`,
  );
  // The guarantee has to land BEFORE the first read, or the batch that spans
  // the end of the Set rejects and takes the prepare with it.
  const order = double.messages
    .filter(([selector]) => selector === 'adapter_command')
    .map((message) => JSON.parse(decodeURIComponent(message[3])).method)
    .filter((method) => method === 'ensureSceneCount' || method === 'getSlots');
  assert.equal(order[0], 'ensureSceneCount', `scene count is made good first: ${order.join(', ')}`);
});

// V2 (maintainer, 2026-09-07): Restart Song exists because Reset was the only exit
// from the refusal above, and Reset returns to the top of the Setlist and
// deletes every take in it. At the rig on 2026-09-07 that meant redoing one
// Song cost the whole show. This proves the new control is narrower: it lands
// on the Song it started from, where Reset lands on the first.
test('Restart Song clears the current Song and stays on it, where Reset returns to the first', async (context) => {
  const plan = createStarterShow();
  const second = structuredClone(plan.songs[0]);
  second.id = 'song-2';
  second.name = 'Song 2';
  second.parts = second.parts.map((part) => ({
    ...part,
    id: `${part.id}-song-2`,
    actions: part.actions.map((action) => ({ ...action, id: `${action.id}-song-2` })),
  }));
  second.arrangement = second.arrangement.map((entry) => ({
    ...entry,
    partId: `${entry.partId}-song-2`,
  }));
  plan.songs.push(second);

  const directory = await mkdtemp(path.join(tmpdir(), 'arranger-runtime-restart-song-'));
  const handoffFile = path.join(directory, 'server.json');
  const double = createMaxDouble();
  const runtime = await runRuntime({
    Max: double.Max,
    handoffFile,
    serverPort: 0,
    installSignalHandlers: false,
    createPerformance: async (options) => createPerformanceDouble(options),
  });
  context.after(() => runtime.stop());
  const record = await readValidatedHandoff(handoffFile);
  double.handlers.get('plan_blob')(...Buffer.from(serializePlan(plan), 'utf8'));
  double.handlers.get('bridge_ready')(BRIDGE_BUILD, 'tempo', 120);

  // Move to the second Song, the way Next Song does.
  const selected = await requestRuntime(record, {
    method: 'POST', route: '/performance/select-song', body: { index: 1 },
  });
  assert.equal(selected.status, 202, JSON.stringify(selected.body));
  assert.equal(selected.body.result.songId, 'song-2');

  const restarted = await requestRuntime(record, {
    method: 'POST', route: '/performance/restart-song',
  });
  assert.equal(restarted.status, 202, JSON.stringify(restarted.body));
  assert.equal(restarted.body.result.restartedSong, true);
  assert.equal(
    restarted.body.result.clearedSongId,
    'song-2',
    'Restart Song must clear the Song it was called on, not the first one',
  );
  assert.equal(restarted.body.result.songId, 'song-2', 'and must stay on that Song');
  assert.equal(restarted.body.result.waitingForStart, true, 'landing ready for Start, not running');

  // The contrast that makes the control worth having.
  const reset = await requestRuntime(record, { method: 'POST', route: '/performance/reset' });
  assert.equal(reset.status, 202, JSON.stringify(reset.body));
  assert.equal(reset.body.result.songId, plan.songs[0].id, 'Reset returns to the first Song');
});

test('failed initial Start preserves evidence, never reports success, and remains stoppable/resettable', async (context) => {
  const directory = await mkdtemp(path.join(tmpdir(), 'arranger-runtime-failed-start-'));
  const handoffFile = path.join(directory, 'server.json');
  const { handlers, Max, messages } = createMaxDouble();
  const runtime = await runRuntime({
    Max,
    handoffFile,
    serverPort: 0,
    installSignalHandlers: false,
    journalDirectory: path.join(directory, 'journal'),
    createPerformance: async (options) => {
      const performance = await createPerformanceDouble(options);
      performance.start = async () => {
        throw failedInitialTransition();
      };
      return performance;
    },
  });
  context.after(() => runtime.stop());
  const record = await readValidatedHandoff(handoffFile);
  handlers.get('plan_blob')(...Buffer.from(serializePlan(EDITOR_PLAN), 'utf8'));
  handlers.get('bridge_ready')(BRIDGE_BUILD, 'tempo', 118);

  const refused = await requestRuntime(record, { method: 'POST', route: '/performance' });
  assert.equal(refused.status, 409, JSON.stringify(refused.body));
  assert.equal(refused.body.ok, undefined);
  assert.equal(refused.body.result, undefined);
  assert.equal(refused.body.error, 'transition.failed');
  assert.equal(refused.body.details.cause.code, 'transition.readback');
  assert.equal(refused.body.details.cause.details.track, 'ARR-Bus');
  assert.deepEqual(refused.body.rollbackErrors, [{
    code: 'monitor.readback',
    message: 'Monitor rollback failed',
    details: { track: 'ARR-S1-Audio' },
  }]);
  assert.equal(refused.body.details.circular, '[Circular]');
  assert.equal(messages.some(([selector]) => selector === 'performance_start'), false);

  let state = (await requestRuntime(record, { route: '/state' })).body.state;
  assert.equal(state.performance.status, 'error');
  assert.equal(state.performance.error.code, 'transition.failed');
  assert.equal(state.performance.error.details.cause.code, 'transition.readback');
  assert.equal(state.performance.error.recoveryAction, 'reset');
  assert.equal(state.hud.performanceState, 'Idle');
  assert.equal(state.hud.recoveryAction, 'reset');

  // The ordinary Stop endpoint is still safe with no surviving song engine.
  const stopped = await requestRuntime(record, { method: 'POST', route: '/performance/stop' });
  assert.equal(stopped.status, 202, JSON.stringify(stopped.body));

  // Global Reset repairs the failed Start and returns the same screen to Ready.
  const reset = await requestRuntime(record, { method: 'POST', route: '/performance/reset' });
  assert.equal(reset.status, 202, JSON.stringify(reset.body));
  state = (await requestRuntime(record, { route: '/state' })).body.state;
  assert.equal(state.performance.status, 'prepared');
  assert.equal(state.hud.performanceState, 'Ready');
  assert.equal(state.hud.recoveryAction, null);

  // Controller outcomes retain the same evidence instead of flattening it.
  const controllerFailure = await handlers.get('controller')('start');
  assert.equal(controllerFailure.performed, false);
  assert.equal(controllerFailure.code, 'transition.failed');
  assert.equal(controllerFailure.error.details.cause.code, 'transition.readback');
  assert.equal(controllerFailure.error.rollbackErrors[0].code, 'monitor.readback');

  await requestRuntime(record, { method: 'POST', route: '/performance/reset' });
  await requestRuntime(record, { method: 'POST', route: '/performance' });
  // The control internally named Panic must also stop rather than declining
  // solely because failed Start rollback removed the incoming engine.
  const panicked = await requestRuntime(record, {
    method: 'POST', route: '/control', body: { control: 'panic' },
  });
  assert.equal(panicked.status, 202, JSON.stringify(panicked.body));
});

test('lifecycle cues name the next tap through pause, Stop, and reset', async (context) => {
  const directory = await mkdtemp(path.join(tmpdir(), 'arranger-runtime-lifecycle-cues-'));
  const handoffFile = path.join(directory, 'server.json');
  const { handlers, Max } = createMaxDouble();
  const runtime = await runRuntime({
    Max,
    handoffFile,
    serverPort: 0,
    installSignalHandlers: false,
    createPerformance: async (options) => {
      const double = await createPerformanceDouble();
      double.occupiedCaptureSlotsBySong = options.allowOccupiedCaptureSlots === true
        ? { song: ['ARR-L1-Audio:0'] }
        : {};
      double.panic = async function panic() {
        this.state = 'Complete';
        // The real engine reports the terminal state over the HUD stream.
        options.onHudEvent?.({ type: 'showState', state: 'Complete', beat: 0 });
        return { panicked: true };
      };
      return double;
    },
  });
  context.after(() => runtime.stop());
  const record = await readValidatedHandoff(handoffFile);
  handlers.get('plan_blob')(...Buffer.from(serializePlan(EDITOR_PLAN), 'utf8'));
  handlers.get('bridge_ready')(BRIDGE_BUILD, 'tempo', 118);

  assert.equal((await requestRuntime(record, { method: 'POST', route: '/preflight' })).status, 200);
  assert.equal((await requestRuntime(record, { method: 'POST', route: '/performance' })).status, 202);
  assert.equal((await requestRuntime(record, { method: 'POST', route: '/performance/toggle' })).status, 202);
  const paused = (await requestRuntime(record, { route: '/state' })).body.state;
  assert.equal(paused.hud.performanceState, 'Paused');
  assert.equal(paused.hud.cue.text, 'Resume picks up exactly here · tap twice to stop');

  assert.equal((await requestRuntime(record, { method: 'POST', route: '/performance/toggle' })).status, 202);
  const stopped = await requestRuntime(record, {
    method: 'POST', route: '/control', body: { control: 'panic' },
  });
  assert.equal(stopped.status, 202);
  const complete = (await requestRuntime(record, { route: '/state' })).body.state;
  assert.equal(complete.hud.performanceState, 'Complete');
  assert.equal(complete.hud.cue.text, 'Tap to reset');
  assert.equal(complete.hud.takesPresent, false);

  // F12a: Reset is a fresh start — the rig is cleared and the strict
  // preflight runs, so Ready never reports takes or asks for a Clear rig.
  assert.equal((await requestRuntime(record, { method: 'POST', route: '/performance/reset' })).status, 202);
  const ready = (await requestRuntime(record, { route: '/state' })).body.state;
  assert.equal(ready.hud.performanceState, 'Ready');
  assert.equal(ready.hud.takesPresent, false);
  assert.equal(ready.hud.cue.text, 'Press Start for Song');
});

// F12a (maintainer, 2026-09-02): Reset is a fresh start. It stops whatever runs,
// deletes every recorded take (the /rig/clear hygiene), runs the strict
// preflight, and lands on Ready so the very next Start dispatches with no
// second preflight.
test('Reset clears the rig, runs a strict preflight, and the next Start needs no second preflight', async (context) => {
  const directory = await mkdtemp(path.join(tmpdir(), 'arranger-runtime-fresh-reset-'));
  const handoffFile = path.join(directory, 'server.json');
  const rigClips = [
    { track: 'ARR-L1-Audio', slot: 0, name: 'Loop 1 take' },
    { track: 'ARR-Print', slot: 2, name: 'Print take' },
  ];
  const { handlers, Max, messages } = createMaxDouble({
    sourceTracks: [
      { name: 'ARR-L1-Audio', type: 'audio', index: 0 },
      { name: 'ARR-Print', type: 'audio', index: 1 },
    ],
    rigClips,
  });
  const preparationModes = [];
  const stops = [];
  const runtime = await runRuntime({
    Max,
    handoffFile,
    serverPort: 0,
    installSignalHandlers: false,
    createPerformance: async (options) => {
      preparationModes.push(options.allowOccupiedCaptureSlots === true ? 'lenient' : 'strict');
      const double = await createPerformanceDouble();
      const stop = double.stop;
      double.stop = async function stopDouble() {
        stops.push(this.state);
        return stop.call(this);
      };
      return double;
    },
  });
  context.after(() => runtime.stop());
  const record = await readValidatedHandoff(handoffFile);
  handlers.get('plan_blob')(...Buffer.from(serializePlan(EDITOR_PLAN), 'utf8'));
  handlers.get('bridge_ready')(BRIDGE_BUILD, 'tempo', 118);
  const adapterCommands = (method) => messages
    .filter(([selector]) => selector === 'adapter_command')
    .map((message) => JSON.parse(decodeURIComponent(message[3])))
    .filter((command) => command.method === method);

  // Reset from Idle with takes in the rig.
  const reset = await requestRuntime(record, { method: 'POST', route: '/performance/reset' });
  assert.equal(reset.status, 202, JSON.stringify(reset.body));
  assert.equal(reset.body.result.ready, true);
  assert.deepEqual(
    adapterCommands('deleteClip').map(({ args }) => args),
    [['ARR-L1-Audio', 0], ['ARR-Print', 2]],
  );
  assert.deepEqual(rigClips, []);
  assert.deepEqual(preparationModes, ['strict']);
  let state = (await requestRuntime(record, { route: '/state' })).body.state;
  assert.equal(state.preflight.status, 'passed');
  assert.equal(state.performance.status, 'prepared');
  assert.equal(state.hud.performanceState, 'Ready');
  assert.equal(state.hud.takesPresent, false);
  assert.equal(state.hud.cue.text, 'Press Start for Song');

  // The next Start reuses the Reset preflight.
  const started = await requestRuntime(record, { method: 'POST', route: '/performance' });
  assert.equal(started.status, 202, JSON.stringify(started.body));
  assert.deepEqual(preparationModes, ['strict']);
  state = (await requestRuntime(record, { route: '/state' })).body.state;
  assert.equal(state.hud.performanceState, 'Running');

  // Reset while Running: stop, clear the declared takes, strict preflight,
  // Ready. PF3: over the bound Rig, Reset clears by the Songs' declared slots,
  // never the 32-slot scan; a clip in a slot no Song declares (this plan has
  // no Sources) is left for Preflight, which is where the scan now lives.
  rigClips.push({ track: 'ARR-L1-Audio', slot: 0, name: 'Stray clip' });
  const runningReset = await requestRuntime(record, { method: 'POST', route: '/performance/reset' });
  assert.equal(runningReset.status, 202, JSON.stringify(runningReset.body));
  assert.deepEqual(stops, ['Running']);
  assert.deepEqual(rigClips.map(({ name }) => name), ['Stray clip']);
  assert.equal(adapterCommands('deleteClip').length, 2);
  assert.deepEqual(preparationModes, ['strict', 'strict']);
  state = (await requestRuntime(record, { route: '/state' })).body.state;
  assert.equal(state.preflight.status, 'passed');
  assert.equal(state.performance.status, 'prepared');
  assert.equal(state.hud.performanceState, 'Ready');
  assert.equal(state.hud.takesPresent, false);
  assert.equal(
    adapterCommands('setSongTime').at(-1).args[0],
    0,
  );
  // Preflight is where the scan lives now: it removes the stray and, being a
  // rebuild boundary, leaves the Set unprepared for the next full build.
  const checked = await requestRuntime(record, { method: 'POST', route: '/rig/clear' });
  assert.equal(checked.status, 200, JSON.stringify(checked.body));
  assert.deepEqual(rigClips, []);
  assert.equal(adapterCommands('deleteClip').length, 3);
  state = (await requestRuntime(record, { route: '/state' })).body.state;
  assert.equal(state.preflight.status, 'not_run');
});

// F12h: selectSong(index) — a jump to any song of the set. From Idle it
// prepares that song and lands Ready; from Running it stops first. Out of
// range is a 422.
test('select-song prepares any song of the set from Idle and stops a running set first', async (context) => {
  const directory = await mkdtemp(path.join(tmpdir(), 'arranger-runtime-select-song-'));
  const handoffFile = path.join(directory, 'server.json');
  const { handlers, Max } = createMaxDouble();
  const stops = [];
  const runtime = await runRuntime({
    Max,
    handoffFile,
    serverPort: 0,
    installSignalHandlers: false,
    createPerformance: async (options) => {
      const double = await createPerformanceDouble(options);
      const stop = double.stop;
      double.stop = async function stopDouble() {
        stops.push(this.snapshot().songId);
        return stop.call(this);
      };
      return double;
    },
  });
  context.after(() => runtime.stop());
  const record = await readValidatedHandoff(handoffFile);
  const threeSongs = structuredClone(EDITOR_PLAN);
  threeSongs.songs.push(
    { ...structuredClone(EDITOR_PLAN.songs[0]), id: 'song-2', name: 'Song 2' },
    { ...structuredClone(EDITOR_PLAN.songs[0]), id: 'song-3', name: 'Song 3' },
  );
  handlers.get('plan_blob')(...Buffer.from(serializePlan(threeSongs), 'utf8'));
  handlers.get('bridge_ready')(BRIDGE_BUILD, 'tempo', 118);

  const third = await requestRuntime(record, {
    method: 'POST', route: '/performance/select-song', body: { index: 2 },
  });
  assert.equal(third.status, 202, JSON.stringify(third.body));
  assert.equal(third.body.result.songId, 'song-3');
  assert.equal(third.body.result.waitingForStart, true);
  let state = (await requestRuntime(record, { route: '/state' })).body.state;
  assert.equal(state.performance.status, 'prepared');
  assert.equal(state.hud.performanceState, 'Ready');
  assert.equal(state.hud.show.index, 3);
  assert.equal(state.hud.show.songId, 'song-3');
  assert.deepEqual(state.hud.setList.sets[0].songs.map(({ name }) => name), ['Song', 'Song 2', 'Song 3']);
  assert.deepEqual(stops, []);

  assert.equal((await requestRuntime(record, { method: 'POST', route: '/performance' })).status, 202);
  state = (await requestRuntime(record, { route: '/state' })).body.state;
  assert.equal(state.hud.performanceState, 'Running');

  const first = await requestRuntime(record, {
    method: 'POST', route: '/performance/select-song', body: { index: 0 },
  });
  assert.equal(first.status, 202, JSON.stringify(first.body));
  assert.equal(first.body.result.songId, 'song');
  assert.deepEqual(stops, ['song-3']);
  state = (await requestRuntime(record, { route: '/state' })).body.state;
  assert.equal(state.hud.performanceState, 'Ready');
  assert.equal(state.hud.show.index, 1);

  const outside = await requestRuntime(record, {
    method: 'POST', route: '/performance/select-song', body: { index: 5 },
  });
  assert.equal(outside.status, 422);
  assert.equal(outside.body.error, 'song_selection.range');
});

// T1 (the maintainer at the S2R walk, 2026-09-09: "we should always be ready"): a Set
// opens Ready. Nothing prepared at open before, so the rail's "is the Rig
// bound" guard toasted "Monitor needs a prepared Set" until Preflight,
// Restart Set or a first Start. The runtime now prepares once, leniently,
// when a valid plan and a ready bridge meet over a stopped transport.
async function openSet(context, {
  label,
  createPerformance,
  rigClipsFor = () => [],
  starterFallbackMs = 60_000,
} = {}) {
  const plan = monitorRailPlan();
  const compiled = plan.songs.map((song) => compileSong(song, { schemaVersion: 2, rig: plan.rig }));
  const provisioning = buildRigProvisioningPlan(plan.rig, compiled, { printEnabled: true });
  const sourceTracks = provisioning.tracks.map(({ expectedName, type, role }, index) => ({
    name: expectedName, type, index, deviceCount: role === 'Source' && type === 'midi' ? 1 : 0,
  }));
  const directory = await mkdtemp(path.join(tmpdir(), `arranger-runtime-open-${label}-`));
  const handoffFile = path.join(directory, 'server.json');
  const double = createMaxDouble({
    sourceTracks,
    rigClips: rigClipsFor(provisioning),
    transportPlaying: false,
  });
  const posts = [];
  double.Max.post = (message) => posts.push(String(message));
  const creations = [];
  const runtime = await runRuntime({
    Max: double.Max,
    handoffFile,
    serverPort: 0,
    installSignalHandlers: false,
    starterFallbackMs,
    createPerformance: async (options) => {
      creations.push(options);
      return (createPerformance ?? createPerformanceDouble)(options);
    },
  });
  context.after(() => runtime.stop());
  const record = await readValidatedHandoff(handoffFile);
  const events = [];
  const websocket = new WebSocket(
    `ws://${record.host}:${record.port}/events`,
    ['arranger-v1', `auth.${record.token}`],
    { origin: record.origin },
  );
  websocket.on('message', (data) => events.push(JSON.parse(String(data))));
  await new Promise((resolve, reject) => {
    websocket.once('open', resolve);
    websocket.once('error', reject);
  });
  context.after(() => websocket.close());
  return {
    ...double,
    creations,
    events,
    plan,
    posts,
    provisioning,
    record,
    planBlob: () => double.handlers.get('plan_blob')(...Buffer.from(serializePlan(plan), 'utf8')),
    bridgeReady: () => double.handlers.get('bridge_ready')(BRIDGE_BUILD, 'tempo', 120),
    clock: () => double.handlers.get('transport_tick')(0, Date.now()),
    state: async () => (await requestRuntime(record, { route: '/state' })).body.state,
    preflightEvents: () => events.filter(({ type }) => type === 'preflight').map(({ status }) => status),
  };
}

// Plan, bridge and transport clock arrive in any order at a Set open; the last
// of the three fires the prepare.
for (const order of [['plan', 'bridge', 'clock'], ['clock', 'bridge', 'plan'], ['plan', 'clock', 'bridge']]) {
  test(`T1: a Set opened ${order.join(', ')} prepares once, leniently, and arrives Ready with the rail bound`, async (context) => {
    const set = await openSet(context, { label: order.join('-') });
    const arrive = { plan: set.planBlob, bridge: set.bridgeReady, clock: set.clock };
    for (const input of order.slice(0, 2)) arrive[input]();
    await new Promise((resolve) => setTimeout(resolve, 30));
    const halfOpen = await set.state();
    assert.equal(halfOpen.hud.monitor.bound, false, 'the rail is unbound until the Rig is');
    assert.equal(set.creations.length, 0, `nothing prepares before the ${order[2]}`);
    arrive[order[2]]();

    await waitFor(() => set.preflightEvents().includes('prepared'), 3_000);
    assert.equal(set.creations.length, 1, 'one prepare at open');
    assert.equal(set.creations[0].allowOccupiedCaptureSlots, true, 'the open prepare is lenient');
    const ready = await set.state();
    assert.equal(ready.hud.performanceState, 'Ready');
    assert.equal(ready.hud.monitor.bound, true);
    assert.equal(ready.performance.status, 'prepared');
    assert.equal(ready.preflight.status, 'not_run', 'prepared, not checked: Start runs the song preflight');
    assert.ok(
      set.events.some(({ type, status }) => type === 'setupMetric' && status === 'started'),
      'connected HUDs saw the Preparing state',
    );
    assert.deepEqual(set.preflightEvents(), ['prepared'], 'exactly one terminating event');
    assert.equal(set.events.some(({ type }) => type === 'error'), false, 'no toast');
    assert.equal(adapterCommandCount(set.messages, 'play'), 0, 'no control was sent');

    // Arm-once: a bridge that readies again does not prepare again.
    set.bridgeReady();
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(set.creations.length, 1);
  });
}

test('T1: a Set saved with takes still opens Ready — the open prepare never refuses on occupied capture slots', async (context) => {
  const set = await openSet(context, {
    label: 'takes',
    rigClipsFor: (provisioning) => {
      const capture = Object.values(provisioning.slotBanks.bySong)[0].captureSlots[0];
      const track = provisioning.tracks.find(({ alias }) => alias === capture.laneId);
      return [{ track: track.expectedName, slot: capture.slot, name: `${capture.loop} · take 1` }];
    },
  });
  set.planBlob();
  set.bridgeReady();
  set.clock();
  await waitFor(() => set.preflightEvents().length > 0, 3_000);
  assert.deepEqual(set.preflightEvents(), ['prepared']);
  const ready = await set.state();
  assert.equal(ready.hud.performanceState, 'Ready');
  assert.equal(ready.hud.monitor.bound, true);
  assert.equal(set.events.some(({ type }) => type === 'error'), false);
});

test('T1: a failed open prepare leaves Idle with no toast, the editor panel red and the reason in the Max window', async (context) => {
  const set = await openSet(context, {
    label: 'failed',
    createPerformance: async () => {
      throw new AdapterError('preflight.song', 'prepared song bank failed preflight', {
        songId: 'song',
        recoveryAction: 'reset',
        issues: [{ code: 'track.missing', track: 'ARR-S1-Audio' }],
      });
    },
  });
  set.planBlob();
  set.bridgeReady();
  set.clock();
  await waitFor(() => set.preflightEvents().length > 0, 3_000);
  assert.deepEqual(set.preflightEvents(), ['not_run'], 'the terminating event says nothing was checked');
  assert.equal(set.events.some(({ type }) => type === 'error'), false, 'no toast, even with a recovery action');
  const idle = await set.state();
  assert.equal(idle.hud.performanceState, 'Idle');
  assert.equal(idle.hud.monitor.bound, false);
  assert.equal(idle.performance.status, 'idle');
  // The editor's setup panel is red on preflight 'failed' and lists its errors.
  assert.equal(idle.preflight.status, 'failed');
  assert.equal(idle.preflight.errors[0].code, 'preflight.song');
  assert.ok(set.posts.some((line) => /prepare on open/iu.test(line) && /preflight\.song/u.test(line)), set.posts.join('\n'));
});

test('T1: the provisional or blank starter never prepares on open', async (context) => {
  const provisional = await openSet(context, { label: 'provisional', starterFallbackMs: 10 });
  provisional.bridgeReady();
  provisional.clock();
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.equal((await provisional.state()).planStatus, 'provisional');
  const blank = await openSet(context, { label: 'blank' });
  blank.handlers.get('plan_blob')(0);
  blank.bridgeReady();
  blank.clock();
  await new Promise((resolve) => setTimeout(resolve, 80));
  for (const set of [provisional, blank]) {
    assert.equal(set.creations.length, 0);
    assert.equal(set.events.some(({ type }) => type === 'setupMetric'), false);
    assert.equal(adapterCommandCount(set.messages, 'getTransport'), 0, 'not even asked');
  }
});

test('T1: a Start or a Monitor tap inside the open prepare waits for it instead of refusing', async (context) => {
  const release = deferred();
  const set = await openSet(context, {
    label: 'window',
    createPerformance: async (options) => {
      await release.promise;
      return createPerformanceDouble(options);
    },
  });
  set.planBlob();
  set.bridgeReady();
  set.clock();
  await waitFor(() => set.creations.length === 1, 3_000);
  const monitor = requestRuntime(set.record, {
    method: 'POST', route: '/control', body: { control: 'monitor', midi: 'source-midi-1', audio: [] },
  });
  const start = requestRuntime(set.record, { method: 'POST', route: '/performance' });
  await new Promise((resolve) => setTimeout(resolve, 50));
  release.resolve();
  const [monitored, started] = await Promise.all([monitor, start]);
  assert.equal(monitored.status, 202, JSON.stringify(monitored.body));
  assert.ok([200, 202].includes(started.status), JSON.stringify(started.body));
  assert.equal(set.creations.length, 1, 'Start used the Rig the open bound');
  assert.equal((await set.state()).hud.performanceState, 'Running');
});

test('S3R: the Chrome tab finder never runs off macOS and reads only "reused" as found', async () => {
  const { chromeEditorTabScript, reuseChromeEditorTab } = await import('../device/src/editor-tab.mjs');
  assert.equal(await reuseChromeEditorTab('http://127.0.0.1:1/editor/#token=a', { platform: 'linux' }), false);
  const answer = (stdout, error = null) => (command, args, options, done) => done(error, stdout);
  assert.equal(await reuseChromeEditorTab('u', { platform: 'darwin', run: answer('reused\n') }), true);
  assert.equal(await reuseChromeEditorTab('u', { platform: 'darwin', run: answer('none\n') }), false);
  assert.equal(await reuseChromeEditorTab('u', { platform: 'darwin', run: answer('', new Error('no')) }), false);
  const script = chromeEditorTabScript('http://127.0.0.1:47655/editor/#token="x"');
  assert.match(script, /if application "Google Chrome" is not running then return "none"/u);
  assert.match(script, /set URL of t to "http:\/\/127\.0\.0\.1:47655\/editor\/#token=\\"x\\""/u);
});
