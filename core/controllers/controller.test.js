import assert from 'node:assert/strict';
import test from 'node:test';
import { AdapterError } from '../adapter/adapter.js';
import { FakeLive } from '../adapter/fake-live.js';
import { compileSong } from '../compile/compile.js';
import { normalizePlan } from '../model/normalize.js';
import { PerformanceEngine } from '../sched/state-machine.js';
import {
  CONTROLLER_VERBS,
  ControllerAdapter,
  planParameterAliases,
} from './controller.js';

test('ControllerAdapter routes every surface verb through one action seam', async () => {
  const calls = [];
  const actions = {
    start: async () => calls.push(['start']),
    toggle: async () => calls.push(['toggle']),
    reset: async () => calls.push(['reset']),
    previousSong: async () => calls.push(['previous']),
    nextSong: async () => calls.push(['next']),
    hold: async () => calls.push(['hold']),
    continue: async () => calls.push(['continue']),
    skip: async () => calls.push(['skip']),
    cancelRecording: async () => calls.push(['cancel']),
    reRecordLast: async () => calls.push(['rerecord']),
    panic: async () => calls.push(['panic']),
    triggerAsset: async (alias) => calls.push(['asset', alias]),
    manualParamChange: async (alias, value) => calls.push(['param', alias, value]),
    soundCheck: async (enabled) => calls.push(['soundcheck', enabled]),
    monitor: async (selection) => calls.push(['monitor', selection]),
    laneMute: async (source, muted) => calls.push(['laneMute', source, muted]),
  };
  const controller = new ControllerAdapter({ actions });
  const outcomes = await Promise.all([
    controller.start(),
    controller.toggle(),
    controller.reset(),
    controller.previous(),
    controller.next(),
    controller.hold(),
    controller.continue(),
    controller.skip(),
    controller.cancel(),
    controller.rerecord(),
    controller.panic(),
    controller.asset('Hit'),
    controller.param('Filter', 0.75),
    controller.dispatch({ verb: 'soundcheck', enabled: true }),
    controller.dispatch({ verb: 'monitor', midi: 'source-midi-3', audio: ['source-audio-1'] }),
    controller.dispatch({ verb: 'laneMute', source: 'Guitar', muted: true }),
  ]);
  // V7: `restartsong` joins the table. `cancel` and `rerecord` stay in it on
  // purpose — V2 and V7 removed their controls from the HUD, the device panel
  // and the Push banks, and the maintainer's ruling of 2026-09-06 was that the engine
  // paths remain reachable. A verb here is a path, not a button.
  assert.deepEqual(CONTROLLER_VERBS, [
    'start', 'toggle', 'reset', 'previous', 'next', 'restartsong',
    'hold', 'continue', 'skip', 'cancel', 'rerecord', 'panic', 'asset', 'param',
    // PF4: the Ready-only sound check; S2e keeps the verb for Push's button.
    'soundcheck',
    // S2e: the monitor rail's Source selection.
    'monitor',
    // Maintainer, 2026-09-25/30: a HUD lane's mute.
    'laneMute',
  ]);
  assert.equal(outcomes.every(({ performed }) => performed), true);
  assert.deepEqual(calls, [
    ['start'],
    ['toggle'],
    ['reset'],
    ['previous'],
    ['next'],
    ['hold'],
    ['continue'],
    ['skip'],
    ['cancel'],
    ['rerecord'],
    ['panic'],
    ['asset', 'Hit'],
    ['param', 'Filter', 0.75],
    ['soundcheck', true],
    ['monitor', { midi: 'source-midi-3', audio: ['source-audio-1'] }],
    ['laneMute', 'Guitar', true],
  ]);
});

test('S2e: a monitor selection that is not one MIDI id or null plus an audio id list is declined before the actions', async () => {
  const calls = [];
  const controller = new ControllerAdapter({ actions: { monitor: async (selection) => calls.push(selection) } });
  for (const command of [
    { verb: 'monitor', midi: 3, audio: [] },
    { verb: 'monitor', midi: 'source-midi-1', audio: 'source-audio-1' },
    { verb: 'monitor', midi: null, audio: [1] },
  ]) {
    const declined = await controller.dispatch(command);
    assert.equal(declined.performed, false, JSON.stringify(command));
    assert.equal(declined.code, 'controller.monitor_selection');
  }
  // A missing field is the empty selection for that column, never a refusal.
  const cleared = await controller.dispatch({ verb: 'monitor' });
  assert.equal(cleared.performed, true);
  assert.deepEqual(calls, [{ midi: null, audio: [] }]);
});

