// S3c: the join-rule ear runs end to end on FakeLive before its first boot
// (the TR template rule). The printer is the Fake's ear, `audibleTracks()`,
// sampled mid-beat; the orchestration, the plan and the windows are the ones
// the Live gate runs.
import assert from 'node:assert/strict';
import test from 'node:test';
import { FakeLive } from '../core/adapter/fake-live.js';
import { judgeAcceptanceChecks } from './acceptance-checks.mjs';
import { measureSeries3Ear } from '../harness/live/acceptance-series3.mjs';

const ROUTES = { 'source-audio-1': { inputRouting: 'Ext. In', inputSubRouting: '1' } };

function fakeEar(fake) {
  return {
    seedTake: async (track, slot) => {
      Object.assign(fake.slot(track, slot), { hasClip: true, hasStopButton: false, lengthBeats: 4 });
    },
    waitUntil: async (predicate, label) => {
      for (let step = 0; step < 2_000; step += 1) {
        if (await predicate()) return;
        await fake.advanceBeats(0.25);
      }
      throw new Error(`the Fake never reached: ${label}`);
    },
    printBeats: async ({ fromBeat, beats, loopTrack }) => {
      const peaks = [];
      for (let beat = fromBeat; beat < fromBeat + beats; beat += 1) {
        while ((await fake.getTransport()).beats < beat + 0.5) await fake.advanceBeats(0.25);
        peaks.push(fake.audibleTracks().includes(loopTrack) ? 0.3 : 0);
      }
      return peaks;
    },
  };
}

test('the join-rule ear passes on the Fake: the boundary holds and the block end is silent', async () => {
  const fake = new FakeLive({ tempo: 120 });
  const { measurements, evidence } = await measureSeries3Ear({ adapter: fake, routes: ROUTES, ...fakeEar(fake) });
  assert.deepEqual(evidence.schedulerErrors, []);
  assert.equal(evidence.boundaryBeat - evidence.printFromBeat, 8);
  assert.equal(evidence.playB?.alreadyPlaying, true, JSON.stringify(evidence.playB));
  assert.equal('filePath' in evidence.playB, false, 'committed evidence names no machine path');
  const { verdicts } = judgeAcceptanceChecks(measurements);
  assert.equal(verdicts.joinedBoundaryHolds.verdict, 'passed', verdicts.joinedBoundaryHolds.why);
  assert.equal(verdicts.blockEndSilent.verdict, 'passed', verdicts.blockEndSilent.why);
});

test('the same ear fails an unjoined boundary: Part B starting a bar late leaves a gap', async () => {
  const fake = new FakeLive({ tempo: 120 });
  const { measurements } = await measureSeries3Ear({
    adapter: fake,
    routes: ROUTES,
    ...fakeEar(fake),
    shape: (plan) => {
      const partB = plan.songs[0].parts.find(({ id }) => id === 'part-b');
      Object.assign(partB.actions[0], { bar: 2, durationBars: 1 });
      return plan;
    },
  });
  const { verdicts } = judgeAcceptanceChecks(measurements);
  assert.equal(verdicts.joinedBoundaryHolds.verdict, 'failed', JSON.stringify(measurements));
});
