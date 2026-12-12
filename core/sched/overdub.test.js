// Series OD (maintainer, 2026-09-30): the engine's OVERDUB window. Session record
// is on exactly while an OVERDUB is active; the standing recording lanes are
// disarmed around the window and only the overdubbing lanes are armed; the
// switch leads the bar by OVERDUB_SWITCH_LEAD_BEATS; the window's end
// registers the variant rebuild; Panic switches it off first.
// Spec: the maintainer's private notes ("2026-09-30-overdub-chip-design").
import assert from 'node:assert/strict';
import test from 'node:test';
import { AdapterError } from '../adapter/adapter.js';
import { FakeLive } from '../adapter/fake-live.js';
import { compileSong } from '../compile/compile.js';
import { overdubShow } from '../fixtures/representative-12-bars.js';
import { planRigFromProfile } from '../model/migrate.js';
import { normalizePlan } from '../model/normalize.js';
import { provisionRig } from '../setup/provision.js';
import { STANDARD_RIG_PROFILE } from '../setup/rig-profile.js';
import { ShowEngine } from '../show/show.js';
import { OVERDUB_SWITCH_LEAD_BEATS } from './constants.js';

const ROUTES = Object.freeze({
  'source-midi-1': { inputRouting: 'All Ins', inputSubRouting: 'All Channels' },
  'source-midi-2': { inputRouting: 'All Ins', inputSubRouting: 'All Channels' },
});
const BAR = 4;
const EPS = 1e-6;

const rec = (id, bar, durationBars = 2, source = 'Bass', loop = 'Bass A') => ({
  id, type: 'recordLoop', bar, durationBars, source, loop,
});
const play = (id, bar, durationBars, source = 'Bass', loop = 'Bass A', transpose) => ({
  id, type: 'playLoop', bar, durationBars, source, loop, ...(transpose ? { transpose } : {}),
});
const overdub = (id, bar, durationBars, source = 'Bass', loop = 'Bass A') => ({
  id, type: 'overdubLoop', bar, durationBars, source, loop,
});

async function prepare({ actions, bars = 12, sources, key, captureMetronome = 'firstRecord', show: given } = {}) {
  const show = given ?? normalizePlan({
    schemaVersion: 2,
    name: 'Series OD',
    rig: planRigFromProfile(STANDARD_RIG_PROFILE),
    songs: [{
      id: 'od',
      name: 'OD',
      bpm: 120,
      timeSig: { num: 4, den: 4 },
      captureMetronome,
      ...(key ? { key } : {}),
      sources: sources ?? [
        { alias: 'Bass', type: 'midi', sourceBankId: 'source-midi-1', loops: ['Bass A'] },
        { alias: 'Keys', type: 'midi', sourceBankId: 'source-midi-2', loops: ['Keys A'] },
      ],
      assets: [],
      parts: [{ id: 'part', name: 'Part', bars, actions }],
      arrangement: [{ partId: 'part', repeats: 1 }],
      transition: { mode: 'auto' },
    }],
  });
  const compiled = show.songs.map((song) => compileSong(song, { schemaVersion: 2, rig: show.rig }));
  assert.deepEqual(compiled[0].errors, []);
  const fake = new FakeLive({ tempo: 120, bulkTrackVolume: true });
  const setup = await provisionRig(fake, show.rig, compiled, { routes: ROUTES });
  const engine = new ShowEngine({ adapter: fake, show, fixedSetup: setup });
  return { show, compiled, fake, setup, engine };
}

async function drive(fake, predicate, { maxSteps = 600, step = 0.25 } = {}) {
  for (let count = 0; count < maxSteps; count += 1) {
    if (predicate()) return;
    await fake.advanceBeats(step);
  }
  throw new Error('overdub drive exceeded its step budget');
}

const events = (engine, type) => engine.hud.events.filter((event) => event.type === type);
const laneOf = (engine, source = 'Bass', loop = 'Bass A') => engine.currentEngine.bindings.loops[source][loop];
const switches = (fake) => fake.timeline.filter(({ kind }) => kind === 'sessionRecord');
const arms = (fake, track, from = -Infinity, to = Infinity) => fake.timeline
  .filter((entry) => entry.kind === 'arm' && entry.track === track && entry.beat >= from && entry.beat <= to);

