// H1: a green gate records what it proved, so the next run can tell whether it
// still applies instead of proving it again.
//
// The maintainer's rule is that a change earns the tier its diff deserves — an editor
// wording change must not cost a 20-minute ten-song run. Making that true needs
// a fact nobody was recording: WHICH tree each gate was green on. A stamp is
// that fact. It names the commit, the content of every file the gate depends
// on, and the device it ran against.
//
// Stamps live under harness/out/ and are gitignored on purpose: they are a
// statement about THIS machine's last run, not a shared claim. A fresh clone
// has no stamps and runs everything, which is correct.
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { SERVER_BUILD } from '../device/src/builds.js';
import { deviceBindingOfFile } from './device-binding.mjs';

const execFileAsync = promisify(execFile);
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const GATE_STAMPS_FILE = path.join(REPO_ROOT, 'harness', 'out', 'gate-stamps.json');

/**
 * What each gate's result actually depends on: the inputs it EXECUTES.
 *
 * Subtrees where the gate runs everything under them, and named files where it
 * runs one module out of a directory. Coarse on purpose — a precise dependency
 * graph is a build system, and this is not one — but never a whole directory
 * that mixes inputs with outputs. H1's first correction (2026-09-08): the
 * ten-song list said `harness`, and `harness/gates/g4-measurements.json` is the
 * acceptance gate's own output, so binding the measurements un-greened the
 * ten-song run they were made beside, and `tools` whole meant the first tooling
 * edit after H1 staled every Live stamp. The contract test traces each Live
 * gate's imports and fails when a list misses one, so narrowing cannot ship a
 * stale green.
 */
// T4 (2026-09-10, the proof audit): every Live gate loads the frozen TEST
// container, and the patcher is what it was frozen from. Neither was listed,
// so a refreeze changed what the gates ran and staled none of them.
const LIVE_GATE_CONTAINERS = ['device/build/Arranger-test.amxd', 'device/Arranger.maxpat'];
const LIVE_HARNESS = ['harness/live', 'harness/observer', 'harness/test-show'];

/**
 * G1 (2026-09-16): the HUD files a LIVE gate executes.
 *
 * The runtime the Live gates load serves the HUD and the editor, and emits its
 * journal through `hud/event-contract.js` — which the ten-song gate reads back
 * and asserts against. That contract and the asset manifest are inputs. The
 * PAGE — `hud/hud.js`, `hud/hud.css`, `hud/index.html`, `hud/edit/` — is bytes
 * the runtime hands out and no Live gate ever opens: there is no browser in a
 * Live gate. `test:ui` is the gate that runs the page, and it depends on all of
 * `hud/`.
 *
 * This is the narrowing the maintainer paid for on 2026-09-15: the K8–K14 editor fixes
 * were `hud/edit/` changes, and every one of them staled the twenty-minute
 * ten-song gate over a page that gate cannot see.
 */
const LIVE_GATE_HUD_INPUTS = ['hud/assets.mjs', 'hud/event-contract.js'];

const TEN_SONG_DEPENDENCIES = [
  'core', 'device/src', ...LIVE_GATE_HUD_INPUTS, ...LIVE_HARNESS,
  ...LIVE_GATE_CONTAINERS,
  'tools/acceptance-checks.mjs', 'tools/gen-show.mjs', 'package.json',
];

/**
 * G1: what the SEMANTICS gate executes of `core/`.
 *
 * It is the cheap rung, and it proves one thing: that the adapter contract
 * holds against real Live. It sends adapter methods to the runtime's `/cmd`
 * route and reads them back; it never asks the runtime to compile or perform a
 * Show. So `core/sched/`, `core/show/`, `core/automation/` and
 * `core/controllers/` are loaded by the runtime's boot and never entered —
 * FakeLive plus the unit suite is what covers their behaviour, and the
 * acceptance and ten-song gates are what prove it against Live.
 *
 * Series H is the bill for not saying that: four `core/sched/` changes, four
 * semantics runs (~4 minutes each with the repack), over a bridge that had not
 * moved.
 *
 * Nothing binds a RELEASE to this list. `verify:all` runs the acceptance and
 * ten-song gates, both of which keep `core/` whole. Narrowing here changes when the cheap pre-check re-runs
 * and nothing else.
 */
