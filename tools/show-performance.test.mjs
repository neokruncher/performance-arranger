import assert from 'node:assert/strict';
import test from 'node:test';
import { FakeLive } from '../core/adapter/fake-live.js';
import { planRigFromProfile } from '../core/model/migrate.js';
import { normalizePlan } from '../core/model/normalize.js';
import { STANDARD_RIG_PROFILE } from '../core/setup/rig-profile.js';
import { provisionShowPerformance } from '../device/src/show-performance.mjs';

function song(id, sourceBankId, laneId, type) {
  return {
    id,
    name: id,
    bpm: 120,
    timeSig: { num: 4, den: 4 },
    sources: [{
      alias: 'Lead',
      type,
      sourceBankId,
      laneIds: [laneId],
      loops: ['Lead A'],
    }],
    assets: [],
    parts: [{
      id: 'part',
      name: 'Part',
      bars: 1,
      actions: [{ id: 'cue', type: 'cue', bar: 1, text: id }],
    }],
    arrangement: [{ partId: 'part', repeats: 1 }],
    transition: { mode: 'auto' },
  };
}

test('runtime activation provisions one fixed pool and preflights two different mappings', async () => {
  const show = normalizePlan({
    schemaVersion: 2,
    name: 'Runtime Fixed Pool',
    rig: planRigFromProfile(STANDARD_RIG_PROFILE),
    songs: [
      song('audio-song', 'source-audio-1', 'loop-audio-1', 'audio'),
      song('midi-song', 'source-midi-1', 'loop-midi-1', 'midi'),
    ],
  });
  const fake = new FakeLive();
  const reads = { findTracks: 0, getSlots: 0, provisionTracks: 0 };
  for (const method of Object.keys(reads)) {
    const original = fake[method].bind(fake);
    fake[method] = async (...args) => {
      reads[method] += 1;
      return original(...args);
    };
  }
  const phases = [];
  const engine = await provisionShowPerformance({
    adapter: fake,
    show,
    printEnabled: false,
    onSetupMetric: (metric) => {
      if (metric.status === 'completed') phases.push(metric.phase);
    },
  });
  const preparationReads = { ...reads };
  assert.equal((await fake.findTracks()).length, 34);
  assert.equal(engine.fixedSetup.plan.kind, 'fixed-rig');
  assert.equal(engine.cache.current.bindings.mode, 'fixed');
  assert.equal(engine.cache.next.bindings.sources.Lead.track, 'ARR-S1-MIDI');
  const activeMidiSource = engine.fixedSetup.plan.tracks
    .find(({ alias }) => alias === 'source-midi-1');
  assert.equal(activeMidiSource.outputRouting, 'ARR-Bus');
  const unusedMidiSources = engine.fixedSetup.plan.tracks
    .filter(({ alias }) => /^source-midi-[2-6]$/u.test(alias));
  assert.equal(unusedMidiSources.length, 5);
  assert.equal(unusedMidiSources.every((track) => !('outputRouting' in track)), true);
  assert.deepEqual(phases, ['migration', 'compile', 'unfoldGroups', 'provision', 'bind', 'songPreflight', 'total']);
  // T5: the bulk provision production takes returns every track's index, so
  // the prepare reads no track list; per-Song slot reads stay batched.
  assert.deepEqual(preparationReads, {
    findTracks: 0,
    getSlots: 2,
    provisionTracks: 1,
  }, 'one bulk provision, no track-list read, and batched per-Song slot reads');
  assert.ok(engine.snapshot().metrics.setup.activationMs >= 0);
});

test('setup metrics publish phase starts and completions with a measured total', async () => {
  const show = normalizePlan({
    schemaVersion: 2,
    name: 'Measured setup',
    rig: planRigFromProfile(STANDARD_RIG_PROFILE),
    songs: [song('measured-song', 'source-audio-1', 'loop-audio-1', 'audio')],
  });
  const events = [];
  const engine = await provisionShowPerformance({
    adapter: new FakeLive(),
    show,
    printEnabled: false,
    onSetupMetric: (metric) => events.push(metric),
  });

  for (const phase of ['migration', 'compile', 'provision', 'bind', 'songPreflight', 'total']) {
    assert.ok(events.some((event) => event.phase === phase && event.status === 'started'), phase);
    const completed = events.find((event) => event.phase === phase && event.status === 'completed');
    assert.ok(completed, phase);
    assert.ok(completed.durationMs >= 0, phase);
  }
  assert.equal(engine.snapshot().metrics.setup.activationMs, events.at(-1).durationMs);
});

