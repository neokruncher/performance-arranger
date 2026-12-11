// S3c (2026-09-10): an ear for the join rule. One Song, two Parts: Part A
// (4 bars) records Guitar A for a bar and PLAYs it for the rest of the Part;
// Part B (4 bars) PLAYs it for two bars, touching Part A's block, and nothing
// after. Printed Main is recorded as ONE file from Part A's third bar to a
// bar past Part B's block, and read in one-beat windows:
//   joinedBoundaryDipPeak  the lowest window in the two beats around A->B
//   runningPeak            the median window while Part A's PLAY sounds
//   blockEndPeak           the window one beat after Part B's block ends
// The gate has no player, so the take is seeded before the Show starts and
// the REC is marked already captured (the restart path, completedCaptures),
// exactly as the Series 2 ear seeds its notes. The Song runs through the
// ShowEngine on the Rig the harness provisions, so the join and the stop are
// the compiler's and the scheduler's own.
//
// The orchestration takes its waits and its printer from the caller, so the
// same function runs on FakeLive first (tools/acceptance-series3.test.mjs).
import assert from 'node:assert/strict';
import { compileSong } from '../../core/compile/compile.js';
import { normalizePlan } from '../../core/model/normalize.js';
import { validatePlan } from '../../core/model/schema.js';
import { createStarterShow } from '../../core/model/starter.js';
import { provisionRig } from '../../core/setup/provision.js';
import { ShowEngine } from '../../core/show/show.js';

export const JOIN_EAR_SOURCE = 'Guitar';
export const JOIN_EAR_LOOP = 'Guitar A';

/** Part A: REC bar 1, PLAY bars 2-4. Part B: PLAY bars 1-2, joined to A's. */
export function joinEarPlan() {
  const plan = createStarterShow();
  const song = plan.songs[0];
  song.captureMetronome = 'off';
  song.sources = [{
    alias: JOIN_EAR_SOURCE, type: 'audio', sourceBankId: 'source-audio-1', loops: [JOIN_EAR_LOOP],
  }];
  const block = (id, type, bar, durationBars) => ({
    id, type, bar, durationBars, source: JOIN_EAR_SOURCE, loop: JOIN_EAR_LOOP,
    quantization: 'bar', warningBars: 0,
  });
  song.parts = [
    { id: 'part-a', name: 'Part A', bars: 4, actions: [block('rec', 'recordLoop', 1, 1), block('play-a', 'playLoop', 2, 3)] },
    { id: 'part-b', name: 'Part B', bars: 4, actions: [block('play-b', 'playLoop', 1, 2)] },
  ];
  song.arrangement = [{ partId: 'part-a', repeats: 1 }, { partId: 'part-b', repeats: 1 }];
  song.transition = { mode: 'auto' };
  for (const entry of plan.rig.sourceBank) {
    Object.assign(entry, entry.type === 'midi'
      ? { captureInputRouting: 'All Ins', captureInputSubRouting: 'All Channels' }
      : { captureInputRouting: 'Ext. In', captureInputSubRouting: '1' });
  }
  delete plan.rig.showPrint;
  const normalized = normalizePlan(plan);
  const validation = validatePlan(normalized);
  assert.equal(validation.ok, true, JSON.stringify(validation.errors));
  return normalized;
}

/** The three windows, from per-beat peaks that start at `printFromBeat`. */
export function joinEarMeasurements({ beatPeaks, printFromBeat, boundaryBeat, blockEndBeat }) {
  const at = (beat) => {
    const peak = beatPeaks[beat - printFromBeat];
    assert.ok(Number.isFinite(peak), `no printed window at beat ${beat} (print from ${printFromBeat}, ${beatPeaks.length} windows)`);
    return peak;
  };
  const running = [];
  for (let beat = printFromBeat; beat <= boundaryBeat - 2; beat += 1) running.push(at(beat));
  assert.ok(running.length > 0, 'the print began too late to hear Part A playing');
  const sorted = running.toSorted((left, right) => left - right);
  const runningPeak = sorted[Math.floor(sorted.length / 2)];
  return {
    joinedBoundaryHolds: {
      joinedBoundaryDipPeak: Math.min(at(boundaryBeat - 1), at(boundaryBeat)),
      runningPeak,
    },
    blockEndSilent: { blockEndPeak: at(blockEndBeat + 1), runningPeak },
  };
}

