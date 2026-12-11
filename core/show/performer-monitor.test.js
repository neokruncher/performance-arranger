import assert from 'node:assert/strict';
import test from 'node:test';
import { FakeLive } from '../adapter/fake-live.js';
import { compileSong } from '../compile/compile.js';
import { planRigFromProfile } from '../model/migrate.js';
import { normalizePlan } from '../model/normalize.js';
import { provisionRig } from '../setup/provision.js';
import { STANDARD_RIG_PROFILE } from '../setup/rig-profile.js';
import { ShowEngine } from './show.js';

// S2f (maintainer, 2026-09-09: "policy yes"): the performer's monitor selection is
// an overlay on the running show's own MonitorController — effective =
// planned OR capture OR performer. It never closes a gate the plan opened,
// Start keeps it, a Song transition keeps it, Stop drops it. These are the
// core-level proofs on FakeLive; the runtime verb and the HUD sit on top.

const A = 'ARR-S1-MIDI'; // source-midi-1: the plan's Monitor On
const B = 'ARR-S2-MIDI'; // source-midi-2: the performer's pick

function song(number, { synth = false } = {}) {
  return {
    id: `song-${number}`,
    name: `Song ${number}`,
    bpm: 120,
    timeSig: { num: 4, den: 4 },
    captureMetronome: 'off',
    sources: [{
      alias: 'Keys', type: 'midi', sourceBankId: 'source-midi-1', laneIds: ['loop-midi-1'], loops: ['Keys A'],
    }, ...(synth ? [{
      alias: 'Synth', type: 'midi', sourceBankId: 'source-midi-2', laneIds: ['loop-midi-2'], loops: ['Synth A'],
    }] : [])],
    assets: [],
    parts: [{
      id: 'cycle',
      name: 'Cycle',
      bars: 4,
      actions: [
        { id: 'monitor-on', type: 'monitorOn', bar: 1, source: 'Keys', quantization: 'bar', warningBars: 1 },
        { id: 'monitor-off', type: 'monitorOff', bar: 3, source: 'Keys', quantization: 'bar', warningBars: 1 },
      ],
    }],
    arrangement: [{ partId: 'cycle', repeats: 1 }],
    transition: { mode: 'auto' },
  };
}

async function prepareShow({ songs = [song(1), song(2)] } = {}) {
  const show = normalizePlan({
    schemaVersion: 2,
    name: 'Performer monitor',
    rig: planRigFromProfile(STANDARD_RIG_PROFILE),
    songs,
  });
  const compiled = show.songs.map((entry) => compileSong(entry, { schemaVersion: 2, rig: show.rig }));
  const fake = new FakeLive({ tempo: 120, bulkTrackVolume: true });
  const setup = await provisionRig(fake, show.rig, compiled, {
    printEnabled: false,
    routes: {
      'source-audio-1': { inputRouting: 'Ext. In', inputSubRouting: '1' },
      'source-midi-1': { inputRouting: 'All Ins', inputSubRouting: 'All Channels' },
      'source-midi-2': { inputRouting: 'All Ins', inputSubRouting: 'All Channels' },
    },
  });
  const engine = new ShowEngine({ adapter: fake, show, fixedSetup: setup });
  const routing = async (track) => (await fake.inspectTrack(track)).inputRouting;
  const gateWrites = (track) => fake.timeline.filter(({ kind, track: name }) => kind === 'inputGate' && name === track);
  const drive = async (predicate, { maxSteps = 400, step = 0.5 } = {}) => {
    for (let count = 0; count < maxSteps; count += 1) {
      if (predicate()) return;
      await fake.advanceBeats(step);
    }
    throw new Error('performer-monitor drive exceeded its step budget');
  };
  const plannedOpen = () => engine.currentEngine?.monitor.desired.get('Keys') === true
    && fake.timeline.some(({ kind, track, enabled }) => kind === 'inputGate' && track === A && enabled);
  return { show, fake, setup, engine, routing, gateWrites, drive, plannedOpen };
}

