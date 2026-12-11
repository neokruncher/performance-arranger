// Measure bridge round-trip and stalls on THIS machine, right now.
//
// Why: on 2026-09-02 the semantics gate failed four different assertions in
// nine runs after an unrelated 1.1 TB rsync started at 11:20, with load
// averages of 5-7. Every failure is consistent with the harness reading a
// Live that had stalled for seconds. The F0 baseline (harness/out/
// f0-bridge-rtt.json, 2026-08-31) measured transportRead p99 7.4ms on a quiet
// machine. This probe re-measures under whatever load is present and reports
// the worst gaps, so "the machine stalled" is a number, not a theory.
//
// usage: node harness/live/rtt-stall-probe.mjs [--seconds=60]
//   Requires stopped Live and an unlocked screen. Boots the canonical harness
//   Set, samples with the transport rolling, quits Live natively.
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { REPO_ROOT, TEST_SET } from './config.mjs';
import { loadArranger, resetHarnessSet } from './live.mjs';
import { assertScreenUnlocked, liveIsRunning } from './process.mjs';
import { quitVerifiedLive } from './quit-live.mjs';
import { RealLiveAdapter } from './real-live-adapter.mjs';
import { launchCanonicalTestSet } from './launch-test-set.mjs';
import {
  shutdownShellRuntime,
  waitForHealthyRuntime,
  waitForRuntimeHandoff,
} from './shell-runtime.mjs';
import { STAGING_MODES, stageAuthorized } from './staging.mjs';

const ARTIFACT = path.join(REPO_ROOT, 'harness', 'out', 'rtt-stall-probe.json');
const SOURCE_TRACK = 'ARR-Tone';
const TEMPO = 120;
const secondsArgument = Number(process.argv.find((a) => a.startsWith('--seconds='))?.split('=')[1]);
const seconds = Number.isFinite(secondsArgument) && secondsArgument > 0 ? secondsArgument : 60;

function percentile(sorted, p) {
  if (sorted.length === 0) return null;
  return sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))];
}

async function sampleRtt(adapter) {
  const rtts = [];
  const gaps = []; // wall-clock gaps between consecutive calls beyond 250ms
  const beatJumps = []; // transport advanced far more than wall time predicts
  const msPerBeat = 60_000 / TEMPO;
  const probeStartedAt = Date.now();
  const end = probeStartedAt + seconds * 1000;
  const slowSamples = [];
  let previous = null;
  while (Date.now() < end) {
    const startedAt = Date.now();
    const transport = await adapter.getTransport();
    const finishedAt = Date.now();
    const rtt = finishedAt - startedAt;
    rtts.push(rtt);
    if (rtt > 100) {
      slowSamples.push({
        atIso: new Date(startedAt).toISOString(),
        rttMs: rtt,
        beatsAfter: Number(transport.beats.toFixed(3)),
        phaseInBar: Number((((transport.beats % 4) + 4) % 4).toFixed(3)),
        sinceProbeStartMs: startedAt - probeStartedAt,
      });
    }
    if (previous) {
      const wallGap = startedAt - previous.finishedAt;
      if (wallGap > 250) gaps.push({ atIso: new Date(startedAt).toISOString(), wallGapMs: wallGap });
      const beatDelta = transport.beats - previous.beats;
      const expectedBeats = (finishedAt - previous.finishedAt) / msPerBeat;
      if (Math.abs(beatDelta - expectedBeats) > 0.5) {
        beatJumps.push({ atIso: new Date(finishedAt).toISOString(), beatDelta: Number(beatDelta.toFixed(3)), expectedBeats: Number(expectedBeats.toFixed(3)) });
      }
    }
    previous = { finishedAt, beats: transport.beats };
  }
  const sorted = [...rtts].sort((a, b) => a - b);
  const slow = rtts.map((ms, i) => ({ i, ms })).filter(({ ms }) => ms > 250);
  return {
    count: rtts.length,
    p50: percentile(sorted, 0.5),
    p95: percentile(sorted, 0.95),
    p99: percentile(sorted, 0.99),
    max: sorted[sorted.length - 1],
    over250ms: slow.length,
    over1000ms: rtts.filter((ms) => ms > 1000).length,
    worst: sorted.slice(-10).reverse(),
    slowSamples,
    wallGapsOver250ms: gaps,
    beatJumps,
  };
}

