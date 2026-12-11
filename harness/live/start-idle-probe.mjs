// PFR (2026-09-08): reproduce the rig's failed Starts.
//
// Hypothesis. At the rig, on the maintainer's Practice Set, two Starts pressed thirty
// seconds or more after their Reset failed with `transport.play_readback`
// ("Live did not reach the requested state before timeout": is_playing stayed
// false for the bridge's one-second read-back after start_playing) and rolled
// back; the two Starts pressed a second or two after a fresh Reset played.
// Nothing offline answers whether Live's transport start is late after an
// idle Reset, or whether the rig's folded group at the first failure was the
// cause: the Fake starts on demand and the harness gates always Start
// straight after their prepare. One boot on the harness Set, the maintainer's sequence:
// Start, Panic, Reset, wait, Start — the wait short and then long, twice.
//
// Answer (2026-09-08, three boots). The wait was never the trigger: the
// Starts that failed were the ones after a Panic. A bar-quantized record
// launch fired just before the Panic passed stopTrackNow's "nothing playing"
// early return, kept blinking through the transport stop and the Reset
// (fired_slot_index 0, playing_slot_index -1), and Live counted in one bar
// before honouring it on the next start_playing. stopTrackNow now clears a
// queued launch and the play read-back waits a count-in out; with the fix
// every Start played, Running within ~200 ms. The probe stays as the
// regression check for the stop paths (tools/manual-suites.mjs).
//
// usage: node harness/live/start-idle-probe.mjs [--waits 1,40,40]
//   Requires stopped Live and an unlocked screen. Writes
//   harness/out/start-idle-probe.json and exits 0 whether or not a Start
//   fails: the artifact is the answer, the exit status is the probe's own health.
import { access, mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { createHash } from 'node:crypto';
import { WebSocket } from 'ws';
import { compileSong } from '../../core/compile/compile.js';
import { representativeFixedPoolShow } from '../../core/fixtures/representative-12-bars.js';
import { normalizePlan } from '../../core/model/normalize.js';
import { provisionRig } from '../../core/setup/provision.js';
import { BRIDGE_BUILD } from '../../device/src/builds.js';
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
export const ARTIFACT = path.join(OUT, 'start-idle-probe.json');
const ASSET_FILE = path.join(OUT, 'pfr-start-idle-drums.wav');
const TEST_AMXD = path.join(REPO_ROOT, 'device', 'build', 'Arranger-test.amxd');
const TEMPO = 120;
const OPERATION_TIMEOUT_MS = 300_000;
const START_SETTLE_MS = 20_000;
const DEFAULT_WAITS_S = [1, 40, 40];

const delay = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));

