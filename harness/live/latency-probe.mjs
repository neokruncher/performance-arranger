// PF1: measure Live's per-call latency across N Resets on one Set.
//
// Why: on 2026-09-08 the same Reset on the same Set cost 23 s in the morning,
// 35 s, then 49 s as the Live session aged, and 2.5 s after Live was quit and
// reopened - Live's answer to each object-model call degraded twenty-fold over
// three hours and about ten Resets. Two hypotheses fit: (a) Live's undo
// history, which every mutation extends; (b) Live object-model handles the bridge
// creates and never releases. This probe records, after every Reset, the
// bridge's own counters (objects held, calls served, one fixed trivial read
// timed in the bridge) beside the Reset's phases, and judges the run with
// tools/latency-verdict.mjs. Nothing offline answers this: FakeLive has no
// main thread to slow.
//
// usage: node harness/live/latency-probe.mjs [--resets 10] [--mode resets|churn]
//   --mode churn (PF2 diagnosis): no show at all. On the fresh Set the bridge
//   churns one kind of call at a time - reads (control), object create and
//   release, alternating tempo sets, same-value tempo sets - and the same
//   tempo read is timed after each, so the kind that slows Live is named by
//   its delta. Writes harness/out/latency-churn.json.
//   Requires stopped Live and an unlocked screen, and the task-scoped guard
//   `node harness/live/caffeinate.mjs run` started beforehand. Boots the
//   canonical harness Set, stages the test container, provisions the
//   representative show through the real adapter, installs it in the runtime,
//   runs N Resets through /performance/reset, prints the table, writes
//   harness/out/latency-probe.json, and quits Live natively. Exit 0 means the
//   run completed; the verdict is in the table and the artifact, not the exit
//   status.
import { createHash } from 'node:crypto';
import { access, mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { WebSocket } from 'ws';
import { compileSong } from '../../core/compile/compile.js';
import { representativeFixedPoolShow } from '../../core/fixtures/representative-12-bars.js';
import { normalizePlan } from '../../core/model/normalize.js';
import { provisionRig } from '../../core/setup/provision.js';
import { BRIDGE_BUILD } from '../../device/src/builds.js';
import { formatLatencyTable, judgeLatency } from '../../tools/latency-verdict.mjs';
import { REPO_ROOT, TEST_SET } from './config.mjs';
import { launchCanonicalTestSet } from './launch-test-set.mjs';
import { ensureLiveReady, loadArranger, resetHarnessSet } from './live.mjs';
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
export const ARTIFACT = path.join(OUT, 'latency-probe.json');
const ASSET_FILE = path.join(OUT, 'pf1-latency-drums.wav');
const TEST_AMXD = path.join(REPO_ROOT, 'device', 'build', 'Arranger-test.amxd');
const TEMPO = 120;
const RESET_TIMEOUT_MS = 300_000;
const DEFAULT_RESETS = 10;

const delay = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));

export const CHURN_KINDS = Object.freeze(['reads', 'objects', 'sets', 'setsSame']);
export const CHURN_ARTIFACT = path.join(OUT, 'latency-churn.json');
const CHURN_COUNT = 2000;

export function parseMode(argv) {
  const index = argv.indexOf('--mode');
  const inline = argv.find((argument) => argument.startsWith('--mode='));
  const raw = index >= 0 ? argv[index + 1] : inline?.split('=')[1];
  if (raw === undefined) return 'resets';
  if (!['resets', 'churn'].includes(raw)) throw new Error(`--mode must be resets or churn, got ${raw}`);
  return raw;
}

export function parseResets(argv, fallback = DEFAULT_RESETS) {
  const index = argv.indexOf('--resets');
  const inline = argv.find((argument) => argument.startsWith('--resets='));
  const raw = index >= 0 ? argv[index + 1] : inline?.split('=')[1];
  if (raw === undefined) return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1) throw new Error(`--resets must be a positive integer, got ${raw}`);
  return value;
}

async function sha256(file) {
  return createHash('sha256').update(await readFile(file)).digest('hex');
}

