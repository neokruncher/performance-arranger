import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { FakeLive } from '../adapter/fake-live.js';
import { compileSong } from '../compile/compile.js';
import { planRigFromProfile } from '../model/migrate.js';
import { normalizePlan } from '../model/normalize.js';
import { validatePlan } from '../model/schema.js';
import { provisionRig } from '../setup/provision.js';
import { STANDARD_RIG_PROFILE } from '../setup/rig-profile.js';
import { ShowEngine } from '../show/show.js';

// H1 (Series H, 2026-09-15). The gate stage probe (boot 19) measured a gate
// write's call returning ~90 ms after it starts, ~70 ms after Live applied the
// change, and the timed pump awaited it before the next item due on the same
// tick. Work due together must reach Live together.

const READBACK_MS = 90;
const ROUTES = Object.freeze({
  'source-audio-1': { inputRouting: 'Ext. In', inputSubRouting: '1' },
  'source-midi-1': { inputRouting: 'All Ins', inputSubRouting: 'All Channels', outputRouting: '' },
  'source-midi-2': { inputRouting: 'All Ins', inputSubRouting: 'All Channels', outputRouting: '' },
});

function plan(actions) {
  const normalized = normalizePlan({
    schemaVersion: 2,
    name: 'Gate timing',
    rig: planRigFromProfile(STANDARD_RIG_PROFILE),
    songs: [{
      id: 'gates',
      name: 'Gates',
      bpm: 120,
      timeSig: { num: 4, den: 4 },
      captureMetronome: 'off',
      sources: [
        { alias: 'Guitar', type: 'audio', sourceBankId: 'source-audio-1', loops: ['Guitar Loop 1'] },
        { alias: 'Keys', type: 'midi', sourceBankId: 'source-midi-1', loops: ['Keys Loop 1'] },
        { alias: 'Bass', type: 'midi', sourceBankId: 'source-midi-2', loops: ['Bass Loop 1'] },
      ].filter(({ alias }) => actions.some(({ source }) => source === alias)),
      assets: [],
      parts: [{ id: 'a', name: 'A', bars: 6, actions }],
      arrangement: [{ partId: 'a', repeats: 1 }],
      transition: { mode: 'auto' },
    }],
  });
  assert.deepEqual(validatePlan(normalized), { ok: true, errors: [] });
  return normalized;
}

async function start(show) {
  const compiled = show.songs.map((song) => compileSong(song, { schemaVersion: 2, rig: show.rig }));
  assert.deepEqual(compiled[0].errors, []);
  const fake = new FakeLive({ tempo: 120, bulkTrackVolume: true });
  const setup = await provisionRig(fake, show.rig, compiled, { routes: ROUTES, printEnabled: false });
  fake.defineParam('ARR-Bus/Volume', { value: 1, min: 0, max: 1 });
  const calls = [];
  const realGate = fake.setInputGate.bind(fake);
  fake.setInputGate = async (track, options) => {
    calls.push({ kind: 'gate', track, enabled: options.enabled, atMs: performance.now(), beat: fake.transport.beats });
    const readback = await realGate(track, options);
    await new Promise((resolve) => setTimeout(resolve, READBACK_MS));
    return readback;
  };
  const realParam = fake.setParam.bind(fake);
  fake.setParam = async (target, value) => {
    calls.push({ kind: 'param', target, atMs: performance.now(), beat: fake.transport.beats });
    return realParam(target, value);
  };
  const engine = new ShowEngine({ adapter: fake, show, fixedSetup: setup });
  await engine.start();
  return { fake, engine, calls };
}

function queuedTarget(engine, actionId) {
  return engine.hud.events.find(({ type, actionId: id }) => type === 'actionQueued' && id === actionId).targetBeat;
}

async function runToEnd(fake, engine) {
  for (let step = 0; step < 4_000 && engine.state !== 'Complete'; step += 1) await fake.advanceBeats(0.25);
  assert.equal(engine.state, 'Complete');
  await engine.currentEngine?.drainTransportTicks?.();
}

