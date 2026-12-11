// KR gate stages (2026-09-15): where does a capture input switch spend its
// time in a running Song?
//
// H4 (Series H): the same probe now judges the H3 handover — every MIDI input
// open before its take's bar line, closed after its take ends, switched exactly
// twice a Song, and switches due together starting together.
//
// Hypothesis. The handover timing probe (boots 16–18) measured a bridge input
// change landing ~10 ms after it is sent, so S3R's late MIDI downbeat was not
// the write. On the harness Set, two auto-transition Songs of four back-to-back
// MIDI takes (bars 3–6, each joined to its PLAY), an Operator on each MIDI
// Source. The runtime's HUD journal stamps each capture gate switch (the beat
// of the tick that ran it, its write duration); the Remote Script
// (`handover_timing`, no schedule) stamps when Live reports the new input
// routing and maps beats to wall clock from its tick log. Expected: writes
// stay near 10 ms; the tick that notices a due switch is late by up to a tick
// interval; landings follow the write within a few ms. Nothing offline
// answers where the time goes on Live.
//
// usage: node harness/live/gate-stage-probe.mjs
//   Requires stopped Live and an unlocked screen. Writes
//   harness/out/gate-stage-probe.json.
import assert from 'node:assert/strict';
import { mkdir, readFile, readdir, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { compileSong } from '../../core/compile/compile.js';
import { provisionRig } from '../../core/setup/provision.js';
import { summarize } from '../../tools/handover-timing-checks.mjs';
import {
  GATE_SONGS, GATE_SOURCES, gateStagePlan, gateStages, judgeGateStages,
} from '../../tools/gate-stage-checks.mjs';
import { REPO_ROOT, TEST_SET } from './config.mjs';
import { launchCanonicalTestSet } from './launch-test-set.mjs';
import { ensureLiveReady, loadArranger, releaseArrangerAndReset } from './live.mjs';
import { sendObserverCommand } from './observer-command.mjs';
import { assertScreenUnlocked, liveIsRunning } from './process.mjs';
import { quitVerifiedLive } from './quit-live.mjs';
import { RealLiveAdapter } from './real-live-adapter.mjs';
import { requestRuntime, waitForHealthyRuntime, waitForRuntimeHandoff } from './shell-runtime.mjs';
import { STAGING_MODES, stageAuthorized } from './staging.mjs';

const OUT = path.join(REPO_ROOT, 'harness', 'out');
export const ARTIFACT = path.join(OUT, 'gate-stage-probe.json');
const JOURNAL_DIRECTORIES = [path.join(REPO_ROOT, 'harness', 'out', 'hud-journal'), path.join(os.homedir(), 'arranger-harness', 'hud-journal')];
const STOPWATCH_MS = 150_000;
const OPERATION_TIMEOUT_MS = 300_000;

const delay = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));

async function stageWhenLiveSettles(attempts = 4) {
  let lastError;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      await ensureLiveReady(TEST_SET);
      return await stageAuthorized({ mode: STAGING_MODES.DEVELOPMENT_TEST, expectedSetPath: TEST_SET });
    } catch (error) {
      if (!/heartbeat is stale/u.test(error?.message ?? '')) throw error;
      lastError = error;
      await delay(2_000);
    }
  }
  throw lastError;
}

async function performance(record) {
  return (await requestRuntime(record, { route: '/state' })).body?.state?.performance;
}

/** Every journal line written since `sinceUnixMs`, from whichever journal directory the runtime used. */
async function journalSince(sinceUnixMs) {
  const lines = [];
  for (const directory of JOURNAL_DIRECTORIES) {
    let names = [];
    try {
      names = await readdir(directory);
    } catch {
      continue;
    }
    for (const name of names.filter((entry) => entry.endsWith('.jsonl'))) {
      const file = path.join(directory, name);
      if ((await stat(file)).mtimeMs < sinceUnixMs) continue;
      for (const text of (await readFile(file, 'utf8')).split('\n')) {
        if (!text.trim()) continue;
        try {
          const line = JSON.parse(text);
          if (line.wallMs >= sinceUnixMs) lines.push(line);
        } catch {}
      }
    }
  }
  return lines.sort((left, right) => left.wallMs - right.wallMs);
}