// The absolute beat of a Song bar, from the engine's own count-in anchor.
function songBarBeat(engine, bar) {
  return engine.currentEngine.scheduler.partStartBeat(0) + (bar - 1) * BAR;
}

test('OD3: the window arms only the overdubbing lane, switches on and off ahead of the bar, then re-arms the standing lanes', async () => {
  const { fake, engine } = await prepare({
    actions: [rec('bass', 1), play('bass-play', 3, 2), overdub('od', 5, 2), play('bass-again', 7, 2), rec('keys', 3, 1, 'Keys', 'Keys A'), play('keys-play', 5, 4, 'Keys', 'Keys A')],
  });
  await engine.start();
  const bass = laneOf(engine);
  const keys = laneOf(engine, 'Keys', 'Keys A');
  await drive(fake, () => engine.state === 'Complete');

  const [on, off, ...rest] = switches(fake);
  assert.deepEqual(rest, [], 'one window, two switch writes');
  assert.equal(on.enabled, true);
  assert.equal(off.enabled, false);
  const startBeat = songBarBeat(engine, 5);
  const endBeat = songBarBeat(engine, 7);
  // Written on the first tick at or past target − lead, never before it.
  assert.ok(on.beat >= startBeat - OVERDUB_SWITCH_LEAD_BEATS - EPS && on.beat < startBeat + 0.5, `on at ${on.beat} for bar 5 at ${startBeat}`);
  assert.ok(off.beat >= endBeat - OVERDUB_SWITCH_LEAD_BEATS - EPS && off.beat < endBeat + 0.5, `off at ${off.beat} for bar 7 at ${endBeat}`);

  // The keys lane, a standing recording lane, is disarmed for the window and re-armed after.
  const keysArms = arms(fake, keys.track, startBeat - 1, endBeat + 0.5);
  assert.deepEqual(keysArms.map(({ armed }) => armed), [false, true], JSON.stringify(keysArms));
  assert.ok(keysArms[0].beat <= on.beat + EPS, 'the disarm lands before the switch');
  assert.ok(keysArms[1].beat >= off.beat - EPS, 'the re-arm lands after the switch');
  // The bass lane is armed before the switch and disarmed after it.
  // The bass lane is armed before the switch and disarmed after it; only the
  // lanes the open's disarm changed come back (review M1), so not this one.
  const bassArms = arms(fake, bass.track, startBeat - 1, endBeat + 0.5);
  assert.deepEqual(bassArms.map(({ armed }) => armed), [true, false], JSON.stringify(bassArms));
  assert.ok(bassArms[0].beat <= on.beat + EPS);
  assert.ok(bassArms[1].beat >= off.beat - EPS);
  // The keys lane never read as recording while the window ran.
  assert.equal(fake.timeline.some((entry) => entry.kind === 'overdubRecording' && entry.track === keys.track), false);

  const completes = events(engine, 'overdubComplete');
  assert.equal(completes.length, 1);
  assert.equal(completes[0].actionId, 'od');
  assert.ok(Math.abs(completes[0].beat - endBeat) < 0.5);
  const switchEvents = events(engine, 'overdubSwitch');
  assert.deepEqual(switchEvents.map(({ enabled }) => enabled), [true, false]);
  assert.deepEqual(engine.snapshot().metrics.songs.flatMap(({ errors }) => errors), []);
});

test('OD3: an OVERDUB on a loop that is not playing launches it; one that touches a PLAY does not relaunch', async () => {
  const { fake, engine } = await prepare({
    actions: [rec('bass', 1), overdub('od', 4, 2), play('after', 6, 2)],
  });
  await engine.start();
  const bass = laneOf(engine);
  await drive(fake, () => engine.state === 'Complete');
  const starts = fake.timeline.filter(({ kind, track }) => kind === 'clipStart' && track === bass.track);
  // The take's own start after its record, then the OVERDUB's launch at bar 4; the joined PLAY at 6 adds none.
  const bar4 = songBarBeat(engine, 4);
  assert.ok(starts.some(({ beat }) => Math.abs(beat - bar4) < EPS), JSON.stringify(starts));
  const bar6 = songBarBeat(engine, 6);
  assert.equal(starts.some(({ beat }) => Math.abs(beat - bar6) < EPS), false, 'a joined PLAY does not relaunch');
  const queued = events(engine, 'actionQueued').find(({ actionId }) => actionId === 'od');
  assert.equal(queued.kind, 'overdubLoop');
  // The window's end is the block's end: the stop lands at bar 8 (after the joined PLAY), not at bar 6.
  const stops = fake.timeline.filter(({ kind, track }) => kind === 'trackStop' && track === bass.track);
  assert.ok(stops.some(({ beat }) => Math.abs(beat - songBarBeat(engine, 8)) < EPS), JSON.stringify(stops));
});

