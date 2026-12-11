// T1 (2026-09-10): does a Set open arrive Ready on real Live?
//
// Hypothesis. The runtime prepares once, leniently, when the saved plan
// (plan_blob), a ready bridge (bridge_ready) and the first plugsync tick meet
// over a stopped transport, and publishes exactly one terminating
// `preflight: prepared` event — with no control sent. Nothing offline answers
// the order, or the timing, in which Live delivers those three at a device
// load, nor whether getTransport reads is_playing false at that moment: the
// runtime tests deliver them by hand.
//
// The canonical harness Set has no Arranger in it, so a bare Set open would
// prepare nothing. The nearest real-Live equivalent is the persistence
// round-trip's device reload (persist-roundtrip.mjs): the device restarts, its
// saved plan Blob comes back through plan_blob, and a fresh runtime meets the
// bridge and the clock exactly as it does when a saved Set opens.
//
// usage: node harness/live/open-prepare-probe.mjs
//   Requires stopped Live and an unlocked screen. Writes
//   harness/out/open-prepare-probe.json; exits 0 when the reload arrived
//   Ready by the rules above, 1 otherwise.
import { access, mkdir, readFile, readdir, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { compileSong } from '../../core/compile/compile.js';
import { representativeFixedPoolShow } from '../../core/fixtures/representative-12-bars.js';
import { normalizePlan } from '../../core/model/normalize.js';
import { provisionRig } from '../../core/setup/provision.js';
import { BRIDGE_BUILD } from '../../device/src/builds.js';
import { REPO_ROOT, TEST_SET } from './config.mjs';
import { launchCanonicalTestSet } from './launch-test-set.mjs';
import { ensureLiveReady, loadArranger, reloadArranger, resetHarnessSet } from './live.mjs';
import { assertScreenUnlocked, liveIsRunning } from './process.mjs';
import { quitVerifiedLive } from './quit-live.mjs';
import { RealLiveAdapter } from './real-live-adapter.mjs';
import {
  RUNTIME_HANDOFF,
  removeStaleRuntimeHandoff,
  requestRuntime,
  shutdownShellRuntime,
  waitForHealthyRuntime,
  waitForRuntimeHandoff,
} from './shell-runtime.mjs';
import { STAGING_MODES, stageAuthorized } from './staging.mjs';
import { waveFile } from './wave-file.mjs';

const OUT = path.join(REPO_ROOT, 'harness', 'out');
export const ARTIFACT = path.join(OUT, 'open-prepare-probe.json');
const ASSET_FILE = path.join(OUT, 't1-open-prepare-drums.wav');
const JOURNAL_DIRECTORIES = [
  path.join(homedir(), 'arranger-harness', 'hud-journal'),
  path.join(OUT, 'hud-journal'),
];
const SETTLE_MS = 60_000;
const TEMPO = 120;

const delay = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));

async function stageWhenLiveSettles(attempts = 4) {
  let lastError;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      await ensureLiveReady(TEST_SET);
      // The test build: only it answers the harness's /cmd route, which the
      // probe needs to provision the Rig before the reload.
      return await stageAuthorized({
        mode: STAGING_MODES.DEVELOPMENT_TEST,
        expectedSetPath: TEST_SET,
      });
    } catch (error) {
      if (!/heartbeat is stale/u.test(error?.message ?? '')) throw error;
      lastError = error;
      await delay(2_000);
    }
  }
  throw lastError;
}

/** Every journal line the runtimes wrote since `sinceUnixMs`, oldest first. */
export async function journalSince(sinceUnixMs, directories = JOURNAL_DIRECTORIES) {
  const lines = [];
  for (const directory of directories) {
    let names;
    try {
      names = await readdir(directory);
    } catch (error) {
      if (error?.code === 'ENOENT') continue;
      throw error;
    }
    for (const name of names.filter((entry) => entry.endsWith('.jsonl'))) {
      const file = path.join(directory, name);
      if ((await stat(file)).mtimeMs < sinceUnixMs) continue;
      for (const line of (await readFile(file, 'utf8')).split('\n')) {
        if (!line.trim()) continue;
        try {
          const entry = JSON.parse(line);
          if (entry.wallMs >= sinceUnixMs) lines.push(entry);
        } catch {}
      }
    }
  }
  return lines.sort((a, b) => a.wallMs - b.wallMs);
}

