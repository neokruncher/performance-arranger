// Series OD (2026-09-30): the OVERDUB block through the model and compiler.
// Spec: the maintainer's private notes ("2026-09-30-overdub-chip-design").
import assert from 'node:assert/strict';
import test from 'node:test';
import { overdubShow } from '../fixtures/representative-12-bars.js';
import { applyPlanCommand, PlanCommandError } from '../model/commands.js';
import { analyzePlanForEditor } from '../model/editor-analysis.js';
import { normalizePlan } from '../model/normalize.js';
import { validatePlan } from '../model/schema.js';
import { captureCycleGeometry, snapToCycles } from '../model/song-geometry.js';
import { planRigFromProfile } from '../model/migrate.js';
import { STANDARD_RIG_PROFILE } from '../setup/rig-profile.js';
import { compileSong } from './compile.js';

const rec = (id, bar, { source = 'Bass', loop = 'Bass A', durationBars = 2 } = {}) => ({
  id, type: 'recordLoop', bar, durationBars, source, loop,
});
const play = (id, bar, durationBars, { source = 'Bass', loop = 'Bass A' } = {}) => ({
  id, type: 'playLoop', bar, durationBars, source, loop,
});
const overdub = (id, bar, durationBars, { source = 'Bass', loop = 'Bass A' } = {}) => ({
  id, type: 'overdubLoop', bar, durationBars, source, loop,
});

function show(parts, arrangement = parts.map(({ id }) => ({ partId: id, repeats: 1 }))) {
  return normalizePlan({
    schemaVersion: 2,
    name: 'Overdub',
    rig: planRigFromProfile(STANDARD_RIG_PROFILE),
    songs: [{
      id: 'od',
      name: 'Overdub',
      bpm: 120,
      timeSig: { num: 4, den: 4 },
      captureMetronome: 'firstRecord',
      sources: [
        { alias: 'Bass', type: 'midi', sourceBankId: 'source-midi-1', loops: ['Bass A', 'Bass B'] },
        { alias: 'Keys', type: 'midi', sourceBankId: 'source-midi-2', loops: ['Keys A'] },
        { alias: 'Guitar', type: 'audio', sourceBankId: 'source-audio-1', loops: ['Guitar A'] },
      ],
      assets: [],
      parts: parts.map((part) => ({ name: part.id, bars: 8, ...part })),
      arrangement,
      transition: { mode: 'wait' },
    }],
  });
}

function compiled(plan) {
  return compileSong(plan.songs[0], { schemaVersion: 2, rig: plan.rig });
}

function events(plan) {
  const result = compiled(plan);
  assert.deepEqual(result.errors, []);
  return result.parts.flatMap(({ events: list }) => list);
}

function codes(plan) {
  const validation = validatePlan(plan);
  if (!validation.ok) return validation.errors.map(({ code }) => code);
  return compiled(plan).errors.map(({ code }) => code);
}

test('OD1 schema: an OVERDUB on a MIDI loop validates; audio, transpose and a crossing block are refused by name', () => {
  assert.deepEqual(validatePlan(show([{ id: 'a', actions: [rec('r', 1), play('p', 3, 2), overdub('o', 5, 2)] }])), { ok: true, errors: [] });
  assert.ok(codes(show([{ id: 'a', actions: [rec('r', 1, { source: 'Guitar', loop: 'Guitar A' }), overdub('o', 5, 2, { source: 'Guitar', loop: 'Guitar A' })] }])).includes('overdub.audio'));
  assert.ok(codes(show([{ id: 'a', actions: [rec('r', 1), { ...overdub('o', 5, 2), transpose: { unit: 'semitones', amount: 7 } }] }])).includes('transpose.type'));
  assert.ok(codes(show([{ id: 'a', actions: [rec('r', 1), overdub('o', 7, 4)] }])).includes('action.out_of_bounds'));
});