export function parseWaits(argv, fallback = DEFAULT_WAITS_S) {
  const index = argv.indexOf('--waits');
  const inline = argv.find((argument) => argument.startsWith('--waits='));
  const raw = index >= 0 ? argv[index + 1] : inline?.split('=')[1];
  if (raw === undefined) return fallback;
  const values = raw.split(',').map(Number);
  if (!values.length || values.some((value) => !Number.isFinite(value) || value < 0)) {
    throw new Error(`--waits must be comma-separated non-negative seconds, got ${raw}`);
  }
  return values;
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

/** Every HUD event the runtime publishes, stamped on receipt, for the artifact. */
function collectEvents(record) {
  const events = [];
  const websocket = new WebSocket(
    `ws://${record.host}:${record.port}/events`,
    ['arranger-v1', `auth.${record.token}`],
    { origin: record.origin },
  );
  websocket.on('message', (data) => {
    const event = JSON.parse(String(data));
    if (event?.type === 'hudState') return;
    events.push({ ...event, receivedAtUnixMs: Date.now() });
  });
  const open = new Promise((resolve, reject) => {
    websocket.once('open', resolve);
    websocket.once('error', reject);
  });
  return {
    open,
    events,
    close: () => websocket.close(),
    since(sinceUnixMs) {
      return events
        .filter((event) => event.receivedAtUnixMs >= sinceUnixMs)
        .map(({ receivedAtUnixMs, ...event }) => ({
          atMs: receivedAtUnixMs - sinceUnixMs,
          ...event,
        }));
    },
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

async function performanceStatus(record) {
  const response = await requestRuntime(record, { route: '/state' });
  return response.body?.state?.performance ?? null;
}

async function launchDiagnostics(adapter) {
  try {
    return await adapter.command('getLaunchDiagnostics');
  } catch (error) {
    return { error: error?.message ?? String(error) };
  }
}

/** Poll until the Start has either played or failed, whichever the runtime reports first. */
async function settleStart(record, adapter, startedAtUnixMs) {
  const deadline = startedAtUnixMs + START_SETTLE_MS;
  const samples = [];
  let last;
  while (Date.now() < deadline) {
    last = await performanceStatus(record);
    samples.push({ atMs: Date.now() - startedAtUnixMs, ...await launchDiagnostics(adapter) });
    if (last?.status === 'error') return { outcome: 'failed', performance: last, samples };
    if (last?.status === 'active' && ['Running', 'CountIn', 'Holding'].includes(last.state)) {
      return { outcome: 'played', performance: last, samples };
    }
    await delay(250);
  }
  return { outcome: 'unsettled', performance: last, samples };
}

async function measure({ waits }) {
  const rows = [];
  let adapter;
  let staging;
  let events;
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
    events = collectEvents(record);
    await events.open;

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
      filePath: ASSET_FILE, looping: true, name: 'PFR drums',
    });
    if (!loadedAsset.hasClip) throw new Error('BLOCKED: the prerecorded Clip did not load');

    const accepted = await requestRuntime(record, {
      method: 'PUT', route: '/plan', body: show, timeoutMs: 30_000,
    });
    if (accepted.status !== 200) throw new Error(`BLOCKED: plan import ${accepted.status}: ${JSON.stringify(accepted.body)}`);
    const preflight = await requestRuntime(record, {
      method: 'POST', route: '/preflight', timeoutMs: OPERATION_TIMEOUT_MS,
    });
    if (preflight.status !== 200) throw new Error(`BLOCKED: preflight ${preflight.status}: ${JSON.stringify(preflight.body)}`);

    // The maintainer's sequence: Start, Panic, Reset, wait, Start. The first Start
    // follows the preflight directly; each later one follows its Reset by
    // the listed wait.
    let previous = 'preflight';
    for (const [index, waitSeconds] of [0, ...waits].entries()) {
      if (index > 0) {
        const reset = await requestRuntime(record, {
          method: 'POST', route: '/performance/reset', timeoutMs: OPERATION_TIMEOUT_MS,
        });
        if (reset.status !== 202) throw new Error(`BLOCKED: Reset ${index} returned ${reset.status}: ${JSON.stringify(reset.body)}`);
        previous = 'reset';
        await delay(waitSeconds * 1_000);
      }
      const before = await launchDiagnostics(adapter);
      const startedAt = Date.now();
      const start = await requestRuntime(record, {
        method: 'POST', route: '/performance', timeoutMs: OPERATION_TIMEOUT_MS,
      });
      const settled = await settleStart(record, adapter, startedAt);
      const row = {
        label: `start ${index + 1}`,
        after: previous,
        waitSeconds: index > 0 ? waitSeconds : 0,
        atIso: new Date(startedAt).toISOString(),
        responseStatus: start.status,
        responseMs: Date.now() - startedAt,
        outcome: settled.outcome,
        performanceState: settled.performance?.state ?? settled.performance?.status ?? null,
        error: settled.performance?.error ?? null,
        before,
        samples: settled.samples,
        events: events.since(startedAt),
      };
      rows.push(row);
      const pending = (before.tracks ?? []).filter(({ firedSlotIndex, playingSlotIndex }) => (
        firedSlotIndex >= 0 || playingSlotIndex >= 0
      )).map(({ name, firedSlotIndex, playingSlotIndex }) => `${name} fired=${firedSlotIndex} playing=${playingSlotIndex}`);
      const countedIn = (settled.samples ?? []).some(({ isCountingIn }) => isCountingIn === true);
      process.stdout.write(`${row.label} after ${row.after} +${row.waitSeconds}s: ${row.outcome}`
        + `${row.error ? ` (${row.error.code}: ${row.error.cause?.code ?? row.error.message})` : ''}`
        + ` | before: countIn=${before.countInDuration} sessionRecord=${before.sessionRecord} recordMode=${before.recordMode}`
        + ` pending=[${pending.join(', ')}] | counting-in seen: ${countedIn}\n`);
      if (settled.outcome === 'played') {
        await delay(3_000);
        const panic = await requestRuntime(record, {
          method: 'POST', route: '/control', body: { control: 'panic' }, timeoutMs: OPERATION_TIMEOUT_MS,
        });
        if (panic.status !== 202) throw new Error(`BLOCKED: Panic returned ${panic.status}: ${JSON.stringify(panic.body)}`);
      }
    }
    return rows;
  } finally {
    events?.close();
    try {
      await cleanup(adapter);
    } finally {
      await staging?.restoreProduction();
    }
  }
}