/** The verdict from the reloaded runtime's journal and its /state. */
export function judgeOpen({ journal, state }) {
  const events = journal.filter(({ type }) => type !== 'hudState');
  const preflights = events.filter(({ type }) => type === 'preflight').map(({ payload }) => payload?.status);
  const setupStarted = events.find(({ type, payload }) => (
    type === 'setupMetric' && payload?.status === 'started' && payload?.operation === 'open'
  ));
  const terminating = events.find(({ type }) => type === 'preflight');
  const toasts = events.filter(({ type }) => type === 'error');
  const played = events.filter(({ type, payload }) => (
    ['state', 'showState'].includes(type) && !['Idle', 'Preflight'].includes(payload?.state)
  ));
  const reasons = [];
  if (!setupStarted) reasons.push('no open prepare started');
  if (preflights.length !== 1 || preflights[0] !== 'prepared') {
    reasons.push(`terminating events ${JSON.stringify(preflights)}, expected ["prepared"]`);
  }
  if (toasts.length) reasons.push(`${toasts.length} error event(s): ${toasts.map(({ payload }) => payload?.code).join(', ')}`);
  if (played.length) reasons.push(`the Set moved: ${played.map(({ payload }) => payload?.state).join(', ')}`);
  if (state?.hud?.performanceState !== 'Ready') reasons.push(`HUD is ${state?.hud?.performanceState}`);
  if (state?.hud?.monitor?.bound !== true) reasons.push('the rail is not bound');
  return {
    verdict: reasons.length ? 'not-ready' : 'ready',
    reasons,
    prepareMs: setupStarted && terminating ? terminating.wallMs - setupStarted.wallMs : null,
    events: events.map(({ wallMs, type, payload }) => ({
      atMs: wallMs - (journal[0]?.wallMs ?? wallMs),
      type,
      ...(payload?.status ? { status: payload.status } : {}),
      ...(payload?.phase ? { phase: payload.phase } : {}),
      ...(payload?.operation ? { operation: payload.operation } : {}),
      ...(payload?.state ? { state: payload.state } : {}),
      ...(payload?.code ? { code: payload.code } : {}),
    })),
  };
}

async function cleanup(adapter) {
  if (adapter) {
    await adapter.stop().catch(() => {});
    for (const track of await adapter.findTracks().catch(() => [])) {
      if (!track.name.startsWith('ARR-') || track.name === 'ARR-Control') continue;
      await adapter.arm(track.name, false).catch(() => {});
      await adapter.stopTrackNow(track.name).catch(() => {});
      await adapter.deleteTrackByName(track.name).catch(() => {});
    }
  }
  try {
    await access(RUNTIME_HANDOFF);
    try {
      await shutdownShellRuntime();
    } catch (error) {
      if (error?.code !== 'ECONNREFUSED') throw error;
      await removeStaleRuntimeHandoff();
    }
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
  }
  await resetHarnessSet(TEST_SET);
}

