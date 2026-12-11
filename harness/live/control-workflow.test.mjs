import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { compileSong } from '../../core/compile/compile.js';
import { planRigFromProfile } from '../../core/model/migrate.js';
import { normalizePlan } from '../../core/model/normalize.js';
import { provisionRig } from '../../core/setup/provision.js';
import { STANDARD_RIG_PROFILE } from '../../core/setup/rig-profile.js';
import { REPO_ROOT, TEST_SET } from './config.mjs';
import { loadArranger, releaseArrangerAndReset } from './live.mjs';
import { getLivePreflight, waitForSettledHeartbeat } from './preflight.mjs';
import { RealLiveAdapter } from './real-live-adapter.mjs';
import {
  requestRuntime as requestRuntimeBase,
  waitForHealthyRuntime,
  waitForRuntimeHandoff,
} from './shell-runtime.mjs';
import { STAGING_MODES, stageAuthorized } from './staging.mjs';

const TEST_DEVICE = path.join(REPO_ROOT, 'device', 'build', 'Arranger-test.amxd');
const TEST_BUNDLE = path.join(REPO_ROOT, 'device', 'build', 'arranger.test.bundle.mjs');

const delay = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));
const requestRuntime = (record, options) => requestRuntimeBase(record, {
  timeoutMs: 30_000,
  ...options,
});

const song = (id, name) => ({
  id,
  name,
  bpm: 120,
  timeSig: { num: 4, den: 4 },
  captureMetronome: 'off',
  sources: [],
  assets: [],
  parts: [{ id: `${id}-part`, name: 'Part', bars: 16, actions: [] }],
  arrangement: [`${id}-part`],
  transition: { mode: 'wait' },
});

const CONTROL_SHOW = {
  schemaVersion: 1,
  name: 'Primary control proof',
  songs: [song('song-1', 'Song 1'), song('song-2', 'Song 2')],
};

async function cleanup() {
  await releaseArrangerAndReset(TEST_SET);
}

