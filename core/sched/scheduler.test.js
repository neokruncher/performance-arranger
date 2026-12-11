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

// S3b: the join rule as the Fake hears it, after the pattern in
// core/show/fixed-pool-show.test.js. `audibleTracks()` is sampled every beat
// (mid-beat, so a bar-quantized stop has landed); a joined boundary never goes
// silent and an unjoined block end does.

const ROUTES = Object.freeze({
  'source-audio-1': { inputRouting: 'Ext. In', inputSubRouting: '1', preparedState: 'Guitar' },
});

function show(parts) {
  return normalizePlan({
    schemaVersion: 2,
    name: 'Join rule on the Fake',
    rig: planRigFromProfile(STANDARD_RIG_PROFILE),
    songs: [{
      id: 'join',
      name: 'Join',
      bpm: 120,
      timeSig: { num: 4, den: 4 },
      captureMetronome: 'off',
      sources: [{ alias: 'Guitar', type: 'audio', sourceBankId: 'source-audio-1', loops: ['Guitar A'] }],
      assets: [],
      parts: parts.map((part) => ({ bars: 4, name: part.id, ...part })),
      arrangement: parts.map(({ id }) => ({ partId: id, repeats: 1 })),
      transition: { mode: 'auto' },
    }],
  });
}

const rec = (id, bar) => ({ id, type: 'recordLoop', bar, durationBars: 1, source: 'Guitar', loop: 'Guitar A' });
const play = (id, bar, durationBars) => ({
  id, type: 'playLoop', bar, durationBars, source: 'Guitar', loop: 'Guitar A',
});

async function run(plan) {
  assert.deepEqual(validatePlan(plan), { ok: true, errors: [] });
  const compiled = plan.songs.map((song) => compileSong(song, { schemaVersion: 2, rig: plan.rig }));
  assert.deepEqual(compiled[0].errors, []);
  const fake = new FakeLive({ tempo: 120, bulkTrackVolume: true });
  const setup = await provisionRig(fake, plan.rig, compiled, { routes: ROUTES });
  const engine = new ShowEngine({ adapter: fake, show: plan, fixedSetup: setup });
  const samples = [];
  await engine.start();
  for (let step = 0; step < 4_000 && engine.state !== 'Complete'; step += 1) {
    await fake.advanceBeats(0.5);
    const { beats } = await fake.getTransport();
    if (Math.abs((beats % 1) - 0.5) < 1e-6) samples.push({ beats, audible: fake.audibleTracks() });
  }
  assert.equal(engine.state, 'Complete');
  const queued = (actionId) => engine.hud.events.find(({ type, actionId: id }) => (
    type === 'actionQueued' && id === actionId
  ));
  // The loop's track is the one its record was queued on.
  const track = queued('rec').track;
  assert.match(track, /^ARR-L\d+-Audio$/u);
  const audibleAt = (fromBeat, toBeat) => samples
    .filter(({ beats }) => beats > fromBeat && beats < toBeat)
    .map(({ audible }) => audible.includes(track));
  return { fake, track, queued, audibleAt };
}

describe('the Fake hears the join rule', () => {
  test('a PLAY joined across a Part boundary is audible on every beat', async () => {
    const { queued, audibleAt } = await run(show([
      { id: 'a', actions: [rec('rec', 1), play('play-a', 2, 3)] },
      { id: 'b', actions: [play('play-b', 1, 4)] },
    ]));
    const from = queued('play-a').targetBeat;
    const to = queued('play-b').targetBeat + 16;
    const heard = audibleAt(from, to);
    assert.equal(heard.length, 28);
    assert.deepEqual(heard.filter((audible) => !audible), []);
  });

  test('without the block in Part B, the first beat of Part B is silent', async () => {
    const { queued, audibleAt } = await run(show([
      { id: 'a', actions: [rec('rec', 1), play('play-a', 2, 3)] },
      { id: 'b', actions: [{ id: 'cue', type: 'cue', bar: 4, text: 'End' }] },
    ]));
    const boundary = queued('play-a').targetBeat + 12;
    assert.deepEqual(audibleAt(boundary - 1, boundary), [true]);
    assert.deepEqual(audibleAt(boundary, boundary + 1), [false]);
  });

  // KR walk (maintainer at the rig, 2026-09-15): REC in bar 1 and PLAY in bar 3, and
  // the take played on through bar 2. A finished fixed-length take plays on in
  // Live (and on the Fake); the compiler marked it `store` and nothing stopped it.
  test('a REC with no touching PLAY is silent from its end until the next block', async () => {
    const { queued, audibleAt } = await run(show([
      { id: 'a', actions: [rec('rec', 1), play('play', 3, 1)] },
    ]));
    const takeEnd = queued('rec').targetBeat + 4;
    assert.deepEqual(audibleAt(takeEnd, takeEnd + 4), [false, false, false, false], 'bar 2 must be silent');
    assert.deepEqual(audibleAt(takeEnd + 4, takeEnd + 8), [true, true, true, true], 'bar 3 plays the take');
  });

  test('REC then a touching PLAY rolls into playback through the handoff, with no launch', async () => {
    const { fake, track, queued, audibleAt } = await run(show([
      { id: 'a', actions: [rec('rec', 2), play('play', 3, 2)] },
    ]));
    const playBeat = queued('play').targetBeat;
    assert.deepEqual(queued('play').readback, { autoPlayHandoff: true });
    assert.deepEqual(audibleAt(playBeat, playBeat + 8).filter((audible) => !audible), []);
    assert.equal(fake.timeline.some(({ kind, track: queuedTrack, at }) => (
      kind === 'slotQueued' && queuedTrack === track && at === playBeat
    )), false);
  });
});