test('OD3: two OVERDUBs on different loops share one switch, and each lane arms and disarms on its own bars', async () => {
  const { fake, engine } = await prepare({
    actions: [
      rec('bass', 1), rec('keys', 3, 1, 'Keys', 'Keys A'),
      overdub('od-bass', 5, 4), overdub('od-keys', 7, 2, 'Keys', 'Keys A'),
    ],
  });
  await engine.start();
  const bass = laneOf(engine);
  const keys = laneOf(engine, 'Keys', 'Keys A');
  await drive(fake, () => engine.state === 'Complete');
  const written = switches(fake);
  assert.deepEqual(written.map(({ enabled }) => enabled), [true, false], JSON.stringify(written));
  assert.ok(written[0].beat < songBarBeat(engine, 5) + 0.5);
  assert.ok(written[1].beat >= songBarBeat(engine, 9) - OVERDUB_SWITCH_LEAD_BEATS - EPS);
  const bassArms = arms(fake, bass.track, songBarBeat(engine, 5) - 1, songBarBeat(engine, 9) + 0.5);
  const keysArms = arms(fake, keys.track, songBarBeat(engine, 5) - 1, songBarBeat(engine, 9) + 0.5);
  // Keys: disarmed as a standing lane at the window's open, armed for its own
  // block at 7, disarmed at its end at 9, then re-armed as a standing lane.
  assert.deepEqual(keysArms.map(({ armed }) => armed), [false, true, false, true], JSON.stringify(keysArms));
  assert.ok(Math.abs(keysArms[1].beat - songBarBeat(engine, 7)) < 0.5);
  assert.deepEqual(bassArms.map(({ armed }) => armed), [true, false], JSON.stringify(bassArms));
  assert.equal(events(engine, 'overdubComplete').length, 2);
});

test('OD3: the window is a capture passage for the click and the capture monitor', async () => {
  // Lead-in only: every capture passage gets its lead-in bar, the OVERDUB included.
  const { fake, engine } = await prepare({
    actions: [rec('bass', 1), play('bass-play', 3, 2), overdub('od', 6, 2)],
    captureMetronome: 'leadIn',
  });
  await engine.start();
  await drive(fake, () => engine.state === 'Complete');
  const metronome = fake.timeline.filter(({ kind }) => kind === 'metronome');
  // The lead-in before the take (bar 0) and the lead-in before the OVERDUB (bar 5).
  const ons = metronome.filter(({ enabled }) => enabled).map(({ beat }) => beat);
  // The enable is staged half a beat ahead of the lead-in bar, as for a take.
  assert.ok(ons.some((beat) => Math.abs(beat - songBarBeat(engine, 5)) <= 0.5 + EPS), JSON.stringify(metronome));
  const opens = events(engine, 'captureMonitorOpen').filter(({ source }) => source === 'Bass');
  assert.ok(opens.length >= 2, 'the Source\'s gate opens for the take and again for the OVERDUB');
});

test('OD3: Panic inside a window switches session record off before the Set-wide stop', async () => {
  const { fake, engine } = await prepare({
    actions: [rec('bass', 1), overdub('od', 4, 4)],
  });
  await engine.start();
  await drive(fake, () => switches(fake).some(({ enabled }) => enabled));
  await fake.advanceBeats(1);
  await engine.panic();
  const written = switches(fake);
  assert.deepEqual(written.map(({ enabled }) => enabled), [true, false]);
  const off = fake.timeline.indexOf(written[1]);
  const stop = fake.timeline.findIndex((entry, index) => index > 0 && entry.kind === 'allClipsStoppedNow');
  assert.ok(stop > off, 'the switch goes off, then the Set-wide stop');
  const panic = events(engine, 'panic').at(-1);
  assert.equal(panic.sessionRecordCleared, true);
  assert.equal(await fake.getSessionRecord(), false);
});