async function run() {
  await assertScreenUnlocked('the RTT stall probe');
  if (await liveIsRunning()) throw new Error('BLOCKED: the probe requires stopped Live');
  const proof = { schemaVersion: 1, recordedAtIso: new Date().toISOString(), tempo: TEMPO, seconds };
  const launched = await launchCanonicalTestSet();
  proof.observerBuild = launched.heartbeatBuild;
  let staging;
  try {
    staging = await stageAuthorized({ mode: STAGING_MODES.DEVELOPMENT_TEST, expectedSetPath: TEST_SET });
    const startedAt = Date.now();
    await loadArranger(TEST_SET);
    const handoff = await waitForRuntimeHandoff({ notBeforeUnixMs: startedAt });
    const state = await waitForHealthyRuntime(handoff, 30_000);
    if (state.harnessCommands !== true) throw new Error('BLOCKED: the probe needs the harness runtime (/cmd)');
    proof.liveVersion = state.liveVersion ?? null;
    const adapter = new RealLiveAdapter(handoff, { source: SOURCE_TRACK });
    await adapter.command('createAudioTrack', SOURCE_TRACK);
    await adapter.setMonitor(SOURCE_TRACK, 'off');
    await adapter.stop();
    await adapter.setTimeSignature(4, 4);
    await adapter.setTempo(TEMPO);
    await adapter.setSongTime(0);
    await adapter.play();
    proof.transportRead = await sampleRtt(adapter);
    await adapter.stop();
    await adapter.deleteTrackByName(SOURCE_TRACK).catch(() => {});
  } finally {
    await shutdownShellRuntime().catch(() => {});
    await resetHarnessSet(TEST_SET).catch((error) => { proof.resetFailed = error?.message; });
    await quitVerifiedLive({ expectedLoadedBuild: launched.heartbeatBuild, expectedSetPath: TEST_SET })
      .catch((error) => { proof.quitFailed = error?.message; });
    await staging?.restoreProduction().catch((error) => { proof.restoreStagingFailed = error?.message; });
  }
  await writeFile(ARTIFACT, `${JSON.stringify(proof, null, 2)}\n`, 'utf8');
  return proof;
}

try {
  const proof = await run();
  const t = proof.transportRead;
  process.stdout.write(`transportRead over ${proof.seconds}s: n=${t.count} p50=${t.p50}ms p95=${t.p95}ms p99=${t.p99}ms max=${t.max}ms`
    + `  >250ms: ${t.over250ms}  >1000ms: ${t.over1000ms}\n`);
  process.stdout.write(`worst RTTs: ${t.worst.join(', ')}ms\n`);
  for (const slow of t.slowSamples) {
    process.stdout.write(`  stall ${String(slow.rttMs).padStart(5)}ms at +${(slow.sinceProbeStartMs / 1000).toFixed(1)}s  beat ${slow.beatsAfter} (phase ${slow.phaseInBar})\n`);
  }
  process.stdout.write(`wall gaps >250ms: ${JSON.stringify(t.wallGapsOver250ms)}\n`);
  process.stdout.write(`beat jumps: ${JSON.stringify(t.beatJumps)}\n`);
  for (const key of ['resetFailed', 'quitFailed', 'restoreStagingFailed']) if (proof[key]) process.stdout.write(`${key}: ${proof[key]}\n`);
  process.stdout.write(`artifact: ${ARTIFACT}\n`);
} catch (error) {
  process.stderr.write(`${error.message}\n`);
  process.exitCode = 2;
}