async function measure() {
  let adapter;
  let staging;
  const evidence = { host: os.hostname() };
  try {
    staging = await stageWhenLiveSettles();
    const loadedAt = Date.now();
    await loadArranger(TEST_SET);
    const record = await waitForRuntimeHandoff({ notBeforeUnixMs: loadedAt });
    await waitForHealthyRuntime(record, 30_000);
    adapter = new RealLiveAdapter(record);
    await adapter.stop();
    await adapter.setSongTime(0);

    const plan = gateStagePlan();
    const compiled = plan.songs.map((song) => compileSong(song, { schemaVersion: 2, rig: plan.rig }));
    const routes = Object.fromEntries(plan.rig.sourceBank
      .filter(({ type }) => type === 'midi')
      .map(({ id }) => [id, { outputRouting: '' }]));
    const provisioned = await provisionRig(adapter, plan.rig, compiled, { mode: 'Idle', printEnabled: false, routes });
    for (const source of provisioned.plan.tracks.filter(({ role, type }) => role === 'Source' && type === 'midi')) {
      await adapter.ensureStockDevice(source.expectedName, 'Operator');
    }
    const imported = await requestRuntime(record, { method: 'PUT', route: '/plan', body: plan, timeoutMs: 30_000 });
    assert.equal(imported.status, 200, JSON.stringify(imported.body));
    const prepared = await requestRuntime(record, { method: 'POST', route: '/preflight', timeoutMs: OPERATION_TIMEOUT_MS });
    assert.equal(prepared.status, 200, JSON.stringify(prepared.body));

    const startedAt = Date.now();
    const stopwatch = sendObserverCommand('handover_timing', {
      tracks: GATE_SOURCES.map(({ track }) => track), durationMs: STOPWATCH_MS, predict: false, schedule: [],
    }, TEST_SET, { resultTimeoutMs: STOPWATCH_MS + 60_000 });
    await delay(1_000);
    const started = await requestRuntime(record, { method: 'POST', route: '/performance', timeoutMs: OPERATION_TIMEOUT_MS });
    assert.ok([200, 202].includes(started.status), JSON.stringify(started.body));
    const deadline = Date.now() + STOPWATCH_MS - 10_000;
    let last;
    while (Date.now() < deadline) {
      last = await performance(record);
      if (last?.songId === GATE_SONGS.at(-1) && ['Complete', 'complete'].includes(last?.state ?? last?.status)) break;
      if (last?.status === 'error') throw new Error(`the show failed: ${JSON.stringify(last)}`);
      await delay(500);
    }
    evidence.finalPerformance = { state: last?.state, status: last?.status, songId: last?.songId };
    await adapter.stop();
    const observed = await stopwatch;
    const journal = await journalSince(startedAt);
    evidence.journalLines = journal.length;
    return { observed, journal, evidence };
  } catch (error) {
    return { evidence, error: { code: error?.code ?? null, message: error?.message ?? String(error) } };
  } finally {
    try {
      await adapter?.stop().catch(() => {});
      await releaseArrangerAndReset(TEST_SET);
    } finally {
      await staging?.restoreProduction();
    }
  }
}

export async function runGateStageProbe() {
  await assertScreenUnlocked('the gate stage probe');
  if (await liveIsRunning()) throw new Error('BLOCKED: the gate stage probe requires stopped Live');
  const launched = await launchCanonicalTestSet();
  let result;
  try {
    result = await measure();
  } finally {
    await quitVerifiedLive({ expectedLoadedBuild: launched.heartbeatBuild, expectedSetPath: TEST_SET });
  }
  let stages = null;
  let summary = null;
  let judgement = null;
  if (!result.error) {
    const { events, ticks, tempo } = result.observed;
    stages = GATE_SONGS.flatMap((songId) => gateStages({ journal: result.journal, events, ticks, tempo, songId }));
    const fields = ['noticedLateMs', 'waitedMs', 'writeMs', 'landedAfterRequestMs', 'landedLateMs'];
    summary = Object.fromEntries(['open', 'close'].map((gate) => [gate, Object.fromEntries(fields.map((field) => [
      field, summarize(stages.filter((stage) => stage.gate === gate).map((stage) => stage[field])),
    ]))]));
    summary.gateSwitches = stages.length;
    judgement = judgeGateStages(stages);
  }
  const artifact = {
    schemaVersion: 1,
    artifact: 'KR-gate-stage-probe',
    producedAt: new Date().toISOString(),
    observerBuild: launched.heartbeatBuild,
    evidence: result.evidence,
    judgement,
    summary,
    stages,
    raw: result.error ? null : { observed: result.observed, journal: result.journal },
    ...(result.error ? { error: result.error } : {}),
  };
  await mkdir(OUT, { recursive: true });
  await writeFile(ARTIFACT, `${JSON.stringify(artifact, null, 2)}\n`);
  return artifact;
}

if (process.argv[1] === new URL(import.meta.url).pathname) {
  try {
    const artifact = await runGateStageProbe();
    process.stdout.write(`${JSON.stringify({ judgement: artifact.judgement, summary: artifact.summary, stages: artifact.stages, evidence: artifact.evidence, error: artifact.error ?? null }, null, 2)}\n`);
  } catch (error) {
    process.stderr.write(`${error?.stack ?? error}\n`);
    process.exitCode = 2;
  }
}