test('a failed setup phase publishes failure timing and carries partial metrics', async () => {
  const events = [];
  await assert.rejects(
    provisionShowPerformance({
      adapter: new FakeLive(),
      show: null,
      printEnabled: false,
      onSetupMetric: (metric) => events.push(metric),
    }),
    (error) => {
      assert.ok(error.details?.setupMetrics?.activationMs >= 0);
      assert.ok(error.details?.setupMetrics?.phases?.migration >= 0);
      return true;
    },
  );
  assert.deepEqual(events.map(({ phase, status }) => ({ phase, status })), [
    { phase: 'total', status: 'started' },
    { phase: 'migration', status: 'started' },
    { phase: 'migration', status: 'failed' },
    { phase: 'total', status: 'failed' },
  ]);
});

test('restart preparation preserves occupied captures, skips their Record actions, and Stop is clean', async () => {
  const rig = planRigFromProfile(STANDARD_RIG_PROFILE);
  Object.assign(rig.sourceBank.find(({ id }) => id === 'source-midi-1'), {
    captureInputRouting: 'All Ins',
    captureInputSubRouting: 'All Channels',
  });
  const show = normalizePlan({
    schemaVersion: 2,
    name: 'Restart capture preservation',
    rig,
    songs: [{
      id: 'song', name: 'Song', bpm: 120, timeSig: { num: 4, den: 4 },
      captureMetronome: 'allRecords',
      sources: [{
        alias: 'Lead', type: 'midi', sourceBankId: 'source-midi-1', loops: ['Lead A'],
      }],
      assets: [],
      parts: [{
        id: 'part', name: 'Part', bars: 2,
        actions: [{
          id: 'record-lead', type: 'recordLoop', bar: 1, durationBars: 1,
          source: 'Lead', loop: 'Lead A',
        }, {
          id: 'play-lead', type: 'playLoop', bar: 2, durationBars: 1, source: 'Lead', loop: 'Lead A',
        }],
      }],
      arrangement: [{ partId: 'part', repeats: 1 }],
      transition: { mode: 'wait' },
    }],
  });
  const fake = new FakeLive();
  const first = await provisionShowPerformance({ adapter: fake, show, printEnabled: false });
  const capture = first.cache.current.bindings.loops.Lead['Lead A'];
  Object.assign(fake.slot(capture.track, capture.slot), { hasClip: true, lengthBeats: 4 });
  fake.timeline.length = 0;

  const restarted = await provisionShowPerformance({
    adapter: fake, show, printEnabled: false, allowOccupiedCaptureSlots: true,
  });
  assert.deepEqual(restarted.completedCapturesBySong, { song: ['record-lead'] });
  await restarted.start();
  assert.ok(restarted.currentEngine, JSON.stringify(restarted.snapshot()));
  assert.deepEqual(restarted.currentEngine.recordingTracks, []);
  assert.equal(fake.timeline.some(({ kind }) => kind === 'recordStart'), false);
  await restarted.stop();
  assert.equal(restarted.state, 'Complete');
  assert.equal(fake.transportListeners.size, 0);
  assert.equal(fake.slot(capture.track, capture.slot).hasClip, true);
});

test('repeated preparation cycles dispose the outgoing show and keep transport listeners bounded', async () => {
  const rig = planRigFromProfile(STANDARD_RIG_PROFILE);
  Object.assign(rig.sourceBank.find(({ id }) => id === 'source-audio-1'), {
    captureInputRouting: 'All Ins',
    captureInputSubRouting: 'All Channels',
  });
  const show = normalizePlan({
    schemaVersion: 2,
    name: 'Preparation soak',
    rig,
    songs: [song('soak-song', 'source-audio-1', 'loop-audio-1', 'audio')],
  });
  const fake = new FakeLive();
  let current = null;
  let baseline = null;
  for (let cycle = 0; cycle < 5; cycle += 1) {
    // The runtime disposes the outgoing performance before replacing it.
    current?.dispose?.();
    current = await provisionShowPerformance({ adapter: fake, show, printEnabled: false });
    await current.start();
    baseline ??= fake.transportListeners.size;
    assert.ok(baseline > 0, 'a started show must register transport listeners');
    assert.equal(
      fake.transportListeners.size,
      baseline,
      `cycle ${cycle}: transport listener count grew across preparations`,
    );
  }
  current.dispose();
  assert.equal(fake.transportListeners.size, 0);
  current.dispose();
  assert.equal(fake.transportListeners.size, 0);
});

