import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { AdapterError } from '../adapter/adapter.js';
import { FakeLive } from '../adapter/fake-live.js';
import { compileSong } from '../compile/compile.js';
import { planRigFromProfile } from '../model/migrate.js';
import { normalizePlan } from '../model/normalize.js';
import { validatePlan } from '../model/schema.js';
import { provisionRig } from '../setup/provision.js';
import { STANDARD_RIG_PROFILE } from '../setup/rig-profile.js';
import { ShowEngine } from '../show/show.js';

// KR walk (maintainer at the rig, 2026-09-15): Song 1 recorded MIDI in bar 1 and
// audio from bar 2. The audio capture is queued up to a bar early, and its
// focus moved Live's selection to the audio track while the MIDI take was
// still recording, so Push left the instrument mid-take. A capture's focus now
// waits until every MIDI take on another track has ended; with none running it
// still moves at queue time (H8: a late focus leaves the pads dim).

const ROUTES = Object.freeze({
  'source-audio-1': { inputRouting: 'Ext. In', inputSubRouting: '1' },
  'source-midi-1': { inputRouting: 'All Ins', inputSubRouting: 'All Channels', outputRouting: '' },
  'source-midi-2': { inputRouting: 'All Ins', inputSubRouting: 'All Channels', outputRouting: '' },
});

const SOURCES = [
  { alias: 'Keys', type: 'midi', sourceBankId: 'source-midi-1', loops: ['Keys Loop 1'] },
  { alias: 'Bass', type: 'midi', sourceBankId: 'source-midi-2', loops: ['Bass Loop 1'] },
  { alias: 'Guitar', type: 'audio', sourceBankId: 'source-audio-1', loops: ['Guitar Loop 1'] },
];

const monitorOn = (source, bar) => ({
  id: `mon-${source}`, type: 'monitorOn', bar, durationBars: 1, source, quantization: 'bar', warningBars: 1,
});
const rec = (source, bar, durationBars = 1) => ({
  id: `rec-${source}`, type: 'recordLoop', bar, durationBars, source, loop: `${source} Loop 1`,
});

async function startShow(actions, { deferred = true } = {}) {
  const plan = normalizePlan({
    schemaVersion: 2,
    name: 'Capture focus',
    rig: planRigFromProfile(STANDARD_RIG_PROFILE),
    songs: [{
      id: 'focus',
      name: 'Focus',
      bpm: 120,
      timeSig: { num: 4, den: 4 },
      captureMetronome: 'off',
      sources: SOURCES.filter(({ alias }) => actions.some(({ source }) => source === alias)),
      assets: [],
      parts: [{ id: 'a', name: 'A', bars: 4, actions }],
      arrangement: [{ partId: 'a', repeats: 1 }],
      transition: { mode: 'auto' },
    }],
  });
  assert.deepEqual(validatePlan(plan), { ok: true, errors: [] });
  const compiled = plan.songs.map((song) => compileSong(song, { schemaVersion: 2, rig: plan.rig }));
  assert.deepEqual(compiled[0].errors, []);
  const fake = new FakeLive({ tempo: 120, bulkTrackVolume: true });
  const setup = await provisionRig(fake, plan.rig, compiled, { routes: ROUTES, printEnabled: false });
  // The Live adapter takes a record request bars ahead of its boundary; that
  // lead is what put the audio focus inside the MIDI take.
  if (deferred) fake.capabilities = Object.freeze({ ...fake.capabilities, deferredBarRecordLaunch: true });
  const engine = new ShowEngine({ adapter: fake, show: plan, fixedSetup: setup });
  await engine.start();
  const tracks = engine.currentEngine.bindings.sources;
  const selected = () => fake.timeline.filter(({ kind }) => kind === 'trackSelected');
  const finish = async () => {
    for (let step = 0; step < 4_000 && engine.state !== 'Complete'; step += 1) await fake.advanceBeats(0.25);
    assert.equal(engine.state, 'Complete');
  };
  return { plan, fake, engine, tracks, selected, finish };
}

