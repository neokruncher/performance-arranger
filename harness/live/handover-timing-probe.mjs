// KR handover timing (2026-09-15): how late do input-routing and selection
// changes land on Live, through the Max bridge and from a Remote Script?
//
// Hypothesis. On the harness Set, transport running at 120 BPM, two ARR- MIDI
// tracks. The harness Remote Script (`handover_timing`) stamps every change
// Live reports on their input routing and on the selected track, and logs its
// own display ticks. Three passes, 60 alternating changes each (one sequence), one a second:
//   bridge-quiet  Node -> Max -> Live `setInputGate` / `selectTrack`, nothing
//                 else talking to the bridge;
//   bridge-busy   the same while a loop reads transport and a slot through the
//                 bridge every 30 ms, as the runtime's ticks do;
//   script        the Remote Script, given the target beats in advance, acts
//                 at the last display tick before each.
// Bridge changes land a quarter second or so after sending (S3R's ~0.25 s),
// later and wider when busy; script changes land within one display tick of
// their beats. Nothing offline answers either number.
//
// usage: node harness/live/handover-timing-probe.mjs
//   Requires stopped Live and an unlocked screen. Writes
//   harness/out/handover-timing-probe.json (summaries and the raw logs).
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import {
  HANDOVER_TRACKS, alternatingChanges, landingsForBridge, landingsForScript, summarize, tickIntervals,
} from '../../tools/handover-timing-checks.mjs';
import { REPO_ROOT, TEST_SET } from './config.mjs';
import { launchCanonicalTestSet } from './launch-test-set.mjs';
import { ensureLiveReady, loadArranger, releaseArrangerAndReset } from './live.mjs';
import { sendObserverCommand } from './observer-command.mjs';
import { assertScreenUnlocked, liveIsRunning } from './process.mjs';
import { quitVerifiedLive } from './quit-live.mjs';
import { RealLiveAdapter } from './real-live-adapter.mjs';
import { waitForHealthyRuntime, waitForRuntimeHandoff } from './shell-runtime.mjs';
import { STAGING_MODES, stageAuthorized } from './staging.mjs';

const OUT = path.join(REPO_ROOT, 'harness', 'out');
export const ARTIFACT = path.join(OUT, 'handover-timing-probe.json');
const TEMPO = 120;
const CHANGES_PER_PASS = 60;
const SPACING_MS = 1_000;
const SETTLE_MS = 3_000;
const BUSY_POLL_MS = 30;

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

async function bridgePass(adapter, prefix, startUnixMs, offset) {
  const sent = [];
  for (const [index, change] of alternatingChanges({ count: CHANGES_PER_PASS, prefix, offset }).entries()) {
    const due = startUnixMs + index * SPACING_MS;
    if (due > Date.now()) await delay(due - Date.now());
    const sentUnixMs = Date.now();
    let error = null;
    try {
      if (change.kind === 'input') {
        await adapter.setInputGate(change.track, {
          enabled: change.value === 'All Ins', captureInputRouting: 'All Ins', idleInputRouting: 'No Input',
        });
      } else {
        await adapter.selectTrack(change.track);
      }
    } catch (failure) {
      error = failure?.code ?? failure?.message ?? String(failure);
    }
    sent.push({ ...change, sentUnixMs, returnedUnixMs: Date.now(), error });
  }
  return sent;
}