test('S2f: with a planned Monitor On on A, the performer opens B beside it and OFF leaves A open with B at No Input', async () => {
  const { engine, routing, drive, plannedOpen } = await prepareShow();
  await engine.start();
  await drive(() => engine.state === 'Running' && plannedOpen());
  assert.equal(await routing(A), 'All Ins');
  assert.equal(await routing(B), 'No Input');

  const picked = await engine.selectPerformerMonitor({ midi: 'source-midi-2', audio: [] });
  assert.deepEqual({ midi: picked.midi, audio: picked.audio }, { midi: 'source-midi-2', audio: [] });
  assert.deepEqual(picked.applied.map(({ sourceBankId, inputEnabled }) => [sourceBankId, inputEnabled]), [['source-midi-2', true]]);
  assert.equal(await routing(A), 'All Ins', 'the planned gate is untouched');
  assert.equal(await routing(B), 'All Ins');
  assert.deepEqual(engine.performerMonitor, { midi: 'source-midi-2', audio: [] });
  assert.deepEqual(engine.plannedMonitorBanks(), ['source-midi-1']);

  const off = await engine.selectPerformerMonitor({ midi: null, audio: [] });
  assert.deepEqual(off.applied.map(({ sourceBankId, inputEnabled }) => [sourceBankId, inputEnabled]), [['source-midi-2', false]]);
  assert.equal(await routing(A), 'All Ins', 'exactly the planned state remains');
  assert.equal(await routing(B), 'No Input');
  assert.deepEqual(engine.performerMonitor, { midi: null, audio: [] });

  // Paused is a state the rail serves too: the write goes through the same controller.
  await engine.pause();
  assert.equal(engine.state, 'Paused');
  await engine.selectPerformerMonitor({ midi: 'source-midi-2', audio: ['source-audio-1'] });
  assert.equal(await routing(B), 'All Ins');
  assert.equal(await routing('ARR-S1-Audio'), 'Ext. In');
  await engine.resume();
  await engine.selectPerformerMonitor({ midi: null, audio: [] });
  assert.equal(await routing(B), 'No Input');
  assert.equal(await routing('ARR-S1-Audio'), 'No Input');
  assert.equal(await routing(A), 'All Ins');
});

test('S2f: a planned Monitor Off under a performer-held Source leaves it open until the performer lets go', async () => {
  const { engine, routing, drive, plannedOpen } = await prepareShow();
  await engine.start();
  await drive(() => engine.state === 'Running' && plannedOpen());
  await engine.selectPerformerMonitor({ midi: 'source-midi-1', audio: [] });
  assert.equal(await routing(A), 'All Ins');

  await drive(() => engine.currentEngine?.monitor.desired.get('Keys') === false);
  assert.equal(await routing(A), 'All Ins', 'overlay OR planned: the performer still holds it');
  assert.deepEqual(engine.plannedMonitorBanks(), []);

  await engine.selectPerformerMonitor({ midi: null, audio: [] });
  assert.equal(await routing(A), 'No Input', 'the plan wins once the overlay drops');
});

test('S2f: Start keeps the rail\'s selection without a closing write, and a Song transition keeps it too', async () => {
  const { engine, routing, gateWrites, drive, plannedOpen } = await prepareShow();
  const held = await engine.selectPerformerMonitor({ midi: 'source-midi-2', audio: [] });
  assert.deepEqual(held.applied, [], 'nothing runs yet: the selection is recorded for Start');
  assert.deepEqual(engine.performerMonitor, { midi: 'source-midi-2', audio: [] });

  await engine.start();
  assert.equal(await routing(B), 'All Ins', 'the incoming engine adopted the selection before playing');
  assert.deepEqual(gateWrites(B).map(({ enabled }) => enabled), [true], 'the plan\'s first gate writes did not close it');
  await drive(() => engine.state === 'Running' && plannedOpen());
  assert.equal(await routing(A), 'All Ins');
  assert.equal(await routing(B), 'All Ins');

  await drive(() => engine.state === 'Running' && engine.cache.current.songId === 'song-2');
  assert.equal(await routing(B), 'All Ins', 'a Song transition keeps the selection');
  assert.equal(gateWrites(B).some(({ enabled }) => !enabled), false, 'never closed across the transition');
  assert.deepEqual(engine.performerMonitor, { midi: 'source-midi-2', audio: [] });
  await drive(() => plannedOpen());
  assert.equal(await routing(A), 'All Ins');
  const off = await engine.selectPerformerMonitor({ midi: null, audio: [] });
  assert.deepEqual(off.applied.map(({ sourceBankId }) => sourceBankId), ['source-midi-2']);
  assert.equal(await routing(B), 'No Input');
  assert.equal(await routing(A), 'All Ins');
});

test('S2f: Stop drops the overlay and idles every Source; a Source without a capture route is refused before any write', async () => {
  const { engine, routing, gateWrites, drive, plannedOpen } = await prepareShow();
  await engine.start();
  await drive(() => engine.state === 'Running' && plannedOpen());
  await assert.rejects(
    () => engine.selectPerformerMonitor({ midi: 'source-midi-3', audio: [] }),
    { code: 'show.monitor_source' },
  );
  assert.deepEqual(gateWrites('ARR-S3-MIDI'), []);
  await assert.rejects(
    () => engine.selectPerformerMonitor({ midi: null, audio: ['source-audio-9'] }),
    { code: 'show.monitor_source' },
  );

  await engine.selectPerformerMonitor({ midi: 'source-midi-2', audio: [] });
  assert.equal(await routing(B), 'All Ins');
  await engine.stop();
  assert.equal(engine.state, 'Complete');
  assert.equal(await routing(B), 'No Input');
  assert.equal(await routing(A), 'No Input');
  assert.deepEqual(engine.performerMonitor, { midi: null, audio: [] });
  assert.deepEqual(engine.plannedMonitorBanks(), []);
});