test('OD3: an adapter without setSessionRecord refuses Start by name', async () => {
  const { fake, engine } = await prepare({ actions: [rec('bass', 1), overdub('od', 4, 2)] });
  fake.setSessionRecord = undefined;
  // The Show wraps a refused engine Start in its rollback; the cause names it.
  await assert.rejects(engine.start(), (error) => error instanceof AdapterError
    && (error.code === 'overdub.unsupported' || JSON.stringify(error.details ?? {}).includes('overdub.unsupported')));
});

test('OD3: the window\'s end rebuilds the loop\'s variants, and the fixture runs end to end with the feed landing in the clip', async () => {
  const show = overdubShow();
  // A transposed PLAY after the OVERDUB, so a rebuild has something to build.
  show.songs[0].parts[0].actions.find(({ id }) => id === 'bass-a-play-2').transpose = { unit: 'semitones', amount: 7 };
  show.songs[0].key = { root: 'C', scale: 'Major' };
  const { fake, engine } = await prepare({ show: normalizePlan(show) });
  await engine.start();
  const bass = laneOf(engine);
  const keys = laneOf(engine, 'Keys', 'Keys A');
  // A feed into the bass lane, as the conformance block routes one: the
  // notes land in the playing clip when the switch goes off.
  await fake.createMidiTrack('ARR-OD-Feed');
  await fake.createMidiClip('ARR-OD-Feed', 0, { lengthBeats: BAR, name: 'feed' });
  await fake.addMidiNotes('ARR-OD-Feed', 0, [{ pitch: 72, startTime: 0.3, duration: 0.2 }, { pitch: 74, startTime: 2.7, duration: 0.2 }]);
  await fake.fireSlot('ARR-OD-Feed', 0, { quantization: 'bar' });
  await fake.configureTrack(bass.track, { inputRouting: 'ARR-OD-Feed', inputSubRouting: 'Pre FX' });
  await fake.configureTrack(keys.track, { inputRouting: 'ARR-OD-Feed', inputSubRouting: 'Pre FX' });
  // The fixture's Song waits at its end (transition mode `wait`). The step is
  // finer than the switch lead, as the real transport tick is: the off lands
  // before the bar line on which the transposed PLAY launches its variant.
  await drive(fake, () => engine.state === 'Holding' || engine.state === 'Complete', { step: 0.02, maxSteps: 4000 });
  const bassNotes = await fake.getClipNotesAll(bass.track, bass.slot);
  assert.ok(bassNotes.notes.some(({ pitch }) => pitch === 72) && bassNotes.notes.some(({ pitch }) => pitch === 74), JSON.stringify(bassNotes));
  // The variant rebuilt after the window carries the new notes a fifth up.
  const variantSlot = bass.variants['semitones+7'].slot;
  const variantNotes = await fake.getClipNotesAll(bass.track, variantSlot);
  assert.ok(variantNotes.notes.some(({ pitch }) => pitch === 79), JSON.stringify(variantNotes));
  const keysNotes = await fake.getClipNotesAll(keys.track, keys.slot);
  assert.equal(keysNotes.notes.some(({ pitch }) => pitch === 72), false, 'the disarmed lane took nothing');
  // The variants were built after the take and again after the window.
  const builds = events(engine, 'variantsBuilt').filter(({ source, loop }) => source === 'Bass' && loop === 'Bass A');
  assert.equal(builds.length, 2, JSON.stringify(builds));
  assert.deepEqual(engine.snapshot().metrics.songs.flatMap(({ errors }) => errors), []);
});

// Review fixes (2026-10-01).