test('PF4: Sound Check without a boolean is declined before it reaches the actions', async () => {
  const calls = [];
  const controller = new ControllerAdapter({ actions: { soundCheck: async (enabled) => calls.push(enabled) } });
  const declined = await controller.dispatch({ verb: 'soundcheck', enabled: 'yes' });
  assert.equal(declined.performed, false);
  assert.equal(declined.code, 'controller.sound_check_enabled');
  assert.deepEqual(calls, []);
});

test('controller refusals are visible and invalid inputs never reach the actions', async () => {
  const controller = new ControllerAdapter({
    actions: {
      hold() {
        const error = new Error('Hold requires Running');
        error.code = 'engine.hold_state';
        throw error;
      },
      cancelRecording: async () => false,
    },
  });
  for (const outcome of [
    await controller.hold(),
    await controller.cancel(),
    await controller.asset(''),
    await controller.param('Macro', Number.NaN),
    await controller.dispatch({ verb: 'bogus' }),
  ]) {
    assert.equal(outcome.performed, false);
    assert.ok(outcome.declineReason.length > 0);
  }
  assert.equal((await controller.hold()).code, 'engine.hold_state');
  assert.equal((await controller.cancel()).declineReason, 'There is no active recording to cancel');
});

test('controller failure outcomes retain structured nested adapter evidence', async () => {
  const controller = new ControllerAdapter({
    actions: {
      start() {
        throw new AdapterError('transition.failed', 'Initial transition failed', {
          cause: new AdapterError('transition.readback', 'Bus mute read-back failed', {
            track: 'ARR-Bus',
          }),
          rollbackErrors: [new AdapterError('monitor.readback', 'Monitor rollback failed', {
            track: 'ARR-S1-Audio',
          })],
        });
      },
    },
  });

  const outcome = await controller.start();
  assert.equal(outcome.performed, false);
  assert.equal(outcome.code, 'transition.failed');
  assert.equal(outcome.declineReason, 'Initial transition failed');
  assert.deepEqual(outcome.error.details.cause, {
    code: 'transition.readback',
    message: 'Bus mute read-back failed',
    details: { track: 'ARR-Bus' },
  });
  assert.deepEqual(outcome.error.rollbackErrors, [{
    code: 'monitor.readback',
    message: 'Monitor rollback failed',
    details: { track: 'ARR-S1-Audio' },
  }]);
});

test('controller parameter changes hold as manual overrides until explicit automation', async () => {
  const show = normalizePlan({
    schemaVersion: 1,
    name: 'Controller test',
    songs: [{
      id: 'controller-test',
      name: 'Controller test',
      bpm: 120,
      timeSig: { num: 4, den: 4 },
      sources: [],
      assets: [{ alias: 'Hit', kind: 'oneShot', quantization: 'beat' }],
      parts: [{
        id: 'part',
        name: 'Part',
        bars: 2,
        actions: [
          { id: 'macro', type: 'setParam', bar: 2, target: 'Filter', value: 0.2 },
          { id: 'second', type: 'rampParam', bar: 2, durationBars: 1, target: 'Drive', to: 0.5 },
        ],
      }],
      arrangement: ['part'],
      transition: { mode: 'wait' },
    }],
  });
  assert.deepEqual(planParameterAliases(show), ['Filter', 'Drive']);
  const fake = new FakeLive({ tempo: 120 });
  await fake.defineParam('Filter', 0, 1, 0);
  await fake.defineParam('Drive', 0, 1, 0);
  await fake.createAssetSlot('Hit');
  const compiled = compileSong(show.songs[0]);
  const engine = new PerformanceEngine({ adapter: fake, compiled });
  const controller = new ControllerAdapter({ actions: engine });

  const changed = await controller.param('Filter', 0.7);
  assert.equal(changed.performed, true);
  assert.equal(await fake.getParam('Filter'), 0.7);
  assert.equal(engine.scheduler.manualOverrides.has('Filter'), true);

  const event = engine.scheduler.events.find(({ actionId }) => actionId === 'macro');
  engine.scheduler.stageTimed({ event, targetBeat: 4 }, 0);
  await engine.scheduler.processTimed({ ...(await fake.getTransport()), beats: 4 });
  assert.equal(await fake.getParam('Filter'), 0.2);
  assert.equal(engine.scheduler.manualOverrides.has('Filter'), false);

  const asset = await controller.asset('Hit');
  assert.equal(asset.performed, true);
  assert.equal(asset.result.isTriggered, true);
});