const SEMANTICS_CORE = ['core/adapter', 'core/assets', 'core/compile', 'core/model', 'core/setup'];

export const GATE_DEPENDENCIES = Object.freeze({
  // G1: the config decides which specs run, with what retries and timeouts. It
  // was not listed, so editing it changed the gate and staled nothing.
  'test:ui': ['hud', 'playwright.config.js', 'package.json'],
  // No HUD input: the semantics gate drives `/cmd` and never the journal the
  // event contract shapes. Same rule as `core/sched/` — loaded by the boot,
  // never entered.
  'test:live:semantics': [
    ...SEMANTICS_CORE, 'device/src', ...LIVE_HARNESS,
    ...LIVE_GATE_CONTAINERS,
  ],
  'test:live:acceptance': [
    'core', 'device/src', ...LIVE_GATE_HUD_INPUTS, ...LIVE_HARNESS,
    ...LIVE_GATE_CONTAINERS,
    'tools/acceptance-checks.mjs',
  ],
  'test:live': TEN_SONG_DEPENDENCIES,
  // T4: ARRANGER_U8_NARROW runs a subset of the ten songs. It stamps this,
  // never `test:live`, which a release requires in full.
  'test:live:narrow': TEN_SONG_DEPENDENCIES,
});

/**
 * Paths no gate may depend on: a gate's outputs and the sign-offs written
 * beside them, and the machinery that records or verifies a result rather than
 * producing it. A gate that depended on its own output could never stay green.
 */
export const GATE_OUTPUT_PATHS = Object.freeze([
  'harness/gates',
  'harness/out',
  'tools/gate-stamps.mjs',
  // 2026-09-16: the container readers a stamp uses to record what ran. Verify
  // machinery, like the two above; nothing Live executes.
  'tools/device-binding.mjs',
  'tools/amxd-container.mjs',
]);

/**
 * 2026-09-16 (the Series E post-mortem): the Live gates are judged on the
 * runtime they BUILD, not only on the source files they list.
 *
 * On 2026-09-15 a comment-only edit to `core/sched/state-machine.js` staled
 * the acceptance and ten-song gates - 9 m 25 s of Live for bytes Live never
 * saw. Measured on 2026-09-16: a comment-only change leaves the esbuild output
 * byte-identical; a real change moves it; the build is deterministic; and the
 * container's runtime payload IS the build file, byte for byte. So a stamp for
 * these gates also records the runtime, test-runtime and bridge hashes read
 * out of the containers that ran, and a stamp whose listed files have moved is
 * still current when every moved file is one the bundle consumes AND a fresh
 * build of the tree reproduces those exact bytes.
 *
 * The excusable set is esbuild's own input list (plus the embedded HUD assets
 * and the verbatim bridge), never a directory: a `core/` fixture only the
 * harness imports is not in the bundle, so a real change to it still stales
 * the gate, as it should.
 */
/**
 * 2026-09-16 (maintainer, after the Series E merge: "we ran the gate on both
 * branches"): a Live gate's verdict is the exit code of the `.test.mjs` suite
 * it SPAWNS. These files under `harness/live/` only manage the Live process and
 * the machine around that suite - launching, quitting, keeping the display
 * awake, the pid-scoped guards. A change to any of them can make a gate fail to
 * RUN; it cannot make a failing assertion read as a pass. So when the built
 * runtime and the frozen container are both unmoved, a change confined to these
 * files carries the stamp instead of costing an 11-minute Live re-run.
 *
 * Defaults-stale, deliberately: a new harness file is NOT here until someone
 * adds it, the same trust model as the manual-stamp exception. The gate ENTRY
 * wrappers (`*-gate.mjs`, which read the spawned exit code and stamp),
 * `config.mjs` (the canonical-Set pin), `real-live-adapter.mjs` (what the
 * suites drive Live through) and every `*.test.mjs` are verdict-bearing and are
 * NOT here - a change to them re-runs, as it must. A contract test enforces
 * that.
 */