test('OD3 fix C1: a Skip inside a window switches session record off, disarms the lane and re-arms the standing lanes', async () => {
  const { fake, engine } = await prepare({
    actions: [rec('bass', 1), rec('keys', 3, 1, 'Keys', 'Keys A'), overdub('od', 5, 6)],
    bars: 12,
  });
  await engine.start();
  const bass = laneOf(engine);
  const keys = laneOf(engine, 'Keys', 'Keys A');
  await drive(fake, () => switches(fake).some(({ enabled }) => enabled));
  await fake.advanceBeats(1);
  await engine.skip();
  const written = switches(fake);
  assert.deepEqual(written.map(({ enabled }) => enabled), [true, false], JSON.stringify(written));
  assert.equal(await fake.getSessionRecord(), false);
  const offBeat = written[1].beat;
  const bassAfter = arms(fake, bass.track, offBeat, offBeat + EPS);
  assert.ok(bassAfter.some(({ armed }) => armed === false), 'the overdub lane is disarmed by the skip');
  const keysAfter = arms(fake, keys.track, offBeat, offBeat + EPS);
  assert.ok(keysAfter.some(({ armed }) => armed === true), 'the standing lane is re-armed by the skip');
  await drive(fake, () => ['Holding', 'Complete'].includes(engine.state));
  assert.equal(switches(fake).length, 2, 'nothing throws the switch again after the skip');
});

test('OD3 fix I1: windows meeting at a bar line hand the switch over without an off/on across the downbeat', async () => {
  const { fake, engine } = await prepare({
    actions: [rec('bass', 1), rec('keys', 3, 1, 'Keys', 'Keys A'), overdub('od-bass', 5, 2), overdub('od-keys', 7, 2, 'Keys', 'Keys A')],
  });
  await engine.start();
  await drive(fake, () => ['Holding', 'Complete'].includes(engine.state));
  const written = switches(fake);
  assert.deepEqual(written.map(({ enabled }) => enabled), [true, false], JSON.stringify(written));
  assert.ok(written[1].beat >= songBarBeat(engine, 9) - OVERDUB_SWITCH_LEAD_BEATS - EPS, 'the off is the second window\'s end');

  // The same loop, joined OVERDUB→OVERDUB: one window, one lane arm, one disarm.
  const joined = await prepare({ actions: [rec('bass', 1), overdub('a', 4, 2), overdub('b', 6, 2)] });
  await joined.engine.start();
  const lane = laneOf(joined.engine);
  await drive(joined.fake, () => ['Holding', 'Complete'].includes(joined.engine.state));
  assert.deepEqual(switches(joined.fake).map(({ enabled }) => enabled), [true, false]);
  const laneArms = arms(joined.fake, lane.track, songBarBeat(joined.engine, 4) - 1, songBarBeat(joined.engine, 8) + 0.5);
  assert.deepEqual(laneArms.map(({ armed }) => armed), [true, false], JSON.stringify(laneArms));
});

test('OD3 fix I3: a switch write that fails is retried, and the window still closes', async () => {
  const { fake, engine } = await prepare({ actions: [rec('bass', 1), overdub('od', 4, 2)] });
  const original = fake.setSessionRecord.bind(fake);
  let failures = 0;
  fake.setSessionRecord = async (enabled) => {
    if (!enabled && failures === 0) { failures += 1; throw new AdapterError('session_record.readback', 'late'); }
    return original(enabled);
  };
  await engine.start();
  await drive(fake, () => ['Holding', 'Complete'].includes(engine.state));
  assert.equal(failures, 1);
  assert.deepEqual(switches(fake).map(({ enabled }) => enabled), [true, false], 'the off landed on a later tick');
  assert.equal(await fake.getSessionRecord(), false);
  // 2026-10-01 night: a refused off is a held off — one warning, no red read-back toast.
  assert.equal(events(engine, 'overdubOffHeld').length, 1, 'the refusal reached the HUD once');
  assert.deepEqual(events(engine, 'error').filter(({ code }) => code === 'session_record.readback'), []);
});

test('OD3 fix I2: a Panic whose switch-off is refused still stops the Set and reports it', async () => {
  const { fake, engine } = await prepare({ actions: [rec('bass', 1), overdub('od', 4, 4)] });
  await engine.start();
  await drive(fake, () => switches(fake).some(({ enabled }) => enabled));
  const original = fake.setSessionRecord.bind(fake);
  let calls = 0;
  fake.setSessionRecord = async (enabled) => {
    calls += 1;
    if (calls === 1) throw new AdapterError('session_record.readback', 'deferred to the bar line');
    return original(enabled);
  };
  await engine.panic();
  assert.ok(fake.timeline.some(({ kind }) => kind === 'allClipsStoppedNow'), 'the Set-wide stop still ran');
  const panic = events(engine, 'panic').at(-1);
  assert.equal(panic.sessionRecordCleared, true, 'the off was retried after the stop');
  assert.equal(await fake.getSessionRecord(), false);
});