// The maintainer at the rig (2026-09-09): the transition's routing pass mutes every
// Source the Song does not use, so an overlay pick on an unused MIDI Source
// opened its input, read back fine, and sounded nothing. Effective mute =
// NOT (planned active OR performer open): the Source is unmuted while the
// performer holds it and back at the plan's mute once it leaves; a Song
// transition never re-mutes a held Source; Stop restores the plan's mutes.
test('S2f mute: picking a MIDI Source the Song does not use unmutes it, OFF re-mutes it, and the Song\'s own Source stays unmuted', async () => {
  const { engine, fake, drive, plannedOpen } = await prepareShow();
  // T5: an instrument on each MIDI Source, so the Fake's ear can judge them.
  for (const track of [A, B]) await fake.ensureStockDevice(track, 'Operator');
  const muted = async (track) => (await fake.inspectTrack(track)).muted;
  await engine.start();
  await drive(() => engine.state === 'Running' && plannedOpen());
  assert.equal(await muted(A), false, 'the Song uses A: the transition unmuted it');
  assert.equal(await muted(B), true, 'the Song does not use B: the transition muted it');

  assert.equal(fake.audibleTracks().includes(B), false, 'the ear: B is silent before the pick');
  await engine.selectPerformerMonitor({ midi: 'source-midi-2', audio: [] });
  assert.equal(await muted(B), false, 'held by the performer: unmuted');
  assert.equal(await muted(A), false);
  assert.ok(fake.audibleTracks().includes(B), 'the ear: B sounds its input once picked');
  assert.ok(fake.audibleTracks().includes(A), 'and the plan\'s Monitor On keeps A sounding');

  await engine.selectPerformerMonitor({ midi: null, audio: [] });
  assert.equal(await muted(B), true, 'back at the plan: muted, unused');
  assert.equal(fake.audibleTracks().includes(B), false, 'the ear: B silent again after OFF');
  assert.equal(await muted(A), false, 'the plan keeps its own Source unmuted');

  await engine.selectPerformerMonitor({ midi: 'source-midi-1', audio: [] });
  await engine.selectPerformerMonitor({ midi: null, audio: [] });
  assert.equal(await muted(A), false, 'a used Source is untouched by the overlay');
});

test('S2f mute: a Song transition keeps an overlay Source unmuted even when the outgoing Song used it and the incoming one does not, and Stop restores the plan\'s mutes', async () => {
  // Song 1 uses B (Synth); Song 2 does not, so its routing pass would mute B
  // (`muted: !active`) — unless the performer holds it.
  const { engine, fake, drive, plannedOpen } = await prepareShow({ songs: [song(1, { synth: true }), song(2)] });
  const muted = async (track) => (await fake.inspectTrack(track)).muted;
  const muteWrites = [];
  const original = fake.configureTrack.bind(fake);
  fake.configureTrack = async (track, options) => {
    if (track === B && options?.muted !== undefined) muteWrites.push(options.muted);
    return original(track, options);
  };
  await engine.start();
  await drive(() => engine.state === 'Running' && plannedOpen());
  assert.equal(await muted(B), false, 'Song 1 uses B');
  await engine.selectPerformerMonitor({ midi: 'source-midi-2', audio: [] });
  assert.equal(await muted(B), false);
  const writesBefore = muteWrites.length;

  await drive(() => engine.state === 'Running' && engine.cache.current.songId === 'song-2');
  assert.equal(await muted(B), false, 'the routing pass treated the held Source as active');
  assert.equal(muteWrites.slice(writesBefore).includes(true), false, 'never re-muted across the transition');
  assert.equal(await muted(A), false);

  await engine.selectPerformerMonitor({ midi: null, audio: [] });
  assert.equal(await muted(B), true, 'OFF in Song 2: muted, as Song 2 does not use it');
  await engine.selectPerformerMonitor({ midi: 'source-midi-2', audio: [] });
  assert.equal(await muted(B), false);

  await engine.stop();
  assert.equal(engine.state, 'Complete');
  assert.equal(await muted(B), true, 'Stop: the plan\'s mute');
  assert.equal(await muted(A), true, 'Stop idles every Source');
  assert.deepEqual(engine.performerMonitor, { midi: null, audio: [] });
});