export const LIVE_GATE_PLUMBING = Object.freeze([
  'harness/live/caffeinate.mjs',
  'harness/live/caffeinate-guard.mjs',
  'harness/live/quit-live.mjs',
  'harness/live/quit-max.mjs',
  'harness/live/launch-test-set.mjs',
  'harness/live/process.mjs',
  'harness/live/machine-quiet.mjs',
  'harness/live/archive-journals.mjs',
  'harness/live/gate-in-flight.mjs',
]);

export const BUNDLE_GATES = Object.freeze([
  'test:live:semantics', 'test:live:acceptance', 'test:live', 'test:live:narrow',
]);
export const TEST_AMXD = path.join(REPO_ROOT, 'device', 'build', 'Arranger-test.amxd');
const BUILD_SCRIPT = path.join(REPO_ROOT, 'tools', 'build-shell-runtime.mjs');
const BUILD_DIRECTORY = path.join(REPO_ROOT, 'device', 'build');
const BRIDGE_SOURCE = path.join('device', 'src', 'lom-bridge', 'spike-v8.js');

async function sha256Of(file) {
  return createHash('sha256').update(await readFile(file)).digest('hex');
}

/** What the containers on disk carry: the code the gate actually ran. */
export async function containerBundle({ production = PRODUCTION_AMXD, test = TEST_AMXD } = {}) {
  const [prod, testBinding] = await Promise.all([deviceBindingOfFile(production), deviceBindingOfFile(test)]);
  if (!prod || !testBinding) return null;
  return {
    runtime: prod.runtime.sha256,
    testRuntime: testBinding.runtime.sha256,
    bridge: prod.bridge.sha256,
  };
}

async function readBundleInputs(directory = BUILD_DIRECTORY) {
  const inputs = new Set();
  for (const suffix of ['', '-test']) {
    try {
      const listed = JSON.parse(await readFile(
        path.join(directory, `arranger-${SERVER_BUILD}${suffix}.mjs.inputs.json`),
        'utf8',
      ));
      for (const file of listed) inputs.add(file);
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
    }
  }
  return inputs;
}

/**
 * Build the tree as it is now and say what it produces. Spawned, not
 * imported: the import tracer in gate-stamps.test.mjs follows every import a
 * gate reaches, and the build script is not something a Live gate executes.
 */
