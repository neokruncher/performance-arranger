// K6: the kit-transition probe's plan runs end to end on the Fake before its
// first boot (plan template rule), and its judge tells a kit change from none.
import assert from 'node:assert/strict';
import test from 'node:test';
import { FakeLive } from '../core/adapter/fake-live.js';
import { compileSong } from '../core/compile/compile.js';
import { provisionRig } from '../core/setup/provision.js';
import { ShowEngine } from '../core/show/show.js';
import {
  CONTROL_VARIATIONS, KIT_SONGS, KIT_TRACK, envelopeDistance, judgeKitTransition, kitTransitionPlan,
} from './kit-transition-checks.mjs';

async function drive(fake, predicate, { maxSteps = 2_000, step = 0.5 } = {}) {
  for (let count = 0; count < maxSteps; count += 1) {
    if (predicate()) return;
    await fake.advanceBeats(step);
  }
  throw new Error('kit transition drive exceeded its step budget');
}

test('the kit plan compiles one variation recall per Song on the kit Source', () => {
  const plan = kitTransitionPlan();
  const compiled = plan.songs.map((song) => compileSong(song, { schemaVersion: 2, rig: plan.rig }));
  assert.deepEqual(compiled.map(({ errors }) => errors), [[], []]);
  assert.deepEqual(compiled.map(({ song }) => song.variations), [
    [{ source: 'Drums', variation: 0 }],
    [{ source: 'Drums', variation: 1 }],
  ]);
  const control = kitTransitionPlan({ variations: CONTROL_VARIATIONS });
  assert.deepEqual(control.songs.map(({ sources }) => sources[0].variation), [0, 0]);
});

test('on the Fake, Start recalls 909 and Continue into the second Song recalls 808 on the kit track', async () => {
  const plan = kitTransitionPlan();
  const compiled = plan.songs.map((song) => compileSong(song, { schemaVersion: 2, rig: plan.rig }));
  const fake = new FakeLive({ tempo: 120, bulkTrackVolume: true });
  await fake.createMidiTrack(KIT_TRACK);
  fake.defineDrumRack(KIT_TRACK, {
    variations: [Array(16).fill(0), Array(16).fill(17)],
    mappedMacros: Array.from({ length: 16 }, (_, index) => index),
  });
  const setup = await provisionRig(fake, plan.rig, compiled, { mode: 'Idle', printEnabled: false });
  const engine = new ShowEngine({ adapter: fake, show: plan, fixedSetup: setup });
  await engine.start();
  await drive(fake, () => engine.snapshot().waiting === true);
  assert.equal(engine.snapshot().songId, KIT_SONGS[0].id);
  await engine.continue();
  await drive(fake, () => engine.snapshot().songId === KIT_SONGS[1].id && engine.state === 'Running');
  assert.deepEqual(
    fake.timeline.filter(({ kind }) => kind === 'rackVariation').map(({ track, index }) => [track, index]),
    [[KIT_TRACK, 0], [KIT_TRACK, 1]],
  );
  assert.deepEqual((await fake.rackVariations(KIT_TRACK)).macros.map(({ value }) => value), Array(16).fill(17));
});

test('the judge hears a kit change only when prints differ across the transition and agree within a Song', () => {
  const kick = [0.9, 0.5, 0.2, 0.1, 0.05, 0.02];
  const boom = [0.8, 0.7, 0.6, 0.5, 0.4, 0.3];
  const print = (envelope) => ({ peak: Math.max(...envelope), envelope });
  const changed = judgeKitTransition({ a: [print(kick), print(kick)], b: [print(boom), print(boom)] }, { floor: 0.002 });
  assert.equal(changed.ok, true, JSON.stringify(changed));
  assert.equal(changed.distances.withinA, 0);

  const unchanged = judgeKitTransition({ a: [print(kick), print(kick)], b: [print(kick), print(kick)] }, { floor: 0.002 });
  assert.equal(unchanged.ok, false);
  const noisy = judgeKitTransition({ a: [print(kick), print(boom)], b: [print(boom), print(kick)] }, { floor: 0.002 });
  assert.equal(noisy.ok, false, 'a Song whose own prints disagree proves nothing');
  const silent = judgeKitTransition({ a: [print([0, 0]), print(kick)], b: [print(boom), print(boom)] }, { floor: 0.002 });
  assert.match(silent.failures.join(' '), /at or below the floor/u);
  assert.equal(envelopeDistance([], kick), Number.POSITIVE_INFINITY);
});