// PF3 (the maintainer's ruling, 2026-09-08): the Rig is bound once per Set open. A
// prepare over cached provisioning output touches nothing in Live - PF2's undo
// model counts every mutation, so "nothing" is a number - and skips the
// provision and bind phases; only the song preflight runs.
test('PF3: a reuse prepare over cached provisioning makes no Live mutation and skips provision and bind', async () => {
  const rig = planRigFromProfile(STANDARD_RIG_PROFILE);
  Object.assign(rig.sourceBank.find(({ id }) => id === 'source-audio-1'), {
    captureInputRouting: 'All Ins',
    captureInputSubRouting: 'All Channels',
  });
  const show = normalizePlan({
    schemaVersion: 2,
    name: 'Bound once',
    rig,
    songs: [song('bound-song', 'source-audio-1', 'loop-audio-1', 'audio')],
  });
  const fake = new FakeLive();
  const first = await provisionShowPerformance({ adapter: fake, show, printEnabled: false });
  const editsAfterBind = fake.editCount();
  assert.ok(editsAfterBind > 0, 'the first prepare provisions the Rig');
  first.dispose();

  const phases = [];
  const reused = await provisionShowPerformance({
    adapter: fake,
    show,
    printEnabled: false,
    reuseSetup: first.fixedSetup,
    onSetupMetric: (event) => phases.push(event),
  });
  assert.equal(fake.editCount(), editsAfterBind, 'a reuse prepare edits nothing in Live');
  assert.equal(reused.fixedSetup, first.fixedSetup, 'the cached provisioning output is what binds the engine');
  const completed = phases.filter(({ status }) => status === 'completed').map(({ phase }) => phase);
  assert.ok(completed.includes('songPreflight'), `song preflight still runs: ${completed}`);
  assert.equal(completed.includes('provision'), false, 'no provision on reuse');
  assert.equal(completed.includes('bind'), false, 'no bind on reuse');
  assert.equal(reused.setupMetrics.phases.provision, undefined);
  await reused.start();
  assert.ok(reused.currentEngine, JSON.stringify(reused.snapshot()));
  await reused.stop();
  reused.dispose();
});

// PF5: preflight unfolds every group track, on the full build and on the
// reuse path alike (a fold can change by hand between runs).
test('PF5: preparation unfolds every folded group track, on the full build and on reuse', async () => {
  const rig = planRigFromProfile(STANDARD_RIG_PROFILE);
  Object.assign(rig.sourceBank.find(({ id }) => id === 'source-audio-1'), {
    captureInputRouting: 'All Ins',
    captureInputSubRouting: 'All Channels',
  });
  const show = normalizePlan({
    schemaVersion: 2,
    name: 'Folded',
    rig,
    songs: [song('folded-song', 'source-audio-1', 'loop-audio-1', 'audio')],
  });
  const fake = new FakeLive();
  await fake.createAudioTrack('Guitar DI');
  fake.defineGroupTrack('Folded', ['Guitar DI'], { folded: true });
  const phases = [];
  const first = await provisionShowPerformance({
    adapter: fake, show, printEnabled: false, onSetupMetric: (event) => phases.push(event),
  });
  const unfoldPhase = phases.find(({ phase, status }) => phase === 'unfoldGroups' && status === 'completed');
  assert.ok(unfoldPhase, 'the full build journals unfoldGroups');
  assert.deepEqual(unfoldPhase.unfolded, ['Folded']);
  assert.equal((await fake.findGroupTracks())[0].foldState, 0);
  assert.deepEqual(first.setupMetrics.unfoldedGroups, ['Folded']);
  first.dispose();

  // Folded again by hand; the reuse prepare unfolds it too.
  fake.track('Folded').foldState = 1;
  phases.length = 0;
  const reused = await provisionShowPerformance({
    adapter: fake, show, printEnabled: false, reuseSetup: first.fixedSetup,
    onSetupMetric: (event) => phases.push(event),
  });
  const reusedUnfold = phases.find(({ phase, status }) => phase === 'unfoldGroups' && status === 'completed');
  assert.deepEqual(reusedUnfold.unfolded, ['Folded']);
  assert.equal((await fake.findGroupTracks())[0].foldState, 0);
  reused.dispose();
});