export async function builtBundle() {
  // A scratch directory, never device/build: that is what staging installs,
  // and on 2026-09-16 a status-time rebuild left a test bundle there that no
  // longer matched the container, and four Live suites refused to stage.
  const { mkdtemp, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const directory = await mkdtemp(path.join(tmpdir(), 'arranger-bundle-'));
  try {
    for (const args of [[], ['--test']]) {
      await execFileAsync(process.execPath, [BUILD_SCRIPT, ...args], {
        cwd: REPO_ROOT,
        maxBuffer: 16 * 1024 * 1024,
        env: { ...process.env, ARRANGER_BUILD_OUT: directory },
      });
    }
    return {
      runtime: await sha256Of(path.join(directory, `arranger-${SERVER_BUILD}.mjs`)),
      testRuntime: await sha256Of(path.join(directory, `arranger-${SERVER_BUILD}-test.mjs`)),
      bridge: await sha256Of(path.join(REPO_ROOT, BRIDGE_SOURCE)),
      inputs: await readBundleInputs(directory),
    };
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

export const GATE_NAMES = Object.freeze(Object.keys(GATE_DEPENDENCIES));

export const PRODUCTION_AMXD = path.join(REPO_ROOT, 'device', 'Arranger.amxd');

/**
 * The sha256 of a frozen container, for the gate that is about to stamp it.
 *
 * G2 (2026-09-16) moved this here from the release verifier (retired 2026-12-09). Every Live gate
 * imported the RELEASE VERIFIER for this one line, so the verifier's own
 * imports counted as the gates' inputs — and once the verifier learned to read
 * inside a container, two more modules did too. A gate records the device it
 * ran against; that is stamping, and it belongs beside the stamp.
 */
export async function productionDeviceSha256(file = PRODUCTION_AMXD) {
  return createHash('sha256').update(await readFile(file)).digest('hex');
}

export function pathCovers(prefix, file) {
  return file === prefix || file.startsWith(`${prefix}/`);
}

async function git(args) {
  const { stdout } = await execFileAsync('git', args, { cwd: REPO_ROOT, maxBuffer: 32 * 1024 * 1024 });
  return stdout;
}

/**
 * A content hash for every tracked file under a gate's paths.
 *
 * Content, not index state, and the distinction is the whole mechanism. The
 * first version hashed `git ls-files -s` plus `git diff HEAD`, which changes
 * the moment identical content is committed - so every commit staled every
 * stamp and the feature would have saved nothing. `git ls-files` is used only
 * to enumerate tracked files, so gitignored output cannot perturb a gate.
 *
 * Per file, not one digest over the set: a stamp compared file by file
 * survives a dependency list being narrowed, goes stale for exactly the files
 * a widening adds, and can say WHICH files moved.
 */
export async function gateFileHashes(gate, { dependencies = GATE_DEPENDENCIES } = {}) {
  const paths = dependencies[gate];
  if (!paths) throw new Error(`unknown gate: ${gate}`);
  const listed = await git(['ls-files', '-z', '--', ...paths]);
  const files = listed.split('\0').filter(Boolean).sort();
  const hashes = {};
  for (const file of files) {
    try {
      hashes[file] = createHash('sha256').update(await readFile(path.join(REPO_ROOT, file))).digest('hex');
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
      // Tracked but deleted in the working tree is itself a change.
      hashes[file] = '<missing>';
    }
  }
  return hashes;
}

function digestOf(fileHashes) {
  const digest = createHash('sha256');
  for (const file of Object.keys(fileHashes).sort()) {
    digest.update(file);
    digest.update('\0');
    digest.update(fileHashes[file]);
    digest.update('\0');
  }
  return digest.digest('hex');
}

/** One digest over the per-file map: a short handle for logs, never the comparison. */
export async function gatePathsHash(gate, options) {
  return digestOf(await gateFileHashes(gate, options));
}

async function readStamps(file) {
  let text;
  try {
    text = await readFile(file, 'utf8');
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
    return {};
  }
  try {
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    // A damaged stamps file means "no evidence", which costs a re-run. It must
    // never crash a gate, and it must never read as a pass.
    return {};
  }
}

export async function readGateStamp(gate, { file = GATE_STAMPS_FILE } = {}) {
  return (await readStamps(file))[gate] ?? null;
}

/**
 * Record that `gate` was green on the tree as it stands now.
 *
 * `manual` is a restamp BY HAND: it carries an earned green forward over a
 * change that did not touch what the gate proves (the stamp format itself, on
 * 2026-09-08). It is refused when there is no earned green to carry, it names
 * who did it and why, and it keeps the commit and time the run was actually
 * earned on — through any chain of restamps — so a verifier can print
 * "restamped by hand" rather than a green that looks earned.
 */
export async function stampGate(gate, {
  file = GATE_STAMPS_FILE,
  deviceSha256,
  files,
  manual,
  durationMs,
  bundle,
} = {}) {
  if (!GATE_DEPENDENCIES[gate]) throw new Error(`unknown gate: ${gate}`);
  const fileHashes = files ?? await gateFileHashes(gate);
  // A Live gate records the code the containers carried. Unreadable
  // containers record nothing, and a stamp with nothing recorded is never
  // excused by the bundle rule - the strict direction.
  const recordedBundle = bundle === undefined && BUNDLE_GATES.includes(gate)
    ? await containerBundle().catch(() => null)
    : bundle ?? null;
  const stamps = await readStamps(file);
  let manualRecord;
  let carriedDevice;
  let carriedDuration;
  let carriedBundle = null;
  if (manual) {
    const prior = stamps[gate];
    if (!prior) {
      throw new Error(`cannot restamp ${gate} by hand: there is no earned green to carry forward`);
    }
    if (!manual.reason || !manual.by) {
      throw new Error(`a manual stamp for ${gate} needs a reason and a signer`);
    }
    manualRecord = {
      reason: String(manual.reason),
      by: String(manual.by),
      earned: {
        commit: prior.manual?.earned?.commit ?? prior.commit,
        at: prior.manual?.earned?.at ?? prior.at,
      },
    };
    carriedDevice = prior.deviceSha256;
    if (recordedBundle === null && prior.bundle) carriedBundle = prior.bundle;
    // G4: and what the run cost. The bill has to describe the RUN, not the
    // restamp, which took no time at all.
    carriedDuration = prior.durationMs;
  }
  const device = deviceSha256 ?? carriedDevice;
  const cost = durationMs ?? carriedDuration;
  const stamp = {
    gate,
    commit: (await git(['rev-parse', 'HEAD'])).trim(),
    pathsHash: digestOf(fileHashes),
    files: fileHashes,
    ...(device ? { deviceSha256: device } : {}),
    ...((recordedBundle ?? carriedBundle) ? { bundle: recordedBundle ?? carriedBundle } : {}),
    // G4: a gate that was not timed has no duration. Not zero - an unmeasured
    // gate priced at 0 s is exactly the invisible hour this milestone is about.
    ...(Number.isFinite(cost) ? { durationMs: cost } : {}),
    ...(manualRecord ? { manual: manualRecord } : {}),
    at: new Date().toISOString(),
  };
  stamps[gate] = stamp;
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, `${JSON.stringify(stamps, null, 2)}\n`);
  return stamp;
}

function nameFiles(files) {
  const shown = files.slice(0, 4);
  const more = files.length - shown.length;
  return `${shown.join(', ')}${more > 0 ? ` and ${more} more` : ''}`;
}

/**
 * Is the recorded green still about this tree?
 *
 * A stale stamp must say WHAT changed, or the reader learns only that they must
 * wait again. The answers are: never run, recorded in a format that cannot be
 * compared, these files moved, or it approved a different device.
 */
export async function gateStampStatus(gate, {
  file = GATE_STAMPS_FILE,
  deviceSha256,
  files,
  dependencies = GATE_DEPENDENCIES,
  // The build, injectable so the unit tests never run esbuild. `null` turns
  // the bundle rule off, which is the strict direction.
  bundle = builtBundle,
  knownInputs = readBundleInputs,
} = {}) {
  const stamp = await readGateStamp(gate, { file });
  if (!stamp) return { gate, current: false, reason: 'never recorded green on this machine' };
  if (!stamp.files || typeof stamp.files !== 'object') {
    return {
      gate,
      current: false,
      stamp,
      reason: 'recorded before per-file stamps, so it cannot be compared; re-run the '
        + 'gate, or restamp it by hand naming the run it stands for',
    };
  }
  const observed = files ?? await gateFileHashes(gate, { dependencies });
  // G1 (2026-09-16): compare over the files the gate depends on NOW.
  //
  // The comparison used to take the union of both key sets, so a file that LEFT
  // the dependency list read exactly like a file deleted from the tree, and
  // every narrowing cost the run it narrowed — three Live boots to pay for
  // describing the gates more honestly. A file the list no longer names cannot
  // change this gate's verdict, so it is not a change to this gate.
  //
  // The distinction that must survive: a file still UNDER the list and absent
  // from the tree is a deletion, and `git ls-files` stops listing it. That is a
  // real change and still stales the stamp.
  const declared = dependencies[gate] ?? [];
  const stillDepended = (name) => Object.hasOwn(observed, name)
    || declared.some((prefix) => pathCovers(prefix, name));
  const changed = [...new Set([...Object.keys(observed), ...Object.keys(stamp.files)])]
    .filter(stillDepended)
    .filter((name) => observed[name] !== stamp.files[name])
    .sort();
  let excused = null;
  if (changed.length && BUNDLE_GATES.includes(gate) && stamp.bundle && bundle) {
    // Cheap first: a changed file the LAST build did not consume cannot be
    // excused whatever a fresh build says, so nothing is built for it. A file
    // the last build consumed and this one would not is caught below, because
    // the fresh inputs are what decide.
    const priorInputs = await knownInputs();
    const isPlumbing = (name) => LIVE_GATE_PLUMBING.includes(name);
    // A changed file the last build did not consume AND is not process
    // plumbing can never be excused, so nothing is built for it.
    const unaccountable = changed.filter((name) => (
      priorInputs.size && !priorInputs.has(name) && !isPlumbing(name)
    ));
    if (!unaccountable.length) {
      const built = await bundle();
      const outside = changed.filter((name) => !built.inputs.has(name) && !isPlumbing(name));
      const moved = ['runtime', 'testRuntime', 'bridge']
        .filter((role) => built[role] !== stamp.bundle[role]);
      if (!outside.length && !moved.length) {
        // The container is verified by the deviceSha256 check below, which the
        // excused stamp still has to pass — so a moved frozen device (a
        // different branch's runtime) is caught there even when the source
        // that built it is unmoved.
        const plumbingOnly = changed.every((name) => !built.inputs.has(name));
        excused = {
          changed,
          reason: plumbingOnly
            ? `${changed.length} file${changed.length === 1 ? '' : 's'} changed (${nameFiles(changed)}), `
              + 'process-management harness files that cannot change what the gate asserts, '
              + 'and the runtime is unmoved'
            : `${changed.length} file${changed.length === 1 ? '' : 's'} changed (${nameFiles(changed)}) `
              + 'but the runtime they build is byte-identical to the one that ran; '
              + `runtime ${built.runtime.slice(0, 16)}, bridge ${built.bridge.slice(0, 16)}`,
        };
      } else {
        excused = {
          refused: outside.length
            ? `${outside[0]} is not part of the runtime bundle`
            : `the built ${moved.join(' and ')} moved`,
        };
      }
    }
  }
  if (changed.length && !excused?.changed) {
    return {
      gate,
      current: false,
      stamp,
      changed,
      ...(excused?.refused ? { bundleRefused: excused.refused } : {}),
      // G4: the one file to look at first. `changed` is sorted, so this is the
      // first alphabetically rather than the first in time - a stamp records
      // content, not an order of events - but it is a name to start from
      // instead of a count.
      staledBy: changed[0],
      reason: `${changed.length} file${changed.length === 1 ? '' : 's'} changed since it was green: ${nameFiles(changed)}`
        + (excused?.refused ? ` (${excused.refused})` : ''),
    };
  }
  // T4: a stamp that recorded no device cannot answer "was this green about
  // THIS container?", so it does not get to say yes.
  if (deviceSha256 && !stamp.deviceSha256) {
    return {
      gate,
      current: false,
      stamp,
      reason: `it recorded no device, so it cannot vouch for ${deviceSha256.slice(0, 16)}; re-run the gate`,
    };
  }
  if (deviceSha256 && stamp.deviceSha256 !== deviceSha256) {
    return {
      gate,
      current: false,
      stamp,
      reason: `it was green on device ${stamp.deviceSha256.slice(0, 16)}, not ${deviceSha256.slice(0, 16)}`,
    };
  }
  const manual = stamp.manual ?? null;
  const byHand = manual
    ? `; RESTAMPED BY HAND by ${manual.by} (${manual.reason}), earned on `
      + `${String(manual.earned?.commit ?? '').slice(0, 8)} at ${manual.earned?.at}`
    : '';
  return {
    gate,
    current: true,
    stamp,
    manual,
    ...(excused?.changed ? { bundleExcused: excused.changed } : {}),
    reason: `green at ${stamp.at} on ${stamp.commit.slice(0, 8)}${byHand}`
      + (excused?.changed ? `; ${excused.reason}` : ''),
  };
}

/**
 * G4 (2026-09-16): how long, in the words a person uses for it.
 *
 * Under a minute reads in seconds, because that is how the semantics gate is
 * discussed; over a minute reads in minutes and seconds, because that is how
 * the ten-song gate is. An unmeasured gate says so: a gate priced at 0 s is
 * exactly the invisible hour this milestone exists to end.
 */
export function formatDuration(milliseconds) {
  if (!Number.isFinite(milliseconds)) return 'unmeasured';
  if (milliseconds < 60_000) return `${(milliseconds / 1000).toFixed(1)} s`;
  const seconds = Math.round(milliseconds / 1000);
  return `${Math.floor(seconds / 60)} m ${seconds % 60} s`;
}

/**
 * The bill: what the last gate run cost, and what the next one would.
 *
 * Maintainer, 2026-09-15, after a day of them: "over an hour of gates per
 * modification". Every gate printed its own result and nothing printed the
 * total, so neither "is this getting cheaper?" nor "what will this change cost
 * me?" had an answer. This adds no gate and no check. It adds the sum.
 *
 * Three numbers, and each means one thing:
 *   - `lastRunMs`: what every gate that has ever run cost, added up.
 *   - `nextRunMs`: what the STALE ones would cost to re-run, priced at what
 *     they last cost. An estimate, and named as one.
 *   - `savedMs`: what the fresh ones would have cost and do not, because their
 *     stamps still describe this tree. That is the saving, stated rather than
 *     assumed.
 * A gate that has never run on this machine cannot be priced and is counted
 * separately, never as free.
 */
export function gateBill(rows) {
  const lines = [];
  let lastRunMs = 0;
  let nextRunMs = 0;
  let savedMs = 0;
  let unknown = 0;
  for (const row of rows) {
    const cost = row.stamp?.durationMs;
    const priced = Number.isFinite(cost);
    if (priced) lastRunMs += cost;
    if (row.current) {
      if (priced) savedMs += cost;
      lines.push(
        `skipped  ${row.gate.padEnd(22)}  fresh, saving ${formatDuration(cost)}`
        + `${row.manual ? '  (RESTAMPED BY HAND)' : ''}`,
      );
      continue;
    }
    if (priced) nextRunMs += cost;
    else unknown += 1;
    const why = row.staledBy
      ? `staled by ${row.staledBy}${row.changed && row.changed.length > 1 ? ` and ${row.changed.length - 1} more` : ''}`
      : row.reason ?? 'stale';
    // A gate that ran before durations were recorded is not the same as one
    // that has never run here, and saying so wrongly is how an estimate becomes
    // a lie. Both are unpriced; they are unpriced for different reasons.
    const price = priced
      ? `about ${formatDuration(cost)}`
      : row.stamp
        ? 'cost unknown, its last run was not timed'
        : 'cost unknown, never run here';
    lines.push(`RUN      ${row.gate.padEnd(22)}  ${price}  —  ${why}`);
  }
  lines.push(
    `total: last run ${formatDuration(lastRunMs)}; next run ${formatDuration(nextRunMs)}`
    + `${unknown ? ` plus ${unknown} unpriced` : ''}; ${formatDuration(savedMs)} skipped`,
  );
  return { lines, lastRunMs, nextRunMs, savedMs, unknown };
}

function argumentAfter(flag) {
  const index = process.argv.indexOf(flag);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

// usage: node tools/gate-stamps.mjs                report the bill
//        node tools/gate-stamps.mjs --stamp <gate>  record a green
//        node tools/gate-stamps.mjs --stamp <gate> --manual --reason "<why>" --by "<who>"
//                                                   carry an earned green forward by hand
//        node tools/gate-stamps.mjs --run <gate> -- <command...>
//                                                   run it, time it, stamp it if it passes
//
// The --stamp form exists for gates with no wrapper of their own to hook -
// `test:ui` is playwright straight through - and it is chained after the gate
// in package.json, so it can only run when the gate exited 0. The --manual
// form is the audited exception, and the status line says so for as long as
// the stamp stands.
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const gate = argumentAfter('--stamp');
  if (gate !== undefined) {
    if (!GATE_NAMES.includes(gate)) {
      process.stderr.write(`unknown gate: ${gate}\n`);
      process.exitCode = 2;
    } else {
      try {
        const manual = process.argv.includes('--manual')
          ? { reason: argumentAfter('--reason'), by: argumentAfter('--by') }
          : undefined;
        const stamp = await stampGate(gate, { manual });
        process.stdout.write(`stamped ${gate} at ${stamp.commit.slice(0, 8)}${manual ? ' BY HAND' : ''}\n`);
      } catch (error) {
        process.stderr.write(`${error.message}\n`);
        process.exitCode = 2;
      }
    }
  } else if (process.argv.includes('--run')) {
    // G4: the only way a gate with no wrapper of its own gets a duration.
    // `test:ui` is playwright straight through; timing it in package.json is
    // not possible, so this runs it, times it, and stamps it only on exit 0 -
    // the same rule the chained --stamp form had, with the clock added.
    const gate = argumentAfter('--run');
    const separator = process.argv.indexOf('--');
    const command = separator >= 0 ? process.argv.slice(separator + 1) : [];
    // Maintainer, 2026-09-16: every test run starts the caffeinate guard itself.
    const { withCaffeinate } = await import('../harness/live/caffeinate-guard.mjs');
    if (!GATE_NAMES.includes(gate) || command.length === 0) {
      process.stderr.write('usage: node tools/gate-stamps.mjs --run <gate> -- <command...>\n');
      process.exitCode = 2;
    } else {
      const startedAt = Date.now();
      const { spawn } = await import('node:child_process');
      const exitCode = await withCaffeinate(gate, () => new Promise((resolve, reject) => {
        const child = spawn(command[0], command.slice(1), {
          cwd: REPO_ROOT, stdio: 'inherit', shell: false,
        });
        child.on('exit', (code) => resolve(code ?? 1));
        child.on('error', reject);
      }));
      const durationMs = Date.now() - startedAt;
      if (exitCode === 0) {
        await stampGate(gate, { durationMs });
        process.stdout.write(`stamped ${gate} after ${formatDuration(durationMs)}\n`);
      } else {
        process.stderr.write(`${gate} failed after ${formatDuration(durationMs)}; not stamped\n`);
      }
      process.exitCode = exitCode;
    }
  } else {
    const rows = await Promise.all(GATE_NAMES.map((name) => gateStampStatus(name)));
    for (const row of rows) {
      process.stdout.write(`${row.current ? 'current' : 'stale  '}  ${row.gate.padEnd(22)}  ${row.reason}\n`);
    }
    process.stdout.write('\n');
    // G4: and the sum, which is the thing nobody could see.
    for (const line of gateBill(rows).lines) process.stdout.write(`${line}\n`);
  }
}
