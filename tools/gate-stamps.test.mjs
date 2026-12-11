import assert from 'node:assert/strict';
import { access, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import process from 'node:process';
import test from 'node:test';
import {
  LIVE_GATE_PLUMBING,
  GATE_DEPENDENCIES,
  GATE_NAMES,
  GATE_OUTPUT_PATHS,
  formatDuration,
  gateBill,
  gatePathsHash,
  gateStampStatus,
  pathCovers,
  readGateStamp,
  stampGate,
} from './gate-stamps.mjs';

const REPO_ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');

// Where each Live gate starts: the wrapper `npm run` invokes, and the suite it
// spawns by path (a spawn is invisible to an import trace, so both are named).
const LIVE_GATE_ENTRY_POINTS = {
  'test:live:semantics': ['harness/live/semantics-gate.mjs', 'harness/live/adapter.test.mjs'],
  'test:live:acceptance': ['harness/live/acceptance-gate.mjs', 'harness/live/acceptance.test.mjs'],
  'test:live': ['harness/live/hardening-gate.mjs', 'harness/live/hardening.test.mjs'],
};

// G1 (2026-09-16): the trace above follows the HARNESS process only. The other
// half of what a Live gate executes runs INSIDE Live - the runtime bundle the
// staging installs, and the v8 bridge beside it - and until now nothing
// checked that those inputs were under any dependency path. They happened to
// be, because `core` and `device/src` were listed whole; narrowing either one
// without this guard is how a gate goes green over code it loaded.
//
// Each gate names the runtime surface it DRIVES, not the modules the boot
// happens to import:
//   - the semantics gate sends adapter methods to /cmd and reads them back. It
//     never asks the runtime to compile or perform a Show, so the scheduler and
//     the show engine are loaded by the boot and never entered.
//   - the acceptance and ten-song gates perform Shows, so their surface is the
//     runtime entry point itself and everything under it.
const LIVE_GATE_RUNTIME_ENTRY_POINTS = {
  'test:live:semantics': [
    'device/src/harness-command-route.mjs',
    'device/src/lom-bridge/runtime-live-adapter.mjs',
    'device/src/lom-bridge/spike-v8.js',
  ],
  'test:live:acceptance': [
    'device/src/server-runtime-test.mjs',
    'device/src/lom-bridge/spike-v8.js',
  ],
  'test:live': [
    'device/src/server-runtime-test.mjs',
    'device/src/lom-bridge/spike-v8.js',
  ],
};

const IMPORT_PATTERN = /(?:import|export)\s+(?:[^'"]*?\s+from\s+)?['"](\.{1,2}\/[^'"]+)['"]|import\(\s*['"](\.{1,2}\/[^'"]+)['"]\s*\)/gu;

// Static relative imports, transitively, from a set of repo files. Bare
// specifiers (node:, packages) are not repo inputs and are skipped.
async function importClosure(entries) {
  const seen = new Set();
  const queue = [...entries];
  while (queue.length) {
    const file = queue.shift();
    if (seen.has(file)) continue;
    seen.add(file);
    let text;
    try {
      text = await readFile(path.join(REPO_ROOT, file), 'utf8');
    } catch (error) {
      if (entries.includes(file)) throw new Error(`entry point ${file} does not exist: ${error.message}`);
      continue;
    }
    for (const match of text.matchAll(IMPORT_PATTERN)) {
      const target = path.normalize(path.join(path.dirname(file), match[1] ?? match[2]));
      if (!target.startsWith('..')) queue.push(target);
    }
  }
  return [...seen].sort();
}

async function scratch(context, name) {
  const directory = await mkdtemp(path.join(tmpdir(), `arranger-stamps-${name}-${process.pid}-`));
  context.after(async () => { await rm(directory, { recursive: true, force: true }); });
  return path.join(directory, 'gate-stamps.json');
}

test('every gate declares what its result depends on', () => {
  assert.ok(GATE_NAMES.length > 0);
  for (const gate of GATE_NAMES) {
    assert.ok(Array.isArray(GATE_DEPENDENCIES[gate]) && GATE_DEPENDENCIES[gate].length > 0, gate);
  }
  // The ten-song gate is the expensive LIVE gate and the one most easily made
  // stale by a change somewhere unexpected, so it depends on everything the
  // other Live gates do.
  //
  // G1 (2026-09-16) scoped this to the Live gates and compares by coverage
  // rather than by string. It used to say EVERY gate, which made the ten-song
  // list a superset of `test:ui` - and that claim is the thing G1 disproves: a
  // Live gate serves the HUD page and never opens it, so an editor wording
  // change cost a twenty-minute run that could not see it. test:ui is the gate
  // that runs the page.
  const broadest = GATE_DEPENDENCIES['test:live'];
  for (const gate of ['test:live:semantics', 'test:live:acceptance', 'test:live:narrow']) {
    for (const dependency of GATE_DEPENDENCIES[gate]) {
      assert.ok(
        broadest.some((covering) => pathCovers(covering, dependency)),
        `${gate} depends on ${dependency}, which test:live does not cover`,
      );
    }
  }
});

// G1: the second half of the guard above. Whatever a Live gate DRIVES inside
// Live is an input of that gate, and the harness-side trace cannot see it.
test('every Live gate\'s declared paths cover the runtime surface it drives inside Live', async () => {
  for (const [gate, entries] of Object.entries(LIVE_GATE_RUNTIME_ENTRY_POINTS)) {
    const files = await importClosure(entries);
    assert.ok(files.length > entries.length, `${gate}: the runtime trace found no imports`);
    const uncovered = files.filter((file) => (
      !GATE_DEPENDENCIES[gate].some((dependency) => pathCovers(dependency, file))
      && !GATE_OUTPUT_PATHS.some((output) => pathCovers(output, file))
    ));
    assert.deepEqual(uncovered, [], `${gate} drives runtime files its dependency list does not cover`);
  }
});

// H1's first correction. The ten-song list said `harness`, and the acceptance
// gate writes harness/gates/g4-measurements.json - so binding the measurements
// un-greened the ten-song run they were made beside, and the maintainer's G2-G4
// sign-offs in the same directory would have done the same at VR.
test('no gate depends on a gate output, a sign-off, or the stamp and verify machinery', () => {
  for (const gate of GATE_NAMES) {
    for (const dependency of GATE_DEPENDENCIES[gate]) {
      for (const output of GATE_OUTPUT_PATHS) {
        assert.ok(
          !pathCovers(dependency, output) && !pathCovers(output, dependency),
          `${gate} depends on ${dependency}, which covers or is covered by ${output}`,
        );
      }
    }
  }
});

// Narrowing a list is safe only if it cannot miss an input. Every repo file a
// Live gate imports, transitively from its entry points, must be under its
// declared paths - so an import added to harness/live/ that reaches a module
// nobody listed fails here, not as a stale green at the rig.
test('every Live gate\'s declared paths cover everything its entry points import', async () => {
  for (const [gate, entries] of Object.entries(LIVE_GATE_ENTRY_POINTS)) {
    const files = await importClosure(entries);
    assert.ok(files.length > entries.length, `${gate}: the trace found no imports`);
    const uncovered = files.filter((file) => (
      !GATE_DEPENDENCIES[gate].some((dependency) => pathCovers(dependency, file))
      && !GATE_OUTPUT_PATHS.some((output) => pathCovers(output, file))
    ));
    assert.deepEqual(uncovered, [], `${gate} executes files its dependency list does not cover`);
  }
});

test('a gate that never ran is stale, and says so rather than implying failure', async (context) => {
  const file = await scratch(context, 'never');
  const status = await gateStampStatus('test:ui', { file });
  assert.equal(status.current, false);
  assert.match(status.reason, /never recorded green/u);
  assert.equal(await readGateStamp('test:ui', { file }), null);
});

test('a stamp recorded on this tree is current', async (context) => {
  const file = await scratch(context, 'current');
  const stamp = await stampGate('test:ui', { file });
  assert.equal(stamp.gate, 'test:ui');
  assert.match(stamp.commit, /^[0-9a-f]{40}$/u);
  assert.match(stamp.pathsHash, /^[0-9a-f]{64}$/u);
  const status = await gateStampStatus('test:ui', { file });
  assert.equal(status.current, true, status.reason);
});

// The whole point of H1: the tier follows the diff. A stale stamp has to name
// what staled it, or the reader learns only that they must wait again.
test('a stamp goes stale when the files it depends on move, and names them', async (context) => {
  const file = await scratch(context, 'stale');
  await stampGate('test:ui', { file, files: { 'hud/hud.js': 'a'.repeat(64), 'hud/hud.css': 'b'.repeat(64) } });
  const status = await gateStampStatus('test:ui', {
    file,
    files: { 'hud/hud.js': 'c'.repeat(64), 'hud/hud.css': 'b'.repeat(64), 'hud/new.js': 'd'.repeat(64) },
  });
  assert.equal(status.current, false);
  assert.match(status.reason, /2 files changed since it was green/u);
  assert.deepEqual(status.changed, ['hud/hud.js', 'hud/new.js']);
  assert.ok(!status.reason.includes('hud/hud.css'), 'an unchanged file is not named');
});

// The half the forgiveness above must NOT swallow: a file the gate still
// depends on, gone from the tree, is a change. Only a file the list no longer
// names is forgiven.
test('a removed file is a change too', async (context) => {
  const file = await scratch(context, 'removed');
  await stampGate('test:ui', { file, files: { 'hud/hud.js': 'a'.repeat(64), 'hud/old.js': 'b'.repeat(64) } });
  const status = await gateStampStatus('test:ui', { file, files: { 'hud/hud.js': 'a'.repeat(64) } });
  assert.equal(status.current, false);
  assert.deepEqual(status.changed, ['hud/old.js']);
});

test('a stamp does not go stale for a change outside its dependencies', async (context) => {
  const file = await scratch(context, 'unrelated');
  const files = { 'hud/hud.js': 'a'.repeat(64) };
  await stampGate('test:ui', { file, files });
  // Same files observed later: nothing under hud/ moved, so the UI gate stands
  // even though the tree as a whole may have.
  const status = await gateStampStatus('test:ui', { file, files });
  assert.equal(status.current, true);
});

// The per-file comparison is what makes the dependency lists correctable: a
// list narrowed after the run stales nothing, because every file still listed
// is unchanged; a list widened stales exactly the files it adds.
//
// G1 (2026-09-16) made the first half true. The comparison took the UNION of
// both key sets, so a file that LEFT the list read as removed and every
// narrowing cost the run it narrowed - three Live boots to pay for describing
// the gates more honestly, which is the opposite of the point. A gate's stamp
// is now compared over the files the gate depends on NOW.
test('narrowing a dependency list keeps the stamp; widening it names the new files', async (context) => {
  const file = await scratch(context, 'narrow');
  await stampGate('test:ui', { file, files: { 'hud/hud.js': 'a'.repeat(64), 'harness/gates/g4.json': 'b'.repeat(64) } });
  const narrowed = await gateStampStatus('test:ui', { file, files: { 'hud/hud.js': 'a'.repeat(64) } });
  assert.equal(narrowed.current, true, narrowed.reason);
  const widened = await gateStampStatus('test:ui', {
    file,
    files: { 'hud/hud.js': 'a'.repeat(64), 'harness/observer/x.py': 'c'.repeat(64) },
  });
  assert.equal(widened.current, false);
  assert.deepEqual(widened.changed, ['harness/observer/x.py']);
});

// 2026-09-16 (the Series E post-mortem): a comment-only edit to
// core/sched/state-machine.js staled the acceptance and ten-song gates - 9 m
// 25 s of Live for bytes Live never saw. A Live gate's stamp now records the
// runtime the containers carried, and a change is excused when a fresh build
// reproduces those bytes exactly. Measured that day: comments leave the esbuild
// output byte-identical; a real change moves it; the build is deterministic.
const BUNDLE = { runtime: 'r'.repeat(64), testRuntime: 't'.repeat(64), bridge: 'b'.repeat(64) };
const sameBuild = (inputs) => async () => ({ ...BUNDLE, inputs: new Set(inputs) });
const noInputs = async () => new Set();

test('a Live gate stamp survives a change that leaves the built runtime byte-identical', async (context) => {
  const file = await scratch(context, 'bundle-same');
  await stampGate('test:live', { file, files: { 'core/sched/state-machine.js': 'a'.repeat(64) }, bundle: BUNDLE });
  const status = await gateStampStatus('test:live', {
    file,
    files: { 'core/sched/state-machine.js': 'c'.repeat(64) },
    bundle: sameBuild(['core/sched/state-machine.js']),
    knownInputs: noInputs,
  });
  assert.equal(status.current, true, status.reason);
  assert.deepEqual(status.bundleExcused, ['core/sched/state-machine.js']);
  assert.match(status.reason, /byte-identical to the one that ran/u);
});

test('and goes stale the moment the built runtime moves', async (context) => {
  const file = await scratch(context, 'bundle-moved');
  await stampGate('test:live', { file, files: { 'core/sched/state-machine.js': 'a'.repeat(64) }, bundle: BUNDLE });
  const status = await gateStampStatus('test:live', {
    file,
    files: { 'core/sched/state-machine.js': 'c'.repeat(64) },
    bundle: async () => ({ ...BUNDLE, runtime: 'x'.repeat(64), inputs: new Set(['core/sched/state-machine.js']) }),
    knownInputs: noInputs,
  });
  assert.equal(status.current, false);
  assert.match(status.reason, /the built runtime moved/u);
});

test('a changed file the bundle does not consume stales the gate even when the bundle is identical', async (context) => {
  const file = await scratch(context, 'bundle-outside');
  await stampGate('test:live', {
    file,
    // config.mjs is verdict-bearing (the Set pin), not in the bundle and not plumbing.
    files: { 'core/sched/state-machine.js': 'a'.repeat(64), 'harness/live/config.mjs': 'h'.repeat(64) },
    bundle: BUNDLE,
  });
  // A non-bundle, non-plumbing file: no build is even attempted.
  let built = 0;
  const status = await gateStampStatus('test:live', {
    file,
    files: { 'core/sched/state-machine.js': 'a'.repeat(64), 'harness/live/config.mjs': 'i'.repeat(64) },
    bundle: async () => { built += 1; return { ...BUNDLE, inputs: new Set(['core/sched/state-machine.js']) }; },
    knownInputs: async () => new Set(['core/sched/state-machine.js']),
  });
  assert.equal(status.current, false);
  assert.equal(built, 0, 'a file the last build did not consume is refused without building');
  // A core fixture only the harness imports: consumed by nobody, refused after the build says so.
  await stampGate('test:live', { file, files: { 'core/fixtures/x.js': 'a'.repeat(64) }, bundle: BUNDLE });
  const fixture = await gateStampStatus('test:live', {
    file,
    files: { 'core/fixtures/x.js': 'c'.repeat(64) },
    bundle: sameBuild(['core/sched/state-machine.js']),
    knownInputs: noInputs,
  });
  assert.equal(fixture.current, false);
  assert.match(fixture.reason, /core\/fixtures\/x\.js is not part of the runtime bundle/u);
});

// 2026-09-16 (maintainer, after the Series E merge): a change confined to Live's
// process-management harness carries the stamp when the built runtime is
// unmoved - it cannot turn a failing assertion into a pass, because the gate's
// verdict is the exit code of the .test.mjs suite it spawns.
test('a plumbing-only change with an unmoved runtime keeps the Live stamp', async (context) => {
  const file = await scratch(context, 'plumbing');
  await stampGate('test:live', { file, files: { 'harness/live/quit-live.mjs': 'a'.repeat(64) }, bundle: BUNDLE });
  const status = await gateStampStatus('test:live', {
    file,
    files: { 'harness/live/quit-live.mjs': 'b'.repeat(64) },
    // quit-live is not a bundle input, and the runtime the tree builds is unmoved.
    bundle: async () => ({ ...BUNDLE, inputs: new Set() }),
    knownInputs: async () => new Set(),
  });
  assert.equal(status.current, true, status.reason);
  assert.match(status.reason, /process-management harness files/u);
});

test('a plumbing change still stales the gate when the built runtime moved', async (context) => {
  const file = await scratch(context, 'plumbing-moved');
  await stampGate('test:live', { file, files: { 'harness/live/launch-test-set.mjs': 'a'.repeat(64) }, bundle: BUNDLE });
  const status = await gateStampStatus('test:live', {
    file,
    files: { 'harness/live/launch-test-set.mjs': 'b'.repeat(64) },
    bundle: async () => ({ ...BUNDLE, runtime: 'x'.repeat(64), inputs: new Set() }),
    knownInputs: async () => new Set(),
  });
  assert.equal(status.current, false, 'a moved runtime is never excused, even by a plumbing-only diff');
});

test('a change to a verdict-bearing harness file is NOT plumbing and stales the gate', async (context) => {
  const file = await scratch(context, 'not-plumbing');
  // acceptance-gate.mjs reads the spawned exit code and stamps: verdict-bearing.
  for (const verdict of ['harness/live/acceptance-gate.mjs', 'harness/live/config.mjs']) {
    await stampGate('test:live', { file, files: { [verdict]: 'a'.repeat(64) }, bundle: BUNDLE });
    const status = await gateStampStatus('test:live', {
      file,
      files: { [verdict]: 'b'.repeat(64) },
      bundle: async () => ({ ...BUNDLE, inputs: new Set() }),
      knownInputs: async () => new Set(),
    });
    assert.equal(status.current, false, `${verdict} must re-run the gate`);
    assert.match(status.reason, /is not part of the runtime bundle/u);
  }
});

test('the Live-gate plumbing allowlist is process management only, and defaults stale', async () => {
  for (const relative of LIVE_GATE_PLUMBING) {
    assert.ok(relative.startsWith('harness/live/'), `${relative} is not under harness/live`);
    assert.doesNotMatch(relative, /\.test\.mjs$/u, `${relative} is a test suite, not plumbing`);
    await access(path.resolve(relative)); // it exists
  }
  // The verdict-bearing files a gate depends on must never be excused as plumbing.
  for (const forbidden of [
    'harness/live/semantics-gate.mjs', 'harness/live/acceptance-gate.mjs',
    'harness/live/hardening-gate.mjs', 'harness/live/config.mjs',
    'harness/live/real-live-adapter.mjs', 'harness/live/live-session.mjs',
  ]) {
    assert.equal(LIVE_GATE_PLUMBING.includes(forbidden), false, `${forbidden} decides a verdict; it must not be plumbing`);
  }
});

test('a stamp that recorded no bundle is never excused, and test:ui never consults one', async (context) => {
  const file = await scratch(context, 'bundle-none');
  await stampGate('test:live', { file, files: { 'core/x.js': 'a'.repeat(64) }, bundle: null });
  const status = await gateStampStatus('test:live', {
    file, files: { 'core/x.js': 'c'.repeat(64) }, bundle: sameBuild(['core/x.js']), knownInputs: noInputs,
  });
  assert.equal(status.current, false, 'the strict direction: nothing recorded, nothing excused');

  await stampGate('test:ui', { file, files: { 'hud/hud.js': 'a'.repeat(64) } });
  const ui = await gateStampStatus('test:ui', {
    file,
    files: { 'hud/hud.js': 'c'.repeat(64) },
    bundle: async () => { throw new Error('the browser gate must not build the runtime'); },
    knownInputs: noInputs,
  });
  assert.equal(ui.current, false);
});

test('a stamp recorded before per-file stamps is stale and says why', async (context) => {
  const file = await scratch(context, 'legacy');
  await writeFile(file, JSON.stringify({
    'test:live': { gate: 'test:live', commit: 'f'.repeat(40), pathsHash: 'a'.repeat(64), at: '2026-09-08T14:29:19.486Z' },
  }));
  const status = await gateStampStatus('test:live', { file });
  assert.equal(status.current, false);
  assert.match(status.reason, /before per-file stamps/u);
  assert.match(status.reason, /restamp it by hand/u);
});

// The audited exception: a run that was real, carried over a change that did
// not touch what it proves. It must say so for as long as it stands, keep the
// commit the green was earned on, and be impossible without an earned green.
test('a manual restamp carries the earned green forward and is labelled by hand', async (context) => {
  const file = await scratch(context, 'manual');
  const files = { 'core/x.js': 'a'.repeat(64) };
  const earned = await stampGate('test:live', { file, files, deviceSha256: 'd'.repeat(64) });
  const manual = await stampGate('test:live', {
    file, files, manual: { reason: 'stamp format moved', by: 'a signer' },
  });
  assert.equal(manual.manual.earned.commit, earned.commit);
  assert.equal(manual.manual.earned.at, earned.at);
  assert.equal(manual.deviceSha256, 'd'.repeat(64), 'the device the run approved is carried, not re-read');
  const status = await gateStampStatus('test:live', { file, files, deviceSha256: 'd'.repeat(64) });
  assert.equal(status.current, true, status.reason);
  assert.match(status.reason, /RESTAMPED BY HAND by a signer \(stamp format moved\)/u);
  assert.ok(status.reason.includes(`earned on ${earned.commit.slice(0, 8)}`), status.reason);
  assert.equal(status.manual.by, 'a signer');
  // A second restamp still points at the run, not at the first restamp.
  const again = await stampGate('test:live', { file, files, manual: { reason: 'again', by: 'a signer' } });
  assert.equal(again.manual.earned.commit, earned.commit);
});

test('a manual restamp with no earned green is refused, and so is one with no reason or signer', async (context) => {
  const file = await scratch(context, 'manual-refused');
  await assert.rejects(
    stampGate('test:live', { file, files: {}, manual: { reason: 'x', by: 'y' } }),
    /no earned green to carry forward/u,
  );
  await stampGate('test:live', { file, files: {} });
  await assert.rejects(stampGate('test:live', { file, files: {}, manual: { by: 'y' } }), /needs a reason/u);
  await assert.rejects(stampGate('test:live', { file, files: {}, manual: { reason: 'x' } }), /needs a reason/u);
});

test('a stamp taken against another device is refused by name', async (context) => {
  const file = await scratch(context, 'device');
  const files = { 'core/x.js': 'c'.repeat(64) };
  await stampGate('test:live', { file, deviceSha256: 'a'.repeat(64), files });
  const status = await gateStampStatus('test:live', {
    file,
    deviceSha256: 'b'.repeat(64),
    files,
  });
  assert.equal(status.current, false);
  assert.match(status.reason, /it was green on device aaaaaaaaaaaaaaaa, not bbbbbbbbbbbbbbbb/u);
});

test('stamps for different gates do not overwrite each other', async (context) => {
  const file = await scratch(context, 'many');
  await stampGate('test:ui', { file });
  await stampGate('test:live', { file });
  const stamps = JSON.parse(await readFile(file, 'utf8'));
  assert.deepEqual(Object.keys(stamps).sort(), ['test:live', 'test:ui']);
});

test('a corrupt stamps file is treated as no stamps, never as a pass', async (context) => {
  const file = await scratch(context, 'corrupt');
  await writeFile(file, 'not json at all');
  const status = await gateStampStatus('test:ui', { file });
  assert.equal(status.current, false);
});

test('an unknown gate is an error, not a silent pass', async () => {
  await assert.rejects(gatePathsHash('test:imaginary'), /unknown gate/u);
});

// T4 (2026-09-10, the proof audit): every Live gate loads the frozen TEST
// container and the patcher it was frozen from, and neither was under any
// dependency path, so a refreeze changed what ran and staled nothing. A spawn
// or a file load is invisible to the import trace above, so these inputs are
// named here.
const LIVE_GATE_NON_JS_INPUTS = ['device/build/Arranger-test.amxd', 'device/Arranger.maxpat'];

test('every Live gate depends on the container it loads and the patcher it was frozen from', () => {
  for (const gate of ['test:live:semantics', 'test:live:acceptance', 'test:live', 'test:live:narrow']) {
    for (const input of LIVE_GATE_NON_JS_INPUTS) {
      assert.ok(
        GATE_DEPENDENCIES[gate].some((dependency) => pathCovers(dependency, input)),
        `${gate} does not depend on ${input}`,
      );
    }
  }
});

test('a changed test container stales all three Live gates', async (context) => {
  const file = await scratch(context, 'container');
  const before = { 'device/build/Arranger-test.amxd': 'a'.repeat(64), 'core/x.js': 'b'.repeat(64) };
  const after = { ...before, 'device/build/Arranger-test.amxd': 'c'.repeat(64) };
  for (const gate of ['test:live:semantics', 'test:live:acceptance', 'test:live']) {
    await stampGate(gate, { file, files: before, deviceSha256: 'd'.repeat(64) });
    const status = await gateStampStatus(gate, { file, files: after, deviceSha256: 'd'.repeat(64) });
    assert.equal(status.current, false, gate);
    assert.deepEqual(status.changed, ['device/build/Arranger-test.amxd'], gate);
  }
});

// The semantics stamp used to carry no device, and the device check skipped a
// stamp without one: asked "is this green about THIS container?", it said yes.
test('a stamp without a device is stale when a device is asked for', async (context) => {
  const file = await scratch(context, 'deviceless');
  const files = { 'core/x.js': 'a'.repeat(64) };
  await stampGate('test:live:semantics', { file, files });
  const asked = await gateStampStatus('test:live:semantics', { file, files, deviceSha256: 'd'.repeat(64) });
  assert.equal(asked.current, false);
  assert.match(asked.reason, /recorded no device/u);
  const unasked = await gateStampStatus('test:live:semantics', { file, files });
  assert.equal(unasked.current, true, 'without a device to compare, the files decide');
});

// ARRANGER_U8_NARROW runs a subset of the ten songs; it stamped `test:live`,
// so a narrow green read as the full gate at release.
test('a narrow run stamps test:live:narrow and never satisfies test:live', async (context) => {
  const file = await scratch(context, 'narrow-run');
  const files = { 'core/x.js': 'a'.repeat(64) };
  assert.deepEqual(GATE_DEPENDENCIES['test:live:narrow'], GATE_DEPENDENCIES['test:live']);
  await stampGate('test:live:narrow', { file, files, deviceSha256: 'd'.repeat(64) });
  const full = await gateStampStatus('test:live', { file, files, deviceSha256: 'd'.repeat(64) });
  assert.equal(full.current, false);
  assert.match(full.reason, /never recorded green/u);
  const gate = await readFile(path.join(REPO_ROOT, 'harness/live/hardening-gate.mjs'), 'utf8');
  assert.match(gate, /ARRANGER_U8_NARROW[\s\S]*'test:live:narrow'/u);
});

// G1 (2026-09-16): the tier a diff earns, read off the dependency lists rather
// than off a table somebody has to remember. Maintainer, 2026-09-15: "we changed a
// few things and now are running the same test I just heard 5 minutes ago?"
// Series H changed core/sched/ four times and paid four semantics runs for a
// bridge that had not moved.
//
// One file per interesting subtree, stamped across every gate, then edited.
const SYNTHETIC_TREE = Object.freeze([
  'core/adapter/adapter.js',
  'core/model/key.js',
  'core/sched/scheduler.js',
  'core/show/show.js',
  'device/src/runtime-main.mjs',
  'device/src/lom-bridge/spike-v8.js',
  'device/build/Arranger-test.amxd',
  'device/Arranger.maxpat',
  'harness/live/live.mjs',
  'hud/hud.js',
  'hud/edit/editor.js',
  'hud/event-contract.js',
  'docs/design-note.md',
  'playwright.config.js',
  'package.json',
  'tools/acceptance-checks.mjs',
]);

function treeFor(gate, edited) {
  const declared = GATE_DEPENDENCIES[gate];
  const files = {};
  for (const name of SYNTHETIC_TREE) {
    if (!declared.some((dependency) => pathCovers(dependency, name))) continue;
    files[name] = (name === edited ? 'b' : 'a').repeat(64);
  }
  return files;
}

// These tests are about the DEPENDENCY-LIST rule (G1): which gates a file
// belongs to. The edit is simulated in the hash map, never on disk, so the
// bundle rule (2026-09-16) is switched off here with `bundle: null` - a real
// build of the unchanged tree would rightly excuse every one of them. The
// composition of the two rules is its own test below.
async function gatesStaledBy(context, label, edited, { bundle = null, knownInputs = async () => new Set() } = {}) {
  const file = await scratch(context, label);
  const device = 'd'.repeat(64);
  const stale = [];
  for (const gate of GATE_NAMES) {
    await stampGate(gate, { file, files: treeFor(gate), deviceSha256: device, bundle: bundle ? BUNDLE : null });
    const status = await gateStampStatus(gate, {
      file, files: treeFor(gate, edited), deviceSha256: device, bundle, knownInputs,
    });
    if (!status.current) stale.push(gate);
  }
  return stale;
}

test('the bundle rule composes with the list rule: an excused core edit stales no Live gate, a moved bundle stales them all', async (context) => {
  const edited = 'core/sched/scheduler.js';
  const identical = async () => ({ ...BUNDLE, inputs: new Set([edited]) });
  assert.deepEqual(
    await gatesStaledBy(context, 'sched-excused', edited, { bundle: identical }),
    [],
    'a core/sched edit whose build is byte-identical keeps every Live stamp',
  );
  const moved = async () => ({ ...BUNDLE, runtime: 'm'.repeat(64), testRuntime: 'm'.repeat(64), inputs: new Set([edited]) });
  assert.deepEqual(
    await gatesStaledBy(context, 'sched-moved', edited, { bundle: moved }),
    ['test:live:acceptance', 'test:live', 'test:live:narrow'],
    'and the list rule still decides WHICH gates a real change reaches',
  );
  // hud/edit is not a Live input at all (G1), so the bundle is never consulted
  // for it and only the browser gate stales - identical build or not.
  assert.deepEqual(await gatesStaledBy(context, 'editor-bundle', 'hud/edit/editor.js', { bundle: identical }), ['test:ui']);
});

test('a core/sched/ edit leaves the semantics stamp fresh and stales the ten-song gate', async (context) => {
  assert.deepEqual(
    await gatesStaledBy(context, 'sched', 'core/sched/scheduler.js'),
    ['test:live:acceptance', 'test:live', 'test:live:narrow'],
    'the semantics gate loads the scheduler and never enters it: it sends adapter methods to /cmd',
  );
});

test('a bridge edit stales every Live gate', async (context) => {
  assert.deepEqual(
    await gatesStaledBy(context, 'bridge', 'device/src/lom-bridge/spike-v8.js'),
    ['test:live:semantics', 'test:live:acceptance', 'test:live', 'test:live:narrow'],
  );
});

test('a hud/edit/ change stales the browser suite only', async (context) => {
  assert.deepEqual(
    await gatesStaledBy(context, 'editor', 'hud/edit/editor.js'),
    ['test:ui'],
    'a Live gate serves the editor page and never opens it; test:ui is the gate that runs it',
  );
});

test('a docs/ change stales nothing at all', async (context) => {
  assert.deepEqual(await gatesStaledBy(context, 'docs', 'docs/design-note.md'), []);
});

// The ten-song gate reads the runtime's journal, so the event contract IS one
// of its inputs even though the page it draws is not.
test('the event contract the runtime emits through stales the Live gates', async (context) => {
  assert.deepEqual(
    await gatesStaledBy(context, 'contract', 'hud/event-contract.js'),
    ['test:ui', 'test:live:acceptance', 'test:live', 'test:live:narrow'],
  );
});

// The playwright config decides which specs run, with what retries and what
// timeout. It was not listed, so changing it changed the browser gate and
// staled nothing.
test('the browser gate depends on the config that decides what it runs', () => {
  assert.ok(GATE_DEPENDENCIES['test:ui'].includes('playwright.config.js'));
});

test('the semantics gate stamps the test container it loaded', async () => {
  const gate = await readFile(path.join(REPO_ROOT, 'harness/live/semantics-gate.mjs'), 'utf8');
  assert.match(gate, /stampGate\('test:live:semantics', \{\s*deviceSha256:[^}]*TEST_AMXD/u);
});

// ---------------------------------------------------------------------------
// G4 (2026-09-16): the bill.
//
// Maintainer, 2026-09-15: "over an hour of gates per modification". The reason that
// hour was invisible is that nothing added it up. Every gate printed its own
// result and nothing printed the total, so "is this getting cheaper?" had no
// answer and neither did "what will this change cost me?". No new gate and no
// new check here - a bill.

test('a stamp carries the duration of the run that earned it', async (context) => {
  const file = await scratch(context, 'duration');
  const files = { 'hud/hud.js': 'a'.repeat(64) };
  const stamp = await stampGate('test:ui', { file, files, durationMs: 150_400 });
  assert.equal(stamp.durationMs, 150_400);
  const status = await gateStampStatus('test:ui', { file, files });
  assert.equal(status.stamp.durationMs, 150_400);
});

test('a run with no duration recorded is a stamp without one, never a zero', async (context) => {
  const file = await scratch(context, 'no-duration');
  const stamp = await stampGate('test:ui', { file, files: {} });
  assert.equal('durationMs' in stamp, false, 'a missing measurement is missing, not 0 s');
});

// A restamp by hand carries the earned run's cost with it, the same way it
// carries the device: the bill must describe the run, not the restamp.
test('a manual restamp carries the earned run\'s duration forward', async (context) => {
  const file = await scratch(context, 'duration-manual');
  const files = { 'core/x.js': 'a'.repeat(64) };
  await stampGate('test:live', { file, files, deviceSha256: 'd'.repeat(64), durationMs: 1_200_000 });
  const carried = await stampGate('test:live', {
    file, files, manual: { reason: 'the stamp format moved', by: 'a signer' },
  });
  assert.equal(carried.durationMs, 1_200_000);
});

test('a stale gate names the first of the files that staled it', async (context) => {
  const file = await scratch(context, 'staled-by');
  await stampGate('test:ui', { file, files: { 'hud/a.js': 'a'.repeat(64), 'hud/b.js': 'b'.repeat(64) } });
  const status = await gateStampStatus('test:ui', {
    file,
    files: { 'hud/a.js': 'c'.repeat(64), 'hud/b.js': 'd'.repeat(64) },
  });
  assert.equal(status.staledBy, 'hud/a.js');
  assert.deepEqual(status.changed, ['hud/a.js', 'hud/b.js']);
});

test('a fresh gate has nothing that staled it', async (context) => {
  const file = await scratch(context, 'staled-by-none');
  const files = { 'hud/a.js': 'a'.repeat(64) };
  await stampGate('test:ui', { file, files });
  const status = await gateStampStatus('test:ui', { file, files });
  assert.equal(status.staledBy, undefined);
});

// One command, and the two numbers that matter: what the last run cost, and
// what the next one would.
test('the bill says what the last run cost, what the next one costs, and what is skipped', () => {
  const bill = gateBill([
    { gate: 'test:ui', current: true, stamp: { durationMs: 150_000 } },
    { gate: 'test:live:semantics', current: false, staledBy: 'device/src/lom-bridge/spike-v8.js', changed: ['device/src/lom-bridge/spike-v8.js'], stamp: { durationMs: 240_000 } },
    { gate: 'test:live', current: false, reason: 'never recorded green on this machine' },
  ]);
  assert.equal(bill.lastRunMs, 390_000, 'every gate that has ever run, added up');
  assert.equal(bill.nextRunMs, 240_000, 'only the stale gates, at what they last cost');
  assert.equal(bill.savedMs, 150_000, 'the fresh ones are the saving');
  assert.equal(bill.unknown, 1, 'a gate that never ran cannot be priced, and says so');

  const printed = bill.lines.join('\n');
  assert.match(printed, /skipped/u, 'a fresh gate prints as skipped');
  assert.match(printed, /2 m 30 s/u, 'and with the time it saved');
  assert.match(printed, /spike-v8\.js/u, 'a stale gate names the file that staled it');
  assert.match(printed, /never run/u, 'an unpriced gate says so rather than counting as free');
  assert.match(bill.lines.at(-1), /plus 1 unpriced/u, 'and the total never quietly counts it as 0 s');
});

// A gate that ran before durations were recorded is not a gate that has never
// run, and an estimate that says so is worse than no estimate.
test('the bill tells an untimed run apart from a gate that has never run here', () => {
  const printed = gateBill([
    { gate: 'test:live', current: false, stamp: { commit: 'a'.repeat(40) }, staledBy: 'core/x.js', changed: ['core/x.js'] },
    { gate: 'test:live:narrow', current: false, reason: 'never recorded green on this machine' },
  ]).lines.join('\n');
  assert.match(printed, /cost unknown, its last run was not timed/u);
  assert.match(printed, /cost unknown, never run here/u);
});

test('the bill prints a total line naming both numbers', () => {
  const { lines } = gateBill([
    { gate: 'test:ui', current: true, stamp: { durationMs: 150_000 } },
    { gate: 'test:live', current: false, staledBy: 'core/sched/scheduler.js', changed: ['core/sched/scheduler.js'], stamp: { durationMs: 1_200_000 } },
  ]);
  const total = lines.at(-1);
  assert.match(total, /last run 22 m 30 s/u);
  assert.match(total, /next run 20 m 0 s/u);
  assert.match(total, /2 m 30 s skipped/u);
});

test('durations read as a person would say them', () => {
  assert.equal(formatDuration(0), '0.0 s');
  assert.equal(formatDuration(8_035), '8.0 s');
  assert.equal(formatDuration(150_000), '2 m 30 s');
  assert.equal(formatDuration(undefined), 'unmeasured');
});