async function measure() {
  let adapter;
  let staging;
  const evidence = { host: os.hostname(), tempo: TEMPO };
  try {
    staging = await stageWhenLiveSettles();
    const loadedAt = Date.now();
    await loadArranger(TEST_SET);
    const record = await waitForRuntimeHandoff({ notBeforeUnixMs: loadedAt });
    await waitForHealthyRuntime(record, 30_000);
    adapter = new RealLiveAdapter(record);
    await adapter.stop();
    await adapter.setSongTime(0);
    await adapter.setTempo(TEMPO);
    for (const track of HANDOVER_TRACKS) {
      await adapter.createMidiTrack(track);
      await adapter.setInputGate(track, { enabled: false, idleInputRouting: 'No Input' });
    }
    await adapter.selectTrack(HANDOVER_TRACKS[0]);
    await adapter.play();
    await delay(1_000);

    const anchor = { unixMs: Date.now(), beats: (await adapter.getTransport()).beats };
    const quietStart = anchor.unixMs + SETTLE_MS;
    const busyStart = quietStart + CHANGES_PER_PASS * SPACING_MS + SETTLE_MS;
    const scriptStart = busyStart + CHANGES_PER_PASS * SPACING_MS + SETTLE_MS;
    const beatAt = (unixMs) => anchor.beats + ((unixMs - anchor.unixMs) / 1000) * (TEMPO / 60);
    const schedule = alternatingChanges({
      count: CHANGES_PER_PASS, prefix: 'script', startBeat: Math.ceil(beatAt(scriptStart)), spacingBeats: 2, offset: 2 * CHANGES_PER_PASS,
    });
    const durationMs = scriptStart + CHANGES_PER_PASS * SPACING_MS + SETTLE_MS - Date.now();
    const stopwatch = sendObserverCommand('handover_timing', {
      tracks: [...HANDOVER_TRACKS], durationMs, predict: true, schedule,
    }, TEST_SET, { resultTimeoutMs: durationMs + 60_000 });

    const quiet = await bridgePass(adapter, 'bridge-quiet', quietStart, 0);
    let busy = true;
    let busyReads = 0;
    const hammer = (async () => {
      while (busy) {
        await Promise.all([adapter.getTransport(), adapter.getSlot(HANDOVER_TRACKS[1], 0)]);
        busyReads += 1;
        await delay(BUSY_POLL_MS);
      }
    })();
    let loud;
    try {
      loud = await bridgePass(adapter, 'bridge-busy', busyStart, CHANGES_PER_PASS);
    } finally {
      busy = false;
      await hammer;
    }
    evidence.busyReads = busyReads;
    const observed = await stopwatch;
    return { quiet, busy: loud, schedule, observed, evidence };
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

const pick = (landings, kind, field) => landings.filter((landing) => landing.kind === kind).map((landing) => landing[field]);

export async function runHandoverTimingProbe() {
  await assertScreenUnlocked('the handover timing probe');
  if (await liveIsRunning()) throw new Error('BLOCKED: the handover timing probe requires stopped Live');
  const launched = await launchCanonicalTestSet();
  let result;
  try {
    result = await measure();
  } finally {
    await quitVerifiedLive({ expectedLoadedBuild: launched.heartbeatBuild, expectedSetPath: TEST_SET });
  }
  let summary = null;
  if (!result.error) {
    const { events, ticks, tempo } = result.observed;
    const quiet = landingsForBridge(result.quiet, events);
    const busy = landingsForBridge(result.busy, events);
    const script = landingsForScript(result.schedule, events, { tempo });
    summary = {
      scriptTickMs: tickIntervals(ticks),
      bridgeQuiet: {
        inputLandedMs: summarize(pick(quiet, 'input', 'landedMs')),
        selectLandedMs: summarize(pick(quiet, 'select', 'landedMs')),
        roundTripMs: summarize(quiet.map(({ roundTripMs }) => roundTripMs)),
      },
      bridgeBusy: {
        inputLandedMs: summarize(pick(busy, 'input', 'landedMs')),
        selectLandedMs: summarize(pick(busy, 'select', 'landedMs')),
        roundTripMs: summarize(busy.map(({ roundTripMs }) => roundTripMs)),
      },
      script: {
        inputOffsetMs: summarize(pick(script, 'input', 'offsetMs')),
        selectOffsetMs: summarize(pick(script, 'select', 'offsetMs')),
      },
      bridgeErrors: [...result.quiet, ...result.busy].filter(({ error }) => error).length,
      unperformed: result.observed.unperformed.length,
      listenerErrors: result.observed.listenerErrors?.length ?? 0,
    };
    assert.ok(summary);
  }
  const artifact = {
    schemaVersion: 1,
    artifact: 'KR-handover-timing-probe',
    producedAt: new Date().toISOString(),
    observerBuild: launched.heartbeatBuild,
    evidence: result.evidence,
    summary,
    raw: result.error ? null : { quiet: result.quiet, busy: result.busy, schedule: result.schedule, observed: result.observed },
    ...(result.error ? { error: result.error } : {}),
  };
  await mkdir(OUT, { recursive: true });
  await writeFile(ARTIFACT, `${JSON.stringify(artifact, null, 2)}\n`);
  return artifact;
}

if (process.argv[1] === new URL(import.meta.url).pathname) {
  try {
    const artifact = await runHandoverTimingProbe();
    process.stdout.write(`${JSON.stringify({ summary: artifact.summary, evidence: artifact.evidence, error: artifact.error ?? null }, null, 2)}\n`);
  } catch (error) {
    process.stderr.write(`${error?.stack ?? error}\n`);
    process.exitCode = 2;
  }
}