test('OD3 fix C1: Start clears a session record left on by an earlier run', async () => {
  const { fake, engine } = await prepare({ actions: [rec('bass', 1), overdub('od', 4, 2)] });
  await fake.setSessionRecord(true);
  await engine.start();
  assert.equal(await fake.getSessionRecord(), false);
});

// ODR finding (2026-10-01, the maintainer's rig, reproduced on the canonical Set by
// harness/live/overdub-engine-probe.mjs --stray-fed): a track the performer
// armed outside the plan, with MIDI arriving, records a fresh clip when the
// switch goes on, and Live then refuses the off until that clip's bar line —
// the overdub ran a bar long. The window disarms EVERY armed track in the
// Set that is not overdubbing, and restores the ones it changed.
test('OD3 fix: a track armed outside the plan is disarmed for the window and re-armed after it', async () => {
  const { fake, engine } = await prepare({ actions: [rec('bass', 1), overdub('od', 4, 2)] });
  await fake.createMidiTrack('ARR-OD-Stray');
  await fake.arm('ARR-OD-Stray', true);
  await fake.createMidiTrack('ARR-OD-Idle');
  await engine.start();
  await drive(fake, () => ['Holding', 'Complete'].includes(engine.state));
  const [on, off] = switches(fake);
  const strayArms = arms(fake, 'ARR-OD-Stray', on.beat - EPS, off.beat + EPS);
  assert.deepEqual(strayArms.map(({ armed }) => armed), [false, true], JSON.stringify(strayArms));
  assert.ok(strayArms[0].beat <= on.beat + EPS, 'disarmed before the switch went on');
  assert.ok(strayArms[1].beat >= off.beat - EPS, 're-armed after the switch went off');
  assert.equal(fake.timeline.some((entry) => entry.kind === 'arm' && entry.track === 'ARR-OD-Idle'), false, 'a track that was not armed is left alone');
  assert.equal(fake.track('ARR-OD-Stray').armed, true, 'the performer\'s arm is back after the window');
  const foreign = events(engine, 'recordingLaneArm').filter(({ track, foreign: f }) => track === 'ARR-OD-Stray' && f === true);
  assert.equal(foreign.length, 2, 'the HUD is told the Set\'s own track was disarmed and restored');
});

// ODR walk two (maintainer, 2026-10-01): the Set-wide disarm took the whole-song
// print (`ARR-Print`, armed and recording its fixed-length take since Start)
// and re-armed it at the close, cutting the print. A track already recording
// its own clip is no session-record hazard and is left as it is.
test('OD3 fix: a track already recording its own clip (the print) keeps its arm through the window', async () => {
  const { fake, engine } = await prepare({ actions: [rec('bass', 1), overdub('od', 4, 2)] });
  await fake.createMidiTrack('ARR-OD-Rolling');
  await fake.arm('ARR-OD-Rolling', true);
  await engine.start();
  // A long fixed-length record on the rolling track, as the print is.
  await fake.fireSlot('ARR-OD-Rolling', 0, { recordLengthBeats: 48, quantization: 'bar' });
  await drive(fake, () => ['Holding', 'Complete'].includes(engine.state));
  const [on, off] = switches(fake);
  assert.deepEqual(arms(fake, 'ARR-OD-Rolling', on.beat - EPS, off.beat + EPS), [], 'a recording track is never touched');
  assert.equal(fake.slot('ARR-OD-Rolling', 0).isRecording || fake.slot('ARR-OD-Rolling', 0).hasClip, true);
  assert.deepEqual(arms(fake, 'ARR-Print', on.beat - EPS, off.beat + EPS), [], 'the print keeps its arm');
});