async function focusTimes(actions) {
  const { fake, engine, tracks, finish } = await startShow(actions);
  await finish();
  assert.deepEqual(engine.currentEngine.scheduler.errors, []);
  const selected = fake.timeline.filter(({ kind }) => kind === 'trackSelected');
  const at = (alias) => selected.find(({ track }) => track === tracks[alias].track)?.beat;
  const target = (alias) => engine.hud.events.find(({ type, actionId }) => (
    type === 'actionQueued' && actionId === `rec-${alias}`
  )).targetBeat;
  return { at, target, order: selected.map(({ track }) => Object.keys(tracks).find((alias) => tracks[alias].track === track)) };
}

describe('capture focus never leaves a MIDI take that is still recording', () => {
  test('an audio capture queued during a MIDI take focuses when the take ends', async () => {
    const { at, target, order } = await focusTimes([rec('Keys', 2), rec('Guitar', 3)]);
    assert.deepEqual(order, ['Keys', 'Guitar']);
    assert.ok(at('Keys') < target('Keys'), `Keys focused at ${at('Keys')}, after its take began`);
    assert.equal(at('Guitar'), target('Keys') + 4, 'Guitar takes focus as the Keys take ends');
  });

  test('back-to-back MIDI takes hand Push over at the bar line, not before it', async () => {
    const { at, target, order } = await focusTimes([rec('Keys', 2), rec('Bass', 3)]);
    assert.deepEqual(order, ['Keys', 'Bass']);
    assert.ok(at('Keys') < target('Keys'), `Keys focused at ${at('Keys')}, after its take began`);
    assert.equal(at('Bass'), target('Bass'), 'Bass takes focus at its own bar line');
  });

  test('with no MIDI take running, a MIDI capture still focuses ahead of its bar', async () => {
    const { at, target, order } = await focusTimes([rec('Guitar', 2), rec('Keys', 3)]);
    assert.deepEqual(order, ['Guitar', 'Keys']);
    assert.ok(at('Keys') < target('Guitar'), `Keys focused at ${at('Keys')}; an audio take must not delay it`);
  });
});