test('primary controls keep deterministic Live transport and selected-Song state', {
  timeout: 120_000,
}, async () => {
  // G3 (2026-09-16), boot 29: this used to read the heartbeat at one instant and
  // assert on it. The instant it reads is the one the PREVIOUS test's teardown
  // chose - shutting the runtime down and resetting the Set is exactly what
  // makes the observer miss a beat - so S2f was refused with "observer heartbeat
  // is stale" before it did anything, run alone as well as in a shared session.
  // Wait for the heartbeat to settle, then assert the same thing. Nothing about
  // what this suite proves has changed; it no longer asks at the worst moment.
  await waitForSettledHeartbeat();
  // G3: see the note on the first test. Settle before asking.
  await waitForSettledHeartbeat();
  const gate = await getLivePreflight(TEST_SET);
  assert.equal(gate.authorized, true, `BLOCKED: ${gate.reasons.join('; ')}`);

  let adapter;
  let staging;
  try {
    staging = await stageAuthorized({
      mode: STAGING_MODES.DEVELOPMENT_TEST,
      expectedSetPath: TEST_SET,
    });
    const loadedAt = Date.now();
    await loadArranger(TEST_SET);
    const record = await waitForRuntimeHandoff({ notBeforeUnixMs: loadedAt });
    await waitForHealthyRuntime(record, 30_000);
    adapter = new RealLiveAdapter(record);

    const accepted = await requestRuntime(record, {
      method: 'PUT', route: '/plan', body: CONTROL_SHOW,
    });
    assert.equal(accepted.status, 200);

    const idleToggle = await requestRuntime(record, {
      method: 'POST', route: '/performance/toggle',
    });
    assert.equal(idleToggle.status, 409);
    assert.match(idleToggle.body.message, /press Start first/iu);

    assert.equal((await requestRuntime(record, {
      method: 'POST', route: '/preflight',
    })).status, 200);
    assert.equal((await requestRuntime(record, {
      method: 'POST', route: '/performance',
    })).status, 202);
    let transport = await adapter.getTransport();
    assert.equal(transport.isPlaying, true);
    assert.ok(transport.beats < 2, `Start did not begin near zero: ${transport.beats}`);

    const duplicateStart = await requestRuntime(record, {
      method: 'POST', route: '/performance',
    });
    assert.equal(duplicateStart.status, 409);
    assert.match(duplicateStart.body.message, /already running/iu);

    await delay(500);
    const beforePause = await adapter.getTransport();
    const paused = await requestRuntime(record, {
      method: 'POST', route: '/performance/toggle',
    });
    assert.equal(paused.status, 202);
    assert.equal(paused.body.result.action, 'paused');
    const pausedAt = await adapter.getTransport();
    assert.equal(pausedAt.isPlaying, false);
    assert.ok(pausedAt.beats >= beforePause.beats);
    await delay(500);
    transport = await adapter.getTransport();
    assert.equal(transport.isPlaying, false);
    assert.ok(Math.abs(transport.beats - pausedAt.beats) < 0.05);

    const pausedRerecord = await requestRuntime(record, {
      method: 'POST', route: '/control', body: { control: 'rerecord' },
    });
    assert.equal(pausedRerecord.status, 422);
    assert.match(pausedRerecord.body.message, /only while a Song is running/iu);

    const resumed = await requestRuntime(record, {
      method: 'POST', route: '/performance/toggle',
    });
    assert.equal(resumed.status, 202, JSON.stringify(resumed.body));
    assert.equal(resumed.body.result.action, 'resumed');
    await delay(500);
    transport = await adapter.getTransport();
    assert.equal(transport.isPlaying, true);
    assert.ok(transport.beats > pausedAt.beats + 0.5);

    const next = await requestRuntime(record, {
      method: 'POST', route: '/performance/next-song',
    });
    assert.equal(next.status, 202);
    assert.equal(next.body.result.songId, 'song-2');
    assert.equal(next.body.result.waitingForStart, true);
    transport = await adapter.getTransport();
    assert.equal(transport.isPlaying, false);
    assert.equal(transport.beats, 0);
    let state = (await requestRuntime(record, { route: '/state' })).body.state;
    assert.equal(state.performance.status, 'prepared');
    assert.equal(state.hud.show.song, 'Song 2');

    const pastLast = await requestRuntime(record, {
      method: 'POST', route: '/performance/next-song',
    });
    assert.equal(pastLast.status, 409);
    assert.match(pastLast.body.message, /Already at the last Song/iu);
    state = (await requestRuntime(record, { route: '/state' })).body.state;
    assert.equal(state.hud.show.song, 'Song 2');

    assert.equal((await requestRuntime(record, {
      method: 'POST', route: '/performance',
    })).status, 202);
    transport = await adapter.getTransport();
    assert.equal(transport.isPlaying, true);
    assert.ok(transport.beats < 2, `selected-Song Start did not begin near zero: ${transport.beats}`);

    const previous = await requestRuntime(record, {
      method: 'POST', route: '/performance/previous-song',
    });
    assert.equal(previous.status, 202);
    assert.equal(previous.body.result.songId, 'song-1');
    transport = await adapter.getTransport();
    assert.equal(transport.isPlaying, false);
    assert.equal(transport.beats, 0);

    const beforeFirst = await requestRuntime(record, {
      method: 'POST', route: '/performance/previous-song',
    });
    assert.equal(beforeFirst.status, 409);
    assert.match(beforeFirst.body.message, /Already at the first Song/iu);

    assert.equal((await requestRuntime(record, {
      method: 'POST', route: '/performance',
    })).status, 202);
    const reset = await requestRuntime(record, {
      method: 'POST', route: '/performance/reset',
    });
    assert.equal(reset.status, 202);
    assert.equal(reset.body.result.ready, true);
    transport = await adapter.getTransport();
    assert.equal(transport.isPlaying, false);
    assert.equal(transport.beats, 0);
    state = (await requestRuntime(record, { route: '/state' })).body.state;
    assert.equal(state.performance.status, 'prepared');
    assert.equal(state.hud.show.song, 'Song 1');

    const readyToggle = await requestRuntime(record, {
      method: 'POST', route: '/performance/toggle',
    });
    assert.equal(readyToggle.status, 409);
    assert.match(readyToggle.body.message, /press Start first/iu);
  } finally {
    await adapter?.stop().catch(() => {});
    await cleanup();
    await staging?.restoreProduction();
  }
});