/**
 * Run the ear Song and measure it.
 * @param {object} options
 * @param {object} options.adapter a LiveAdapter (FakeLive or the harness adapter)
 * @param {(track:string, slot:number) => Promise<void>} options.seedTake puts a sounding take in the capture slot
 * @param {(predicate:() => boolean|Promise<boolean>, label:string) => Promise<void>} options.waitUntil
 * @param {(request:{fromBeat:number, beats:number, loopTrack:string}) => Promise<number[]>} options.printBeats
 *   records Main from `fromBeat` (a bar line) for `beats` beats and returns one peak per beat
 * @param {object} [options.routes] provisioning route overrides
 * @param {(plan:object) => object} [options.shape] edits the plan before it runs (the Fake's unjoined control)
 * @param {() => Promise<void>} [options.beforeStart] after provisioning, before the Show starts (Live makes its print track here)
 */
// A slot read-back names the take by its absolute path, which names the
// machine's home directory; the committed evidence keeps everything else.
function withoutFilePath(readback) {
  if (!readback) return null;
  const { filePath: _filePath, ...rest } = readback;
  return rest;
}

export async function measureSeries3Ear({
  adapter, seedTake, waitUntil, printBeats, routes = {}, shape = (plan) => plan, beforeStart = async () => {},
}) {
  const plan = shape(joinEarPlan());
  const song = plan.songs[0];
  const compiled = plan.songs.map((entry) => compileSong(entry, { schemaVersion: 2, rig: plan.rig }));
  assert.deepEqual(compiled[0].errors, []);
  const setup = await provisionRig(adapter, plan.rig, compiled, { mode: 'Idle', printEnabled: false, routes });
  const capture = setup.slotBanks.bySong[song.id].captureSlots
    .find(({ source, loop }) => source === JOIN_EAR_SOURCE && loop === JOIN_EAR_LOOP);
  const loopTrack = setup.bindingTable[capture.laneId].expectedName;
  await seedTake(loopTrack, capture.slot);
  await beforeStart();

  const engine = new ShowEngine({
    adapter, show: plan, fixedSetup: setup, countInBars: 1,
    completedCapturesBySong: { [song.id]: ['rec'] },
    occupiedCaptureSlotsBySong: { [song.id]: [`${capture.laneId}:${capture.slot}`] },
  });
  const queued = (actionId) => engine.hud.events.find(({ type, actionId: id }) => (
    type === 'actionQueued' && id === actionId
  ));
  await engine.start();
  assert.ok(engine.currentEngine, JSON.stringify(engine.transitionError ?? {}));
  await waitUntil(() => Boolean(queued('play-a')), 'Part A\'s PLAY queued');
  const { barBeats } = engine.currentEngine.scheduler;
  const events = compiled[0].parts.flatMap(({ events: partEvents }) => partEvents);
  const songBar = (actionId) => events.find(({ actionId: id }) => id === actionId).songBar;
  const playABeat = queued('play-a').targetBeat;
  const boundaryBeat = playABeat + (songBar('play-b') - songBar('play-a')) * barBeats;
  const blockEndBeat = boundaryBeat + 2 * barBeats;
  const printFromBeat = playABeat + barBeats;
  await waitUntil(async () => (await adapter.getTransport()).beats >= playABeat, 'Part A\'s PLAY sounding');
  const beatPeaks = await printBeats({
    fromBeat: printFromBeat,
    beats: blockEndBeat + barBeats - printFromBeat,
    loopTrack,
  });
  await waitUntil(() => engine.state === 'Complete', 'the ear Song complete');
  return {
    measurements: joinEarMeasurements({ beatPeaks, printFromBeat, boundaryBeat, blockEndBeat }),
    evidence: {
      loopTrack,
      printFromBeat,
      boundaryBeat,
      blockEndBeat,
      beatPeaks,
      schedulerErrors: engine.currentEngine?.scheduler?.errors ?? [],
      playB: withoutFilePath(queued('play-b')?.readback),
    },
  };
}