// Monitor focus (maintainer at the rig, 2026-09-18): "the focus is left on drums so
// when i go back to solo piano over it it still looks like a drum pad". Push
// shows the selected track's instrument, and only a capture ever moved the
// selection. Now the performer's monitor pick of a MIDI Source moves it too,
// and the last command wins.
describe('track focus follows the last monitor command', () => {
  const KEYS = 'source-midi-1';
  const BASS = 'source-midi-2';

  test('a monitor pick of a MIDI Source selects its track, and a later capture on that track does not reselect', async () => {
    const { engine, tracks, selected, finish } = await startShow([rec('Keys', 3)], { deferred: false });
    assert.deepEqual(selected(), [], 'nothing selected before the pick');
    const picked = await engine.selectPerformerMonitor({ midi: KEYS, audio: [] });
    assert.equal(picked.midi, KEYS);
    assert.deepEqual(selected().map(({ track }) => track), [tracks.Keys.track]);
    await finish();
    assert.deepEqual(selected().map(({ track }) => track), [tracks.Keys.track], 'the Keys capture found Push already there');
    assert.deepEqual(engine.currentEngine.scheduler.errors, []);
  });

  test('a capture on another track still moves the selection after a monitor pick', async () => {
    const { engine, tracks, selected, finish } = await startShow([rec('Keys', 3)], { deferred: false });
    await engine.selectPerformerMonitor({ midi: BASS, audio: [] });
    // Bass is not one of this Song's Sources; the rail can still pick it.
    assert.deepEqual(selected().map(({ track }) => track), ['ARR-S2-MIDI']);
    await finish();
    assert.deepEqual(selected().map(({ track }) => track), ['ARR-S2-MIDI', tracks.Keys.track]);
  });

  test('the last command wins: a monitor pick mid-take moves Push off the recording track', async () => {
    const { fake, engine, tracks, selected, finish } = await startShow([rec('Keys', 2, 2)], { deferred: false });
    // Into the Keys take (bars 2-3 of a 4-bar Part: beats 4-12).
    for (let step = 0; step < 24; step += 1) await fake.advanceBeats(0.25);
    assert.deepEqual(selected().map(({ track }) => track), [tracks.Keys.track], 'the capture focused Keys');
    await engine.selectPerformerMonitor({ midi: BASS, audio: [] });
    const last = selected().at(-1);
    assert.equal(last.track, 'ARR-S2-MIDI');
    assert.equal(last.beat, 6, 'moved at once, not at the take\'s end');
    await finish();
    assert.deepEqual(engine.currentEngine.scheduler.errors, []);
  });

  // The maintainer's rig walk (2026-09-19): "after midi 4 records a drum loop, monitor
  // is supposed to go back to piano. i can hear the piano but the track
  // focus stays on the drum track". That return is an authored Monitor On
  // chip, not a rail tap; it moves the focus the same way.
  test('a planned Monitor On on a MIDI Source moves the focus off the take before it', async () => {
    const { engine, tracks, selected, finish } = await startShow(
      [rec('Bass', 2), monitorOn('Keys', 3)],
      { deferred: false },
    );
    await finish();
    assert.deepEqual(engine.currentEngine.scheduler.errors, []);
    assert.deepEqual(selected().map(({ track }) => track), [tracks.Bass.track, tracks.Keys.track]);
    const monitorAt = engine.hud.events.find(({ type, actionId }) => type === 'actionQueued' && actionId === 'mon-Keys').targetBeat;
    assert.equal(selected().at(-1).beat, monitorAt, 'Keys took focus at its Monitor On bar');
  });

  test('a planned Monitor On on an audio Source moves nothing', async () => {
    const { selected, finish } = await startShow([monitorOn('Guitar', 2)], { deferred: false });
    await finish();
    assert.deepEqual(selected(), []);
  });

  test('an audio-only selection, and a cleared one, select nothing', async () => {
    const { engine, selected } = await startShow([rec('Keys', 3)], { deferred: false });
    await engine.selectPerformerMonitor({ midi: null, audio: ['source-audio-1'] });
    assert.deepEqual(selected(), []);
    await engine.selectPerformerMonitor({ midi: KEYS, audio: [] });
    assert.equal(selected().length, 1);
    await engine.selectPerformerMonitor({ midi: null, audio: [] });
    assert.equal(selected().length, 1, 'clearing the selection leaves Push where it is');
  });

  test('a select that fails is reported on the HUD and never refuses the selection', async () => {
    const { fake, engine, tracks, selected } = await startShow([rec('Keys', 3)], { deferred: false });
    fake.selectTrack = async (track) => {
      throw new AdapterError('track.select_readback', 'control surface reloading', { track, expected: 42, actual: 7 });
    };
    const picked = await engine.selectPerformerMonitor({ midi: KEYS, audio: [] });
    assert.equal(picked.midi, KEYS);
    assert.equal((await fake.inspectTrack(tracks.Keys.track)).inputRouting, 'All Ins', 'the gate opened');
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(selected(), []);
    const failures = engine.currentEngine.scheduler.errors.filter(({ code }) => code === 'scheduler.focus_failed');
    assert.equal(failures.length, 1, JSON.stringify(engine.currentEngine.scheduler.errors));
    assert.equal(failures[0].source, KEYS);
    assert.equal(failures[0].track, tracks.Keys.track);
    assert.equal(failures[0].cause, 'track.select_readback');
    const told = engine.hud.events.find(({ type }) => type === 'focusFailed');
    assert.ok(told, 'the performer must be told Push did not follow');
    assert.equal(told.track, tracks.Keys.track);
  });
});