test('OD3 fix (ODR 3): the window parks Live\'s selection on the lane before the switch goes on and returns it to the Source after the off', async () => {
  const { fake, engine } = await prepare({
    actions: [rec('bass', 1), play('bass-play', 3, 2), overdub('od', 5, 2), play('bass-again', 7, 2)],
  });
  await engine.start();
  const bass = laneOf(engine);
  const sourceTrack = engine.currentEngine.bindings.sources.Bass.track;
  // The capture focus put the Source on Push for the take.
  await drive(fake, () => fake.selectedTrack === sourceTrack);
  // Mid-window the performer taps the Source's monitor: the focus must wait.
  await drive(fake, () => switches(fake).length === 1);
  await fake.advanceBeats(2);
  engine.currentEngine.focusPerformerSource('source-midi-1');
  await drive(fake, () => engine.state === 'Complete');

  const [on, off] = switches(fake);
  const selections = fake.timeline.filter(({ kind }) => kind === 'trackSelected');
  const toLane = selections.find(({ track, beat }) => track === bass.track && beat >= on.beat - 1);
  assert.ok(toLane && toLane.beat <= on.beat + EPS, `the lane is selected before the switch: ${JSON.stringify(selections)}`);
  assert.equal(
    selections.some(({ track, beat }) => track === sourceTrack && beat >= toLane.beat && beat < off.beat - EPS),
    false,
    `the Source is never selected while the switch is on: ${JSON.stringify(selections)}`,
  );
  const back = selections.find(({ track, beat }) => track === sourceTrack && beat >= off.beat - EPS);
  assert.ok(back, `the Source comes back after the off: ${JSON.stringify(selections)}`);
  assert.equal(fake.selectedTrack, sourceTrack);
  assert.deepEqual(engine.snapshot().metrics.songs.flatMap(({ errors }) => errors), []);
});

test('OD3 (rule 1 lifted): a DUB starting on the bar its REC ends opens on the landing take and the feed lands in the loop', async () => {
  const { fake, engine } = await prepare({
    actions: [rec('bass', 1), overdub('od', 3, 2), play('bass-play', 5, 4)],
  });
  await engine.start();
  const bass = laneOf(engine);
  await drive(fake, () => engine.state === 'Complete');
  const [on, off, ...rest] = switches(fake);
  assert.deepEqual(rest, []);
  const endOfTake = songBarBeat(engine, 3);
  assert.ok(on.beat >= endOfTake - OVERDUB_SWITCH_LEAD_BEATS - EPS && on.beat < endOfTake + 0.5, `on at ${on.beat} for the take's end bar at ${endOfTake}`);
  assert.ok(Math.abs(off.beat - songBarBeat(engine, 5)) < 0.5, `off at ${off.beat}`);
  const slot = await fake.getSlot(bass.track, bass.slot);
  assert.equal(slot.lengthBeats, 2 * BAR, 'the take keeps its fixed length');
  assert.equal(slot.isRecording, false);
  // The REC joins the DUB: no finite stop disarms the lane during the take,
  // and the DUB does not relaunch (or stop) the slot the take is landing in
  // (the engine-probe's first --joined boot: a stop and a relaunch queued
  // 0.4 beat after a bar line were applied at once and cut the take to 4).
  const takeStart = songBarBeat(engine, 1);
  assert.deepEqual(arms(fake, bass.track, takeStart, on.beat - EPS).filter(({ armed }) => !armed), [], 'no disarm during the take');
  const relaunches = fake.timeline.filter((entry) => (entry.kind === 'slotQueued' || entry.kind === 'stopQueued') && entry.track === bass.track && entry.beat > takeStart + 1 && entry.beat < off.beat);
  assert.deepEqual(relaunches, [], `no relaunch of the landing take: ${JSON.stringify(relaunches)}`);
  assert.deepEqual(engine.snapshot().metrics.songs.flatMap(({ errors }) => errors), []);
});