async function measure() {
  let adapter;
  let staging;
  try {
    staging = await stageWhenLiveSettles();
    const loadedAt = Date.now();
    await loadArranger(TEST_SET);
    const first = await waitForRuntimeHandoff({ notBeforeUnixMs: loadedAt });
    const runtime = await waitForHealthyRuntime(first, 30_000);
    if (runtime.bridge.values[0] !== BRIDGE_BUILD) {
      throw new Error(`BLOCKED: loaded bridge ${runtime.bridge.values[0]} is not ${BRIDGE_BUILD}`);
    }
    adapter = new RealLiveAdapter(first);
    await adapter.stop();
    await adapter.setSongTime(0);

    // The Rig a saved Set would carry: provisioned tracks, an instrument on
    // every MIDI Source, the prerecorded Clip loaded, the plan in the Blob.
    await mkdir(OUT, { recursive: true });
    await writeFile(ASSET_FILE, waveFile({
      frequency: 110, seconds: 2, amplitude: 0.3, sampleScale: 24_000, fade: true,
    }), 'binary');
    const show = normalizePlan(representativeFixedPoolShow({ bpm: TEMPO }));
    const compiled = show.songs.map((song) => compileSong(song, { schemaVersion: 2, rig: show.rig }));
    if (!compiled.every(({ errors }) => errors.length === 0)) {
      throw new Error('BLOCKED: the representative show does not compile');
    }
    const routes = Object.fromEntries(show.rig.sourceBank
      .filter(({ type }) => type === 'midi')
      .map(({ id }) => [id, { outputRouting: '' }]));
    const setup = await provisionRig(adapter, show.rig, compiled, {
      mode: 'Idle',
      printEnabled: false,
      routes,
    });
    for (const source of setup.plan.tracks.filter(({ role, type }) => role === 'Source' && type === 'midi')) {
      await adapter.ensureStockDevice(source.expectedName, 'Operator');
    }
    const drums = compiled[0].assetBindings.Drums;
    const loadedAsset = await adapter.createAudioClip(setup.bindingTable[drums.laneId].expectedName, drums.slot, {
      filePath: ASSET_FILE, looping: true, name: 'T1 drums',
    });
    if (!loadedAsset.hasClip) throw new Error('BLOCKED: the prerecorded Clip did not load');
    const accepted = await requestRuntime(first, {
      method: 'PUT', route: '/plan', body: show, timeoutMs: 30_000,
    });
    if (accepted.status !== 200) throw new Error(`BLOCKED: plan import ${accepted.status}: ${JSON.stringify(accepted.body)}`);
    const blank = await requestRuntime(first, { route: '/state' });
    if (blank.body?.state?.performance?.status !== 'idle') {
      throw new Error(`BLOCKED: the import prepared something (${blank.body?.state?.performance?.status})`);
    }

    // The open: the device restarts over a stopped transport.
    await shutdownShellRuntime();
    adapter = null;
    const reloadAt = Date.now();
    await reloadArranger(TEST_SET);
    const second = await waitForRuntimeHandoff({ notBeforeUnixMs: reloadAt });
    await waitForHealthyRuntime(second, 30_000);
    adapter = new RealLiveAdapter(second);
    let state;
    const deadline = Date.now() + SETTLE_MS;
    while (Date.now() < deadline) {
      state = (await requestRuntime(second, { route: '/state' })).body?.state;
      if (state?.performance?.status === 'prepared' || state?.preflight?.status === 'failed') break;
      await delay(250);
    }
    await delay(1_000);
    state = (await requestRuntime(second, { route: '/state' })).body?.state;
    const journal = await journalSince(reloadAt);
    return {
      reloadAt: new Date(reloadAt).toISOString(),
      settledMs: Date.now() - reloadAt,
      hud: {
        performanceState: state?.hud?.performanceState ?? null,
        bound: state?.hud?.monitor?.bound ?? null,
        cue: state?.hud?.cue ?? null,
      },
      performance: state?.performance?.status ?? null,
      preflight: state?.preflight ?? null,
      ...judgeOpen({ journal, state }),
    };
  } finally {
    try {
      await cleanup(adapter);
    } finally {
      await staging?.restoreProduction?.();
    }
  }
}

export async function runOpenPrepareProbe() {
  await assertScreenUnlocked('the open-prepare probe');
  if (await liveIsRunning()) throw new Error('BLOCKED: the open-prepare probe requires stopped Live');
  const launched = await launchCanonicalTestSet();
  let result;
  try {
    result = await measure();
  } finally {
    await quitVerifiedLive({
      expectedLoadedBuild: launched.heartbeatBuild,
      expectedSetPath: TEST_SET,
    });
  }
  const artifact = {
    schemaVersion: 1,
    artifact: 'T1-open-prepare-probe',
    producedAt: new Date().toISOString(),
    set: path.relative(REPO_ROOT, TEST_SET),
    bridgeBuild: BRIDGE_BUILD,
    observerBuild: launched.heartbeatBuild,
    ...result,
  };
  await mkdir(OUT, { recursive: true });
  await writeFile(ARTIFACT, `${JSON.stringify(artifact, null, 2)}\n`);
  return artifact;
}

if (process.argv[1] === new URL(import.meta.url).pathname) {
  try {
    const artifact = await runOpenPrepareProbe();
    process.stdout.write(`${artifact.verdict}${artifact.reasons.length ? `: ${artifact.reasons.join('; ')}` : ''}`
      + ` | prepare ${artifact.prepareMs} ms | artifact: ${path.relative(REPO_ROOT, ARTIFACT)}\n`);
    if (artifact.verdict !== 'ready') process.exitCode = 1;
  } catch (error) {
    process.stderr.write(`${error?.stack ?? error}\n`);
    process.exitCode = 2;
  }
}