test('OD1 commands: an OVERDUB resizes to whole cycles and a Part shrink keeps the most that fit', () => {
  const where = { songId: 'od', partId: 'a' };
  let plan = show([{ id: 'a', actions: [rec('r', 1), play('p', 3, 2), overdub('o', 5, 2)] }]);
  plan = applyPlanCommand(plan, { type: 'resizeAction', ...where, actionId: 'o', durationBars: 3 });
  assert.equal(plan.songs[0].parts[0].actions.find(({ id }) => id === 'o').durationBars, 4);
  plan = applyPlanCommand(plan, { type: 'resizeAction', ...where, actionId: 'o', durationBars: 1 });
  assert.equal(plan.songs[0].parts[0].actions.find(({ id }) => id === 'o').durationBars, 2);
  plan = applyPlanCommand(plan, { type: 'updateAction', ...where, actionId: 'o', patch: { durationBars: 3 } });
  assert.equal(plan.songs[0].parts[0].actions.find(({ id }) => id === 'o').durationBars, 4);
  // Shrinking the Part to 6 bars leaves room for one cycle at bar 5.
  plan = applyPlanCommand(plan, { type: 'setPartDuration', ...where, bars: 6 });
  assert.equal(plan.songs[0].parts[0].actions.find(({ id }) => id === 'o').durationBars, 2);
  // Shrinking to 5 bars leaves no whole cycle at bar 5: the Part edit is refused.
  assert.throws(
    () => applyPlanCommand(plan, { type: 'setPartDuration', ...where, bars: 5 }),
    (error) => error instanceof PlanCommandError && error.code === 'command.part_shrink_orphans',
  );
  assert.deepEqual(captureCycleGeometry(plan.songs[0], 'Bass', 'Bass A'), { status: 'ok', source: 'Bass', loop: 'Bass A', cycleBars: 2 });
});

test('OD1 compiler: a later occurrence replays the loop for the OVERDUB bars', () => {
  const plan = show(
    [{ id: 'a', actions: [rec('r', 1), play('p', 3, 2), overdub('o', 5, 2)] }],
    [{ partId: 'a', repeats: 2 }],
  );
  const list = events(plan);
  const replay = list.find(({ actionId }) => actionId === 'o:replay');
  assert.ok(replay, 'the second occurrence replays the OVERDUB as a PLAY');
  assert.equal(replay.kind, 'playLoop');
  assert.equal(replay.replayOf, 'o');
  assert.equal(replay.songBar, 13);
  assert.equal(list.filter(({ kind }) => kind === 'overdubLoop').length, 1);
});

test('OD1 compiler: PLAY→OVERDUB, OVERDUB→PLAY and OVERDUB→OVERDUB touching join; an unjoined OVERDUB stops at its end', () => {
  const joined = events(show([{ id: 'a', actions: [rec('r', 1), play('p', 3, 2), overdub('o', 5, 2), play('p2', 7, 2)] }]));
  assert.equal(joined.find(({ actionId }) => actionId === 'o').joined, true);
  assert.equal(joined.find(({ actionId }) => actionId === 'p2').joined, true);
  assert.deepEqual(joined.filter(({ kind }) => kind === 'stopLoop').map(({ songBar }) => songBar), [9]);

  const chain = events(show([{ id: 'a', actions: [rec('r', 1), play('p', 3, 2), overdub('o1', 5, 2), overdub('o2', 7, 2)] }]));
  assert.equal(chain.find(({ actionId }) => actionId === 'o2').joined, true);

  const alone = events(show([{ id: 'a', actions: [rec('r', 1), overdub('o', 4, 2)] }]));
  const stop = alone.find(({ actionId }) => actionId === 'o:finite-stop');
  assert.equal(stop.kind, 'stopLoop');
  assert.equal(stop.songBar, 6);
  assert.equal(alone.find(({ actionId }) => actionId === 'o').joined, undefined);
});

test('OD1 compiler: the named refusals', () => {
  // REC→OVERDUB touch is legal (harness/live/overdub-join-probe.mjs, 2026-10-01:
  // the take closes on its bar and the next bar's notes dub into it).
  assert.deepEqual(codes(show([{ id: 'a', actions: [rec('r', 1), overdub('o', 3, 2)] }])), []);
  // Not whole cycles.
  assert.ok(codes(show([{ id: 'a', actions: [rec('r', 1), overdub('o', 4, 3)] }])).includes('overdub.cycles'));
  // Before any recording completes, in OVERDUB words.
  const early = compiled(show([{ id: 'a', actions: [overdub('o', 1, 2), rec('r', 5)] }]));
  const order = early.errors.find(({ code }) => code === 'loop.play_before_record');
  assert.ok(order);
  assert.match(order.message, /overdubbed/);
  // Same Source overlap with a PLAY.
  assert.ok(codes(show([{ id: 'a', actions: [rec('r', 1), play('p', 3, 4), overdub('o', 5, 2)] }])).includes('source.interval_overlap'));
  // Overlapping a REC on another Source.
  const conflict = compiled(show([{ id: 'a', actions: [rec('r', 1), overdub('o', 5, 2), rec('k', 5, { source: 'Keys', loop: 'Keys A' })] }]));
  const record = conflict.errors.find(({ code }) => code === 'record.conflict');
  assert.ok(record);
  assert.match(record.message, /leave a bar between the OVERDUB and the REC of Keys A at bar 5/);
});