test('OD3 (rule 1 lifted): a REC inside its lookahead waits while the switch is on, and still lands on its bar', async () => {
  // On Live a deferred record is sent up to 8 s early and the bridge fires
  // it ~0.3 beat into the bar before its target — the bar the window closes
  // on — so the Keys take started under the switch and the off was held to
  // its end (overdub-engine-probe --joined, boot two). The Fake has no
  // deferred send, so the hold is forced across the close bar here: the
  // scheduler must defer the REC, not drop it.
  const { fake, engine } = await prepare({
    actions: [rec('bass', 1), overdub('od', 3, 2), play('bass-play', 5, 4), rec('keys', 6, 1, 'Keys', 'Keys A'), play('keys-play', 7, 2, 'Keys', 'Keys A')],
  });
  await engine.start();
  const keys = laneOf(engine, 'Keys', 'Keys A');
  const closeBar = songBarBeat(engine, 5);
  const releaseBeat = closeBar + 0.6;
  const scheduler = engine.currentEngine.scheduler;
  const stateHold = scheduler.recordHold;
  scheduler.recordHold = () => stateHold() || (fake.transport.beats >= closeBar - 0.5 && fake.transport.beats < releaseBeat);
  await drive(fake, () => engine.state === 'Complete');
  // (The window's close re-arms the standing Keys lane at the off; the fire is the REC.)
  const launch = fake.timeline.find((entry) => entry.beat >= closeBar - 0.5 && entry.track === keys.track && entry.kind === 'slotQueued');
  assert.ok(launch && launch.beat >= releaseBeat - EPS, `the Keys REC waits for the hold: ${JSON.stringify(launch)}`);
  const slot = await fake.getSlot(keys.track, keys.slot);
  assert.equal(slot.hasClip, true, 'the Keys take still lands');
  assert.equal(slot.lengthBeats, BAR);
  assert.deepEqual(engine.snapshot().metrics.songs.flatMap(({ errors }) => errors), []);
});

// 2026-10-01 night (the maintainer's rig, 3 runs in 10): a track armed after the
// window opened, with MIDI arriving, records a fresh clip and Live holds the
// off to the next bar line. The engine closes the window anyway — the lane
// disarmed on time — says once what held it, never raises the read-back as
// an error, and re-arms the standing lanes only once the switch lets go.
test('a held off closes the window on time, names the fresh take once, and restores after the switch lets go', async () => {
  const { fake, engine } = await prepare({
    actions: [rec('bass', 1), play('bass-play', 3, 2), overdub('od', 5, 2), play('bass-again', 7, 2), rec('keys', 3, 1, 'Keys', 'Keys A'), play('keys-play', 5, 4, 'Keys', 'Keys A')],
  });
  await engine.start();
  const bass = laneOf(engine);
  const keys = laneOf(engine, 'Keys', 'Keys A');
  await drive(fake, () => switches(fake).length >= 1);
  await fake.createMidiTrack('ARR-OD-Feed');
  await fake.createMidiClip('ARR-OD-Feed', 0, { lengthBeats: BAR, name: 'feed' });
  await fake.addMidiNotes('ARR-OD-Feed', 0, [{ pitch: 72, startTime: 0.3, duration: 0.2 }]);
  await fake.fireSlot('ARR-OD-Feed', 0, { quantization: 'beat' });
  await fake.createMidiTrack('ARR-OD-Stray');
  await fake.configureTrack('ARR-OD-Stray', { inputRouting: 'ARR-OD-Feed', monitorState: 'off' });
  await fake.arm('ARR-OD-Stray', true);
  await drive(fake, () => engine.state === 'Complete');

  const endBeat = songBarBeat(engine, 7);
  const [, off, ...rest] = switches(fake);
  assert.deepEqual(rest, []);
  assert.equal(off.enabled, false);
  assert.ok(Math.abs(off.beat - (endBeat + BAR)) < EPS, `the off applied at the next bar line: ${off.beat}`);
  const held = events(engine, 'overdubOffHeld');
  assert.equal(held.length, 1, 'said once');
  assert.deepEqual(held[0].tracks, ['ARR-OD-Stray']);
  assert.deepEqual(events(engine, 'error').filter(({ code }) => /session_record|overdub/u.test(code ?? '')), []);
  const bassOff = arms(fake, bass.track, endBeat - 1, endBeat + 0.5);
  assert.deepEqual(bassOff.map(({ armed }) => armed), [false], 'the lane disarms at the window end, not a bar late');
  const keysBack = arms(fake, keys.track, endBeat - 1, Infinity).filter(({ armed }) => armed);
  assert.ok(keysBack.length >= 1 && keysBack[0].beat >= off.beat - EPS, 'the standing lane re-arms after the switch lets go');
});
