import assert from 'node:assert/strict';
import test from 'node:test';
import { compileSong } from '../core/compile/compile.js';
import { serializePlan } from '../core/model/normalize.js';
import { validatePlan } from '../core/model/schema.js';
import { decodePlanBlob, encodePlanBlob } from '../device/src/plan-blob.mjs';
import {
  generateHardeningShow,
  HARDENING_CAPTURE_LENGTHS,
  HARDENING_SONG_COUNT,
  showLaneSummary,
} from './gen-show.mjs';

test('generator deterministically creates ten songs over one bounded rig', () => {
  const first = generateHardeningShow();
  const second = generateHardeningShow();
  assert.equal(serializePlan(first), serializePlan(second));
  assert.deepEqual(validatePlan(first).errors, []);
  assert.deepEqual(showLaneSummary(first), {
    songCount: HARDENING_SONG_COUNT,
    sourceDeclarations: 25,
    loopDeclarations: 35,
    assetDeclarations: 30,
    physicalLoopLanes: 12,
    physicalAssetLanes: 8,
    physicalSourceTracks: 12,
    physicalTrackCount: 35,
    peakLoopDemand: { audio: 2, midi: 2 },
    fitsRig: true,
  });
  assert.deepEqual([...new Set(first.songs.map(({ bpm }) => bpm))], [120, 150, 180]);
  const encoded = encodePlanBlob(first);
  assert.ok(encoded.length < 16 * 1024);
  assert.deepEqual(decodePlanBlob(encoded), first);
  const observedCaptureLengths = new Set();
  const observedTransitions = new Set();
  for (const song of first.songs) {
    const compiled = compileSong(song, { schemaVersion: 2, rig: first.rig });
    assert.deepEqual(compiled.errors, []);
    assert.ok(compiled.song.totalBars >= 15 && compiled.song.totalBars <= 19);
    assert.equal(compiled.slotBank.assetSlots.length, 0);
    assert.equal(Object.keys(compiled.assetBindings).length, 3);
    assert.equal(song.sources.every(({ laneIds }) => laneIds === undefined), true);
    assert.equal(new Set(song.sources.map(({ sourceBankId }) => sourceBankId)).size, 2);
    assert.equal(new Set(Object.values(compiled.laneMap).flatMap((loops) => (
      Object.values(loops).map(({ laneId }) => laneId)
    ))).size, song.sources.length);
    assert.equal(compiled.assetBindings['Prepared Intro'].laneId, compiled.assetBindings['Prepared Main'].laneId);
    assert.notEqual(compiled.assetBindings['Prepared Intro'].laneId, compiled.assetBindings['Prepared Pad'].laneId);
    assert.equal(song.arrangement.some((entry) => entry?.partId === 'groove' && entry.repeats === 2), true);
    const events = compiled.parts.flatMap((part) => part.events);
    assert.equal(events.filter(({ kind }) => kind === 'recordLoop').length, song.sources.length + 1);
    // S3b: every block carries its length; nothing plays open.
    assert.equal(events.some(({ kind }) => kind === 'playLoop'), true);
    assert.equal(events.every(({ kind, durationBars }) => (
      !['playLoop', 'monitorOn', 'launchClip'].includes(kind) || Number.isInteger(durationBars)
    )), true);
    assert.equal(events.filter(({ kind }) => kind === 'launchClip').length, 3);
    for (const event of events.filter(({ kind }) => kind === 'recordLoop')) {
      observedCaptureLengths.add(event.durationBars);
    }
    observedTransitions.add(song.transition.mode);
  }
  assert.deepEqual([...observedCaptureLengths].sort(), [...HARDENING_CAPTURE_LENGTHS]);
  assert.deepEqual([...observedTransitions].sort(), ['auto', 'autoAfterPart', 'wait']);
});

test('generator accepts a harness-owned audio Source route without external hardware', () => {
  const show = generateHardeningShow({
    songCount: 2,
    audioCaptureInputRouting: '3-Audio',
  });
  const audioSources = show.rig.sourceBank.filter(({ type }) => type === 'audio');
  assert.equal(audioSources.every(({ captureInputRouting }) => (
    captureInputRouting === '3-Audio'
  )), true);
  assert.equal(audioSources.every(({ captureInputSubRouting }) => (
    captureInputSubRouting === undefined
  )), true);
  assert.equal(show.rig.sourceBank.filter(({ type }) => type === 'midi').every((source) => (
    source.captureInputRouting === 'All Ins'
    && source.captureInputSubRouting === 'All Channels'
  )), true);
  assert.deepEqual(validatePlan(show).errors, []);
});