test('OD1 compiler: OVERDUBs of different loops may overlap, and a joined OVERDUB leaves its loop playing across the Part', () => {
  const plan = show([
    {
      id: 'a',
      actions: [
        rec('r', 1), rec('k', 3, { source: 'Keys', loop: 'Keys A', durationBars: 1 }),
        overdub('o', 5, 4), overdub('ok', 7, 2, { source: 'Keys', loop: 'Keys A' }),
      ],
    },
    { id: 'b', actions: [play('p', 1, 2)] },
  ]);
  const result = compiled(plan);
  assert.deepEqual(result.errors, []);
  const [first, second] = result.parts;
  assert.deepEqual(first.exitState.sources.Bass.playing, ['Bass A']);
  // Keys' stop lands on the next Part's first bar, so it is still playing at the boundary.
  assert.deepEqual(first.exitState.sources.Keys.playing, ['Keys A']);
  assert.equal(second.events.find(({ actionId }) => actionId === 'ok:finite-stop').songBar, 9);
  assert.equal(second.events.find(({ actionId }) => actionId === 'p').joined, true);
  const od = first.events.find(({ actionId }) => actionId === 'o');
  assert.equal(od.kind, 'overdubLoop');
  assert.equal(typeof od.laneId, 'string');
  assert.equal(Number.isInteger(od.slot), true);
});

test('OD1 editor analysis: the overdub fixture has no issues and the capture list counts the OVERDUB', () => {
  const plan = overdubShow();
  assert.deepEqual(validatePlan(plan), { ok: true, errors: [] });
  const analysis = analyzePlanForEditor(plan);
  assert.deepEqual(analysis.issues, []);
  const overdubs = analysis.captures.filter(({ actionId }) => actionId === 'bass-a-overdub');
  assert.equal(overdubs.length, 1);
  assert.equal(overdubs[0].captureOnce, true);
  assert.equal(overdubs[0].kind, 'overdubLoop');
});

// Review fix (2026-10-01, C2): the engine arms a REC's lane up to a bar before
// its target and disarms the standing lanes at a window's open, so a REC on
// ANY Source needs a clear bar either side of an OVERDUB, as the same-loop
// rule already demanded.
test('OD1 compiler: a REC on another Source needs a bar clear of an OVERDUB on either side', () => {
  const before = compiled(show([{ id: 'a', actions: [rec('r', 1), rec('k', 3, { source: 'Keys', loop: 'Keys A' }), overdub('o', 5, 2)] }]));
  const touchBefore = before.errors.find(({ code }) => code === 'record.conflict');
  assert.ok(touchBefore, 'a REC ending on the OVERDUB\'s first bar is refused');
  assert.match(touchBefore.message, /leave a bar between the OVERDUB and the REC of Keys A at bar 3/);
  const after = compiled(show([{ id: 'a', actions: [rec('r', 1), overdub('o', 4, 2), rec('k', 6, { source: 'Keys', loop: 'Keys A' })] }]));
  assert.ok(after.errors.some(({ code }) => code === 'record.conflict'), 'a REC starting on the OVERDUB\'s end bar is refused');
  const clear = compiled(show([{ id: 'a', actions: [rec('r', 1), rec('k', 3, { source: 'Keys', loop: 'Keys A', durationBars: 1 }), overdub('o', 5, 2), rec('k2', 8, { source: 'Keys', loop: 'Keys A', durationBars: 1 })] }]));
  assert.deepEqual(clear.errors, []);
});

test('OD1 commands: a cycle that does not fit snaps to the room left, never past the Part', () => {
  assert.equal(snapToCycles(3, 4, 2), 2);
  assert.equal(snapToCycles(9, 4, 8), 8);
  assert.equal(snapToCycles(1, 4, 8), 4);
});