export function judgeStarts(rows) {
  const failed = rows.filter(({ outcome }) => outcome !== 'played');
  if (!failed.length) return { verdict: 'played', summary: `every Start played (${rows.length})` };
  const longOnly = failed.every(({ waitSeconds }) => waitSeconds >= 30)
    && rows.some(({ waitSeconds, outcome }) => waitSeconds < 30 && outcome === 'played');
  return {
    verdict: longOnly ? 'idle-start-fails' : 'start-fails',
    summary: `${failed.length} of ${rows.length} Starts did not play: ${failed
      .map(({ label, waitSeconds, error }) => `${label} +${waitSeconds}s ${error?.cause?.code ?? error?.code ?? 'unsettled'}`)
      .join('; ')}`,
  };
}

export async function runStartIdleProbe({ waits = DEFAULT_WAITS_S } = {}) {
  await assertScreenUnlocked('the start-idle probe');
  if (await liveIsRunning()) throw new Error('BLOCKED: the start-idle probe requires stopped Live');
  const launched = await launchCanonicalTestSet();
  let rows;
  try {
    rows = await measure({ waits });
  } finally {
    await quitVerifiedLive({
      expectedLoadedBuild: launched.heartbeatBuild,
      expectedSetPath: TEST_SET,
    });
  }
  const artifact = {
    schemaVersion: 1,
    artifact: 'PFR-start-idle-probe',
    producedAt: new Date().toISOString(),
    set: path.relative(REPO_ROOT, TEST_SET),
    device: { measured: { file: path.relative(REPO_ROOT, TEST_AMXD), sha256: await sha256(TEST_AMXD) } },
    bridgeBuild: BRIDGE_BUILD,
    observerBuild: launched.heartbeatBuild,
    waits,
    rows,
    ...judgeStarts(rows),
  };
  await mkdir(OUT, { recursive: true });
  await writeFile(ARTIFACT, `${JSON.stringify(artifact, null, 2)}\n`);
  return artifact;
}

if (process.argv[1] === new URL(import.meta.url).pathname) {
  try {
    const artifact = await runStartIdleProbe({ waits: parseWaits(process.argv.slice(2)) });
    process.stdout.write(`\n${artifact.verdict}: ${artifact.summary}\nartifact: ${path.relative(REPO_ROOT, ARTIFACT)}\n`);
  } catch (error) {
    process.stderr.write(`${error?.stack ?? error}\n`);
    process.exitCode = 1;
  }
}
