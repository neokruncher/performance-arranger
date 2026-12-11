import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import {
  ACTION_PARAMETER_SPECS,
  MENU_PARAMETER_SPECS,
} from '../../device/src/controller-params.js';
import { BRIDGE_BUILD, SERVER_BUILD, SHELL_BUILD } from '../../device/src/builds.js';
import { REPO_ROOT, TEST_SET } from './config.mjs';
import { loadArranger, releaseArrangerAndReset } from './live.mjs';
import { getLivePreflight } from './preflight.mjs';
import { RealLiveAdapter } from './real-live-adapter.mjs';
import {
  requestRuntime,
  waitForHealthyRuntime,
  waitForRuntimeHandoff,
} from './shell-runtime.mjs';
import { STAGING_MODES, stageAuthorized } from './staging.mjs';

const TEST_DEVICE = path.join(REPO_ROOT, 'device', 'build', 'Arranger-test.amxd');
const TEST_BUNDLE = path.join(REPO_ROOT, 'device', 'build', 'arranger.test.bundle.mjs');
const CONTROL_TRACK = 'ARR-Control';
const WAIT_MS = 15_000;

const CONTROLLER_PLAN = {
  schemaVersion: 1,
  name: 'Controller proof',
  songs: [{
    id: 'controller-proof',
    name: 'Controller proof',
    bpm: 120,
    timeSig: { num: 4, den: 4 },
    sources: [],
    assets: [],
    parts: [{
      id: 'part',
      name: 'Part',
      bars: 2,
      actions: [
        // PFR housekeeping (2026-09-09): real targets. The M14 plan named bare
        // aliases, which the bridge cannot resolve on real Live; the control
        // track's own mixer parameters exist in every session and are reset
        // with the track.
        // S3b: automation sits on a row, and a Ramp carries both ends.
        { id: 'filter', type: 'setParam', bar: 1, target: 'ARR-Control/Volume', value: 0.25, row: 0 },
        {
          id: 'drive', type: 'rampParam', bar: 2, durationBars: 1, target: 'ARR-Control/Pan', from: 0.5, to: 0.75, row: 1,
        },
      ],
    }],
    arrangement: ['part'],
    transition: { mode: 'wait' },
  }],
};

CONTROLLER_PLAN.songs.push({
  ...structuredClone(CONTROLLER_PLAN.songs[0]),
  id: 'controller-proof-2',
  name: 'Controller proof 2',
  parts: [{
    ...structuredClone(CONTROLLER_PLAN.songs[0].parts[0]),
    id: 'part-2',
  }],
  arrangement: ['part-2'],
});

function delay(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

async function waitForController(record, predicate) {
  const deadline = Date.now() + WAIT_MS;
  let last;
  while (Date.now() < deadline) {
    const response = await requestRuntime(record, { route: '/state' });
    last = response.body?.state?.controller;
    if (last && predicate(last)) return last;
    await delay(30);
  }
  throw new Error(`controller state did not arrive: ${JSON.stringify(last)}`);
}

test('M14 proves generic MIDI parameters and the standard Push bank in Live without Push', {
  timeout: 150_000,
}, async () => {
  const preflight = await getLivePreflight(TEST_SET);
  assert.deepEqual(preflight.reasons, []);
  assert.equal(preflight.authorized, true);
  const testDeviceBytes = await readFile(TEST_DEVICE);
  for (const marker of [SHELL_BUILD, SERVER_BUILD, BRIDGE_BUILD, '/cmd', 'live.banks']) {
    assert.equal(testDeviceBytes.includes(Buffer.from(marker)), true, `harness device is missing ${marker}`);
  }

  let adapter;
  let staging;
  try {
    staging = await stageAuthorized({
      mode: STAGING_MODES.DEVELOPMENT_TEST,
      expectedSetPath: TEST_SET,
    });
    const startedAt = Date.now();
    await loadArranger(TEST_SET);
    const record = await waitForRuntimeHandoff({ notBeforeUnixMs: startedAt });
    const runtime = await waitForHealthyRuntime(record, 30_000);
    assert.equal(runtime.harnessCommands, true);
    adapter = new RealLiveAdapter(record);

    const accepted = await requestRuntime(record, {
      method: 'PUT',
      route: '/plan',
      body: CONTROLLER_PLAN,
    });
    assert.equal(accepted.status, 200);
    const track = await adapter.inspectTrack(CONTROL_TRACK);
    const expectedNames = [
      ...ACTION_PARAMETER_SPECS.map(({ name }) => name),
      // S2g: the Monitor menu is a parameter of the device too.
      ...MENU_PARAMETER_SPECS.map(({ name }) => name),
    ];
    const device = track.devices.find(({ parameters }) => (
      expectedNames.every((name) => parameters.some(({ originalName }) => originalName === name))
    ));
    assert.ok(device, 'Arranger control device did not expose its stable parameters');
    // Live's LOM enumerates Max device parameters by name. The controller-bank
    // order is independently owned and contract-tested through live.banks.
    assert.deepEqual(
      device.parameters
        .map(({ originalName }) => originalName)
        .filter((name) => expectedNames.includes(name)),
      [...expectedNames].sort(),
    );

    const pressAction = async (spec) => {
      const before = (await requestRuntime(record, { route: '/state' }))
        .body.state.controller.observedAtUnixMs ?? 0;
      const target = `${CONTROL_TRACK}/${device.name}/${spec.name}`;
      await adapter.setParam(target, 1);
      const state = await waitForController(record, (controller) => (
        controller.observedAtUnixMs > before
        && controller.last?.verb === spec.verb
      ));
      await adapter.setParam(target, 0);
      return state.last;
    };

    for (const spec of ACTION_PARAMETER_SPECS.slice(0, 5)) {
      const result = await pressAction(spec);
      if (spec.verb === 'previous') {
        assert.equal(result.performed, false);
        assert.equal(result.code, 'song_navigation.first');
        assert.match(result.declineReason, /Already at the first Song/iu);
      } else {
        assert.equal(result.performed, true, `${spec.name}: ${result.declineReason ?? ''}`);
      }
    }

    const startedSecond = await pressAction(ACTION_PARAMETER_SPECS[0]);
    assert.equal(startedSecond.performed, true);
    for (const spec of ACTION_PARAMETER_SPECS.slice(5)) {
      const result = await pressAction(spec);
      if (result.performed) assert.notEqual(result.result, undefined);
      else assert.ok(result.declineReason.length > 0);
    }

    // PFR housekeeping (2026-09-09): the bank now holds Restart Set and Panic,
    // both of which leave the show stopped, and a manual param is declined
    // Panel compaction (2026-10-02): the Param dials are gone from the device,
    // so there is no dial to turn here any more.
  } finally {
    if (adapter) await adapter.stop().catch(() => {});
    await releaseArrangerAndReset(TEST_SET);
    await staging?.restoreProduction();
  }
});