// H3 (Series H, the maintainer 2026-09-15): a MIDI Source's capture input opens a 1/32
// note before its take's bar line and closes a 1/32 after the take ends, so
// back-to-back takes on two Sources overlap for a 1/16 note instead of a bar.
// Measured on Live (boots 16–19): a due gate switch lands within ~20 ms of its
// beat, and a 1/32 at 180 BPM is 42 ms.
describe('a MIDI input opens a dotted 1/8 note before its take', () => {
  test('back-to-back MIDI takes hand over across seven eighths of a beat', async () => {
    const { fake, engine, calls } = await start(plan([
      { id: 'rec-keys', type: 'recordLoop', bar: 3, durationBars: 1, source: 'Keys', loop: 'Keys Loop 1' },
      { id: 'rec-bass', type: 'recordLoop', bar: 4, durationBars: 1, source: 'Bass', loop: 'Bass Loop 1' },
    ]));
    for (let step = 0; step < 4_000 && engine.state !== 'Complete'; step += 1) await fake.advanceBeats(0.0625);
    assert.equal(engine.state, 'Complete');
    await engine.currentEngine?.drainTransportTicks?.();
    const gates = calls.filter(({ kind }) => kind === 'gate').map(({ track, enabled, beat }) => [track, enabled, beat]);
    const keysTake = queuedTarget(engine, 'rec-keys');
    const bassTake = queuedTarget(engine, 'rec-bass');
    assert.deepEqual(gates, [
      ['ARR-S1-MIDI', true, keysTake - 0.75],
      ['ARR-S2-MIDI', true, bassTake - 0.75],
      ['ARR-S1-MIDI', false, keysTake + 4 + 0.125],
      ['ARR-S2-MIDI', false, bassTake + 4 + 0.125],
    ]);
    // Both kits are live from a dotted 1/8 before the bar line to a 1/32 after
    // it — 0.875 beat, opening a quarter beat after the outgoing take's hit on
    // beat 4, and never a whole bar.
    assert.equal(keysTake + 4 + 0.125 - (bassTake - 0.75), 0.875);
  });

  test('an audio Source still opens a bar before its lead-in', async () => {
    const { fake, engine, calls } = await start(plan([
      { id: 'rec-guitar', type: 'recordLoop', bar: 5, durationBars: 1, source: 'Guitar', loop: 'Guitar Loop 1' },
    ]));
    for (let step = 0; step < 4_000 && engine.state !== 'Complete'; step += 1) await fake.advanceBeats(0.0625);
    await engine.currentEngine?.drainTransportTicks?.();
    const take = queuedTarget(engine, 'rec-guitar');
    assert.deepEqual(calls.filter(({ kind }) => kind === 'gate').map(({ enabled, beat }) => [enabled, beat]), [
      [true, take - 8],
      [false, take + 4 + 0.5],
    ]);
  });
});

describe('gate writes due together start together', () => {
  test('a gate open does not hold back a Set block due on the same beat', async () => {
    const { fake, engine, calls } = await start(plan([
      { id: 'set', type: 'setParam', bar: 3, target: 'Song Volume', value: 0.5, row: 0 },
      { id: 'rec-guitar', type: 'recordLoop', bar: 5, durationBars: 1, source: 'Guitar', loop: 'Guitar Loop 1' },
    ]));
    await runToEnd(fake, engine);
    const open = calls.find(({ kind, enabled }) => kind === 'gate' && enabled);
    // The Song's own volume write at beat 0 is not the Set block.
    const set = calls.find(({ kind, beat }) => kind === 'param' && beat === open?.beat);
    // H3 moved MIDI opens off the bar line, so a staged gate open and a timed
    // block due together is the pump case this guards (two staged opens on one
    // beat can no longer happen).
    assert.ok(open && set, JSON.stringify(calls));
    assert.ok(Math.abs(set.atMs - open.atMs) < 5, `Set ${(set.atMs - open.atMs).toFixed(1)} ms after the gate open`);
  });

  // H2 (Series H, boot 19): in both Songs the first take's gate opened on its
  // lead-in beat, a captureMonitorRestore stamped beat 0.00 closed it, and it
  // re-opened 0.34 beat later — landing 280 ms after its beat. A stale tick
  // may only ever be LATE (the capture metronome has always known this), so a
  // close is decided against the furthest beat the show has reached.
  test('a stale tick does not close a gate the show has already opened', async () => {
    const { fake, engine, calls } = await start(plan([
      { id: 'rec-keys', type: 'recordLoop', bar: 4, durationBars: 1, source: 'Keys', loop: 'Keys Loop 1' },
    ]));
    const inner = engine.currentEngine;
    const open = [...inner.captureMonitorPassages.values()].flat()[0];
    for (let step = 0; step < 400 && !inner.monitor.captureOpen.has('Keys'); step += 1) await fake.advanceBeats(0.25);
    assert.equal(inner.monitor.captureOpen.has('Keys'), true, 'the gate opened');
    calls.length = 0;
    await inner.updateCaptureMonitor({ ...(await fake.getTransport()), beats: 0 });
    assert.deepEqual(calls, [], `a stale tick closed the gate: ${JSON.stringify(calls)}`);
    assert.equal(inner.monitor.captureOpen.has('Keys'), true);
    // The real close still happens, on a reading past the passage's end.
    await inner.updateCaptureMonitor({ ...(await fake.getTransport()), beats: open.closeBeat + 0.25 });
    assert.deepEqual(calls.map(({ kind, enabled }) => [kind, enabled]), [['gate', false]]);
    await engine.panic();
  });

  test('the frame tick starts every due gate switch before awaiting any read-back', async () => {
    const { fake, engine, calls } = await start(plan([
      { id: 'rec-keys', type: 'recordLoop', bar: 4, durationBars: 1, source: 'Keys', loop: 'Keys Loop 1' },
      { id: 'rec-guitar', type: 'recordLoop', bar: 5, durationBars: 1, source: 'Guitar', loop: 'Guitar Loop 1' },
    ]));
    const inner = engine.currentEngine;
    // The fallback lane: both passages active at once with nothing staged.
    inner.cancelStagedCaptureMonitorOpens();
    const opensAt = Math.max(...[...inner.captureMonitorPassages.values()].flat().map(({ openBeat }) => openBeat));
    calls.length = 0;
    await inner.updateCaptureMonitor({ ...(await fake.getTransport()), beats: opensAt + 0.25 });
    const opens = calls.filter(({ kind, enabled }) => kind === 'gate' && enabled);
    assert.equal(opens.length, 2, JSON.stringify(calls));
    assert.ok(opens[1].atMs - opens[0].atMs < 5, `opens ${(opens[1].atMs - opens[0].atMs).toFixed(1)} ms apart`);
    await engine.panic();
  });
});