async function stageWhenLiveSettles(attempts = 4) {
  let lastError;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      await ensureLiveReady(TEST_SET);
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

/** The setupMetric events the runtime publishes are what the HUD journal records; read them live. */
function collectSetupMetrics(record) {
  const events = [];
  const websocket = new WebSocket(
    `ws://${record.host}:${record.port}/events`,
    ['arranger-v1', `auth.${record.token}`],
    { origin: record.origin },
  );
  websocket.on('message', (data) => {
    const event = JSON.parse(String(data));
    if (event?.type === 'setupMetric') events.push({ ...event, receivedAtUnixMs: Date.now() });
  });
  const open = new Promise((resolve, reject) => {
    websocket.once('open', resolve);
    websocket.once('error', reject);
  });
  return {
    open,
    events,
    close: () => websocket.close(),
    /** Completed-phase durations published since `sinceUnixMs`, keyed by phase. */
    phasesSince(sinceUnixMs) {
      const phases = {};
      for (const event of events) {
        if (event.receivedAtUnixMs < sinceUnixMs) continue;
        if (event.status === 'started' || !Number.isFinite(event.durationMs)) continue;
        phases[event.phase] = Number(event.durationMs.toFixed(1));
      }
      return phases;
    },
  };
}

async function readDiagnostics(adapter) {
  const result = await adapter.command('getDiagnostics');
  return {
    liveObjectsHeld: result.liveObjectsHeld,
    liveObjectsCreated: result.liveObjectsCreated,
    calls: result.calls,
    tempoReadMs: result.tempoReadMs,
    tempoReadSamples: result.tempoReadSamples,
  };
}

async function runtimeDiagnostics(record) {
  const response = await requestRuntime(record, { route: '/state' });
  return response.body?.state?.adapter?.diagnostics ?? null;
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

async function measure({ resets, launchedAtUnixMs }) {
  const rows = [];
  let adapter;
  let staging;
  let metrics;
  try {
    staging = await stageWhenLiveSettles();
    const loadedAt = Date.now();
    await loadArranger(TEST_SET);
    const record = await waitForRuntimeHandoff({ notBeforeUnixMs: loadedAt });
    const runtime = await waitForHealthyRuntime(record, 30_000);
    if (runtime.bridge.values[0] !== BRIDGE_BUILD) {
      throw new Error(`BLOCKED: loaded bridge ${runtime.bridge.values[0]} is not ${BRIDGE_BUILD}`);
    }
    adapter = new RealLiveAdapter(record);
    await adapter.stop();
    await adapter.setSongTime(0);
    metrics = collectSetupMetrics(record);
    await metrics.open;

    const sinceLaunch = () => Date.now() - launchedAtUnixMs;
    rows.push({
      label: 'baseline',
      reset: 0,
      totalMs: null,
      phases: {},
      sinceLaunchMs: sinceLaunch(),
      prepares: 0,
      ...await readDiagnostics(adapter),
    });

    // The representative show, provisioned the way the acceptance walk does it:
    // MIDI Sources take no output route until an instrument sits on them.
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
    const assetTrack = setup.bindingTable[drums.laneId].expectedName;
    const loadedAsset = await adapter.createAudioClip(assetTrack, drums.slot, {
      filePath: ASSET_FILE, looping: true, name: 'PF1 drums',
    });
    if (!loadedAsset.hasClip) throw new Error('BLOCKED: the prerecorded Clip did not load');

    const accepted = await requestRuntime(record, {
      method: 'PUT', route: '/plan', body: show, timeoutMs: 30_000,
    });
    if (accepted.status !== 200) throw new Error(`BLOCKED: plan import ${accepted.status}: ${JSON.stringify(accepted.body)}`);

    const preflightStartedAt = Date.now();
    const preflight = await requestRuntime(record, {
      method: 'POST', route: '/preflight', timeoutMs: RESET_TIMEOUT_MS,
    });
    if (preflight.status !== 200) throw new Error(`BLOCKED: preflight ${preflight.status}: ${JSON.stringify(preflight.body)}`);
    const preflightState = await requestRuntime(record, { route: '/state' });
    if (preflightState.body.state.preflight.status !== 'passed') {
      throw new Error(`BLOCKED: preflight did not pass: ${JSON.stringify(preflightState.body.state.preflight)}`);
    }
    rows.push({
      label: 'preflight',
      reset: 0,
      totalMs: Date.now() - preflightStartedAt,
      phases: metrics.phasesSince(preflightStartedAt),
      sinceLaunchMs: sinceLaunch(),
      prepares: preflightState.body.state.adapter.diagnostics?.prepares ?? null,
      runtimeDiagnostics: preflightState.body.state.adapter.diagnostics ?? null,
      ...await readDiagnostics(adapter),
    });

    for (let index = 1; index <= resets; index += 1) {
      const startedAt = Date.now();
      const response = await requestRuntime(record, {
        method: 'POST', route: '/performance/reset', timeoutMs: RESET_TIMEOUT_MS,
      });
      const totalMs = Date.now() - startedAt;
      if (response.status !== 202) {
        throw new Error(`BLOCKED: Reset ${index} returned ${response.status}: ${JSON.stringify(response.body)}`);
      }
      const runtimeSide = await runtimeDiagnostics(record);
      const row = {
        label: `reset ${index}`,
        reset: index,
        atIso: new Date(startedAt).toISOString(),
        totalMs,
        phases: metrics.phasesSince(startedAt),
        sinceLaunchMs: sinceLaunch(),
        prepares: runtimeSide?.prepares ?? null,
        runtimeDiagnostics: runtimeSide,
        ...await readDiagnostics(adapter),
      };
      rows.push(row);
      process.stdout.write(`${formatLatencyTable([row]).split('\n')[1]}\n`);
    }
    return rows;
  } finally {
    metrics?.close();
    try {
      await cleanup(adapter);
    } finally {
      await staging?.restoreProduction();
    }
  }
}

async function churn({ count }) {
  const rows = [];
  let adapter;
  let staging;
  try {
    staging = await stageWhenLiveSettles();
    const loadedAt = Date.now();
    await loadArranger(TEST_SET);
    const record = await waitForRuntimeHandoff({ notBeforeUnixMs: loadedAt });
    await waitForHealthyRuntime(record, 30_000);
    adapter = new RealLiveAdapter(record);
    rows.push({ label: 'baseline', ...await readDiagnostics(adapter) });
    for (const kind of CHURN_KINDS) {
      // Two rounds per kind: a kind that costs by accumulation shows a
      // higher per-call cost the second time as well as a slower read after.
      for (let round = 1; round <= 2; round += 1) {
        const result = await adapter.command('churnLiveCalls', kind, count);
        const after = await readDiagnostics(adapter);
        const row = { label: `${kind} ${round}`, kind, round, count, churnPerCallMs: result.perCallMs, churnTotalMs: result.totalMs, ...after };
        rows.push(row);
        process.stdout.write(`${row.label.padEnd(12)} churn ${String(result.perCallMs).padEnd(8)} ms/call · tempo read after ${after.tempoReadMs} ms · objects ${after.liveObjectsHeld}\n`);
      }
    }
    return rows;
  } finally {
    try {
      await cleanup(adapter);
    } finally {
      await staging?.restoreProduction();
    }
  }
}

export async function runChurnProbe({ count = CHURN_COUNT } = {}) {
  await assertScreenUnlocked('the latency churn probe');
  if (await liveIsRunning()) throw new Error('BLOCKED: the latency churn probe requires stopped Live');
  const launched = await launchCanonicalTestSet();
  let rows;
  try {
    rows = await churn({ count });
  } finally {
    await quitVerifiedLive({ expectedLoadedBuild: launched.heartbeatBuild, expectedSetPath: TEST_SET });
  }
  const artifact = {
    schemaVersion: 1,
    artifact: 'PF2-latency-churn',
    producedAt: new Date().toISOString(),
    set: path.relative(REPO_ROOT, TEST_SET),
    device: { measured: { file: path.relative(REPO_ROOT, TEST_AMXD), sha256: await sha256(TEST_AMXD) } },
    bridgeBuild: BRIDGE_BUILD,
    observerBuild: launched.heartbeatBuild,
    count,
    rows,
  };
  await mkdir(OUT, { recursive: true });
  await writeFile(CHURN_ARTIFACT, `${JSON.stringify(artifact, null, 2)}\n`);
  return artifact;
}

export async function runLatencyProbe({ resets = DEFAULT_RESETS } = {}) {
  await assertScreenUnlocked('the latency probe');
  if (await liveIsRunning()) throw new Error('BLOCKED: the latency probe requires stopped Live');
  const launchedAtUnixMs = Date.now();
  const launched = await launchCanonicalTestSet();
  let rows;
  try {
    rows = await measure({ resets, launchedAtUnixMs });
  } finally {
    await quitVerifiedLive({
      expectedLoadedBuild: launched.heartbeatBuild,
      expectedSetPath: TEST_SET,
    });
  }
  const resetRows = rows.filter(({ reset }) => reset > 0);
  const judged = judgeLatency(resetRows);
  const artifact = {
    schemaVersion: 1,
    artifact: 'PF1-latency-probe',
    producedAt: new Date().toISOString(),
    set: path.relative(REPO_ROOT, TEST_SET),
    device: { measured: { file: path.relative(REPO_ROOT, TEST_AMXD), sha256: await sha256(TEST_AMXD) } },
    bridgeBuild: BRIDGE_BUILD,
    observerBuild: launched.heartbeatBuild,
    resets,
    rows,
    ...judged,
  };
  await mkdir(OUT, { recursive: true });
  await writeFile(ARTIFACT, `${JSON.stringify(artifact, null, 2)}\n`);
  return artifact;
}

if (process.argv[1] === new URL(import.meta.url).pathname) {
  try {
    if (parseMode(process.argv.slice(2)) === 'churn') {
      const artifact = await runChurnProbe();
      process.stdout.write(`\n${JSON.stringify(artifact.rows, null, 2)}\nartifact: ${path.relative(REPO_ROOT, CHURN_ARTIFACT)}\n`);
      process.exit(0);
    }
    const artifact = await runLatencyProbe({ resets: parseResets(process.argv.slice(2)) });
    process.stdout.write(`\n${formatLatencyTable(artifact.rows)}\n\n`);
    process.stdout.write(`verdict: ${artifact.verdict}\n`);
    for (const reason of artifact.reasons) process.stdout.write(`  ${reason}\n`);
    process.stdout.write(`artifact: ${path.relative(REPO_ROOT, ARTIFACT)}\n`);
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 2;
  }
}