// S2f (maintainer, 2026-09-09: "policy yes"): the improv monitor on real Live. A
// two-Part Song whose first Part authors Monitor On on one MIDI Source (A);
// while it runs the rail selects another MIDI Source (B) through `/control`
// and the adapter reads back both routes open; OFF returns B to No Input
// with A untouched. The plan is the standard ten-Source Rig, provisioned
// through the adapter first so every MIDI Source can carry an Operator (a
// declared capture route without an instrument preflights as
// `needs_instrument`, as asset-discovery.test.mjs does). The orchestrator
// selects this case with `--test-name-pattern 'S2f'`. The maintainer at the rig
// (2026-09-09): the Song does not use B, so the transition left it muted and
// an open gate alone sounded nothing — the pick must read B's mute back
// false, and OFF must read it back muted again (the plan's `!active`).
const A_TRACK = 'ARR-S1-MIDI';
const B_TRACK = 'ARR-S2-MIDI';
const MIDI_CAPTURE_ROUTE = 'All Ins';

function improvShow() {
  const rig = planRigFromProfile(STANDARD_RIG_PROFILE);
  delete rig.showPrint;
  rig.sourceBank = rig.sourceBank.map((entry) => ({
    ...entry,
    captureInputRouting: entry.type === 'audio' ? 'Ext. In' : MIDI_CAPTURE_ROUTE,
  }));
  return normalizePlan({
    schemaVersion: 2,
    name: 'S2f improv monitor proof',
    rig,
    songs: [{
      ...song('song-1', 'Song 1'),
      sources: [{ alias: 'Keys', type: 'midi', sourceBankId: 'source-midi-1', loops: ['Keys A'] }],
      parts: [
        {
          id: 'song-1-open',
          name: 'Open',
          bars: 16,
          // S3b: a Monitor block has a length; this one runs to the Part end.
          actions: [{ id: 'keys-on', type: 'monitorOn', bar: 1, durationBars: 16, source: 'Keys' }],
        },
        { id: 'song-1-close', name: 'Close', bars: 8, actions: [] },
      ],
      arrangement: ['song-1-open', 'song-1-close'],
    }, song('song-2', 'Song 2')],
  });
}

async function waitForInputRouting(adapter, track, expected, { timeoutMs = 20_000 } = {}) {
  const deadline = Date.now() + timeoutMs;
  let observed;
  while (Date.now() < deadline) {
    observed = (await adapter.inspectTrack(track)).inputRouting;
    if (observed === expected) return observed;
    await delay(200);
  }
  throw new Error(`${track} input routing stayed ${observed}; expected ${expected}`);
}

