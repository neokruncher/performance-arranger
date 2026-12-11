// KR fix: the stored-take probe's plan runs end to end on the Fake before its
// first boot (plan template rule), and its judge tells a stopped take from one
// that plays on.
import assert from 'node:assert/strict';
import test from 'node:test';
import { FakeLive } from '../core/adapter/fake-live.js';
import { compileSong } from '../core/compile/compile.js';
import { provisionRig } from '../core/setup/provision.js';
import { ShowEngine } from '../core/show/show.js';
import { TAKE_SONG_ID, judgeStoredTake, storedTakePlan } from './stored-take-checks.mjs';

test('the plan compiles a stored take with a stop at its end', () => {
  const plan = storedTakePlan();
  const [compiled] = plan.songs.map((song) => compileSong(song, { schemaVersion: 2, rig: plan.rig }));
  assert.deepEqual(compiled.errors, []);
  const events = compiled.parts.flatMap(({ events: partEvents }) => partEvents);
  assert.deepEqual(events.map(({ kind, songBar, synthetic }) => [kind, songBar, synthetic ?? null]), [
    ['recordLoop', 3, null],
    ['stopLoop', 4, 'storedTakeStop'],
    ['playLoop', 5, null],
    ['stopLoop', 6, 'finitePlaybackStop'],
  ]);
});

test('on the Fake, the take slot is silent the bar after the take and plays the bar after that', async () => {
  const plan = storedTakePlan();
  const compiled = plan.songs.map((song) => compileSong(song, { schemaVersion: 2, rig: plan.rig }));
  const fake = new FakeLive({ tempo: 120, bulkTrackVolume: true });
  const routes = Object.fromEntries(plan.rig.sourceBank.filter(({ type }) => type === 'midi')
    .map(({ id }) => [id, { outputRouting: '' }]));
  const setup = await provisionRig(fake, plan.rig, compiled, { mode: 'Idle', printEnabled: false, routes });
  const engine = new ShowEngine({ adapter: fake, show: plan, fixedSetup: setup });
  await engine.start();
  assert.equal(engine.snapshot().songId, TAKE_SONG_ID);
  const { track, slot } = engine.currentEngine.bindings.loops.Keys['Keys Loop 1'];
  const polls = [];
  for (let step = 0; step < 400 && engine.state !== 'Complete'; step += 1) {
    await fake.advanceBeats(0.25);
    const state = await fake.getSlot(track, slot);
    polls.push({ beat: (await fake.getTransport()).beats, isPlaying: state.isPlaying, isRecording: state.isRecording });
  }
  const takeEndBeat = polls.find(({ isRecording }, index) => index > 0 && !isRecording && polls[index - 1].isRecording).beat;
  const heard = (from, to) => polls.some(({ beat, isPlaying }) => isPlaying && beat > from && beat < to);
  assert.equal(heard(takeEndBeat + 0.25, takeEndBeat + 3.75), false, 'bar 2 silent');
  assert.equal(heard(takeEndBeat + 4.25, takeEndBeat + 7.75), true, 'bar 3 plays');
  const judged = judgeStoredTake({
    lengthBeats: (await fake.getSlot(track, slot)).lengthBeats,
    beatPeaks: [0.3, 0, 0, 0, 0.5, 0.5, 0.5, 0.5, 0.2, 0, 0, 0],
    polls,
    takeEndBeat,
  }, { floor: 0.002 });
  assert.equal(judged.ok, true, JSON.stringify(judged));
});

test('the judge refuses a take that plays on, a clipped last beat, or a short take', () => {
  const quiet = { lengthBeats: 4, polls: [], takeEndBeat: 4 };
  const good = [0.3, 0, 0, 0, 0.5, 0.5, 0.5, 0.5, 0.2, 0, 0, 0];
  assert.equal(judgeStoredTake({ ...quiet, beatPeaks: good }, { floor: 0.002 }).ok, true);
  const playsOn = [0.3, 0.5, 0.5, 0.5, 0.5, 0.5, 0.5, 0.5, 0.2, 0, 0, 0];
  assert.match(judgeStoredTake({ ...quiet, beatPeaks: playsOn }, { floor: 0.002 }).failures.join(' '), /bar 2 sounds/u);
  const clipped = [0.3, 0, 0, 0, 0.5, 0.5, 0.5, 0, 0.2, 0, 0, 0];
  assert.match(judgeStoredTake({ ...quiet, beatPeaks: clipped }, { floor: 0.002 }).failures.join(' '), /bar 3 misses/u);
  assert.match(judgeStoredTake({ ...quiet, lengthBeats: 3.5, beatPeaks: good }, { floor: 0.002 }).failures.join(' '), /3.5 beats/u);
  const slotPlayed = { ...quiet, beatPeaks: good, polls: [{ beat: 6, isPlaying: true, isRecording: false }] };
  assert.match(judgeStoredTake(slotPlayed, { floor: 0.002 }).failures.join(' '), /played in bar 2/u);
});