test('S2f: mid-show the rail opens a second MIDI Source beside the planned one, and OFF restores exactly the planned state', {
  timeout: 180_000,
}, async () => {
  const gate = await getLivePreflight(TEST_SET);
  assert.equal(gate.authorized, true, `BLOCKED: ${gate.reasons.join('; ')}`);

  let adapter;
  let staging;
  try {
    staging = await stageAuthorized({
      mode: STAGING_MODES.DEVELOPMENT_TEST,
      expectedSetPath: TEST_SET,
    });
    const loadedAt = Date.now();
    await loadArranger(TEST_SET);
    const record = await waitForRuntimeHandoff({ notBeforeUnixMs: loadedAt });
    await waitForHealthyRuntime(record, 30_000);
    adapter = new RealLiveAdapter(record);
    await adapter.stop();
    await adapter.setSongTime(0);

    const show = improvShow();
    const compiled = show.songs.map((entry) => compileSong(entry, { schemaVersion: 2, rig: show.rig }));
    assert.equal(compiled.every(({ errors }) => errors.length === 0), true);
    const setup = await provisionRig(adapter, show.rig, compiled, {
      mode: 'Idle',
      printEnabled: false,
      routes: Object.fromEntries(show.rig.sourceBank
        .filter(({ type }) => type === 'midi')
        .map(({ id }) => [id, { outputRouting: '' }])),
    });
    for (const source of setup.plan.tracks.filter(({ role, type }) => (
      role === 'Source' && type === 'midi'
    ))) await adapter.ensureStockDevice(source.expectedName, 'Operator');

    const accepted = await requestRuntime(record, {
      method: 'PUT', route: '/plan', body: show,
    });
    assert.equal(accepted.status, 200, JSON.stringify(accepted.body));
    const preflight = await requestRuntime(record, {
      method: 'POST', route: '/preflight', timeoutMs: 120_000,
    });
    assert.equal(preflight.status, 200, JSON.stringify(preflight.body));
    assert.equal((await adapter.inspectTrack(A_TRACK)).inputRouting, 'No Input');
    assert.equal((await adapter.inspectTrack(B_TRACK)).inputRouting, 'No Input');
    assert.equal((await adapter.inspectTrack(B_TRACK)).muted, true, 'provisioned muted');

    const started = await requestRuntime(record, {
      method: 'POST', route: '/performance', timeoutMs: 120_000,
    });
    assert.equal(started.status, 202, JSON.stringify(started.body));
    // Part 1's Monitor On lands after the count-in: A's route opens, B stays idle.
    await waitForInputRouting(adapter, A_TRACK, MIDI_CAPTURE_ROUTE);
    assert.equal((await adapter.inspectTrack(B_TRACK)).inputRouting, 'No Input');
    assert.equal((await adapter.inspectTrack(A_TRACK)).muted, false, 'the Song uses A: unmuted by the transition');
    assert.equal((await adapter.inspectTrack(B_TRACK)).muted, true, 'the Song does not use B: muted by the transition');
    let state = (await requestRuntime(record, { route: '/state' })).body.state;
    assert.equal(state.hud.performanceState, 'Running');
    const cell = (hud, id) => hud.monitor.sources.find((source) => source.id === id);
    assert.equal(cell(state.hud, 'source-midi-1').planned, true, JSON.stringify(state.hud.monitor));

    // The performer's pick: B opens with read-back, A is untouched.
    const picked = await requestRuntime(record, {
      method: 'POST', route: '/control', body: { control: 'monitor', midi: 'source-midi-2', audio: [] },
    });
    assert.equal(picked.status, 202, JSON.stringify(picked.body));
    assert.deepEqual(picked.body.result, { midi: 'source-midi-2', audio: [], tracks: [B_TRACK] });
    assert.equal((await adapter.inspectTrack(B_TRACK)).inputRouting, MIDI_CAPTURE_ROUTE);
    assert.equal((await adapter.inspectTrack(A_TRACK)).inputRouting, MIDI_CAPTURE_ROUTE);
    assert.equal((await adapter.inspectTrack(B_TRACK)).muted, false, 'held by the performer: B is unmuted, so it sounds');
    assert.equal((await adapter.inspectTrack(A_TRACK)).muted, false);
    state = (await requestRuntime(record, { route: '/state' })).body.state;
    assert.equal(state.hud.performanceState, 'Running');
    assert.equal(state.hud.monitor.midi, 'source-midi-2');
    assert.deepEqual(
      [cell(state.hud, 'source-midi-1'), cell(state.hud, 'source-midi-2')].map(({ open, planned }) => [open, planned]),
      [[false, true], [true, false]],
    );
    const transport = await adapter.getTransport();
    assert.equal(transport.isPlaying, true, 'the Song kept running under the overlay');

    // OFF: B returns to No Input, A stays exactly as the plan left it.
    const off = await requestRuntime(record, {
      method: 'POST', route: '/control', body: { control: 'monitor', midi: null, audio: [] },
    });
    assert.equal(off.status, 202, JSON.stringify(off.body));
    assert.deepEqual(off.body.result, { midi: null, audio: [], tracks: [] });
    assert.equal((await adapter.inspectTrack(B_TRACK)).inputRouting, 'No Input');
    assert.equal((await adapter.inspectTrack(A_TRACK)).inputRouting, MIDI_CAPTURE_ROUTE);
    assert.equal((await adapter.inspectTrack(B_TRACK)).muted, true, 'OFF: back at the plan\'s mute, unused by the Song');
    assert.equal((await adapter.inspectTrack(A_TRACK)).muted, false, 'the plan keeps its own Source unmuted');
    state = (await requestRuntime(record, { route: '/state' })).body.state;
    assert.equal(state.hud.monitor.midi, null);
    assert.equal(cell(state.hud, 'source-midi-1').planned, true);
    assert.equal(cell(state.hud, 'source-midi-2').open, false);

    const stopped = await requestRuntime(record, {
      method: 'POST', route: '/performance/stop',
    });
    assert.equal(stopped.status, 202, JSON.stringify(stopped.body));
    assert.equal((await adapter.inspectTrack(A_TRACK)).inputRouting, 'No Input');
    assert.equal((await adapter.inspectTrack(B_TRACK)).inputRouting, 'No Input');
    assert.equal((await adapter.inspectTrack(A_TRACK)).muted, true, 'Stop idles every Source');
    assert.equal((await adapter.inspectTrack(B_TRACK)).muted, true);
  } finally {
    await adapter?.stop().catch(() => {});
    await cleanup();
    await staging?.restoreProduction();
  }
});
