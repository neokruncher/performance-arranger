// Characterise stopTrackNow against real Live.
//
// Why: the ten-song gate rejected two F9 changes with the SAME signature —
// `track.stop_readback { expected: negative playing_slot_index, actual: N }`
// — and the real-Live adapter conformance suite fails on a pre-existing
// stopTrackNow assertion too. But the maintainer's smoke shows Panic (which calls
// stopTrackNow on every track, transport rolling) stopping a playing loop
// just fine. So the call is state-dependent, not broken, and nobody has
// characterised WHICH state. Everything written about it so far — including
// the frozen bridge's own comment about queued launch state being committed
// — is untested prose.
//
// Method: four isolated cases, each on its own freshly created track so no
// state leaks between them. A case that throws is DATA, not a failure: every
// outcome is recorded and the probe always reaches cleanup.
//
// usage: node harness/live/stop-track-now-probe.mjs
//   Requires stopped Live and an unlocked screen. Boots the canonical
//   harness Set, probes, deletes its own tracks, quits Live natively.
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

const ARTIFACT = path.join(REPO_ROOT, 'harness', 'out', 'stop-track-now-probe.json');
const SOURCE_TRACK = 'ARR-Tone';
const TEMPO = 118;
const BAR_BEATS = 4;
const repeatArgument = Number(process.argv.find((a) => a.startsWith('--repeat='))?.split('=')[1]);
const repeats = Number.isInteger(repeatArgument) && repeatArgument > 0 ? repeatArgument : 1;
const mode = process.argv.find((a) => a.startsWith('--mode='))?.split('=')[1] ?? 'cases';

/** Capture the outcome of a stopTrackNow call without letting it end the run. */
async function attemptStop(adapter, track) {
  const startedAt = Date.now();
  try {
    const result = await adapter.stopTrackNow(track);
    return { converged: true, elapsedMs: Date.now() - startedAt, result };
  } catch (error) {
    return {
      converged: false,
      elapsedMs: Date.now() - startedAt,
      code: error?.code ?? 'unknown',
      details: error?.details ?? null,
    };
  }
}

async function slotState(adapter, track, slot) {
  try {
    const { isPlaying, isRecording, isTriggered, hasClip } = await adapter.getSlot(track, slot);
    return { isPlaying, isRecording, isTriggered, hasClip };
  } catch (error) {
    return { error: error?.code ?? 'unknown' };
  }
}

/**
 * Give the track a clip and leave it PLAYING: a fixed-length record, which
 * Live relaunches into playback the instant its length elapses.
 */
async function recordAndRelaunch(adapter, track) {
  await adapter.createAudioTrack(track);
  await adapter.setMonitor(track, 'off');
  await adapter.arm(track, true);
  await adapter.fireSlot(track, 0, { recordLengthBeats: BAR_BEATS, quantization: 'bar' });
  await adapter.waitForBeats(BAR_BEATS);   // launch boundary -> recording
  await adapter.waitForBeats(BAR_BEATS);   // length elapses -> Live relaunches it
}

const CASES = [
  {
    id: 'plain-playing',
    question: 'Does an immediate stop converge on a settled, plainly playing clip?',
    async arrange(adapter, track) {
      await recordAndRelaunch(adapter, track);
      await adapter.waitForBeats(BAR_BEATS); // let the relaunch settle
    },
  },
  {
    id: 'just-relaunched',
    question: 'Does it converge the instant Live relaunches a finished fixed-length record? (the ARR-Print shape)',
    async arrange(adapter, track) {
      await recordAndRelaunch(adapter, track);
      // no settle — stop immediately
    },
  },
  {
    id: 'after-stop-row',
    question: 'Does it converge on a clip re-fired after a Stop Button row was used? (the conformance:96 shape)',
    async arrange(adapter, track) {
      await recordAndRelaunch(adapter, track);
      await adapter.waitForBeats(BAR_BEATS);
      await adapter.queueStopTrack(track, 1, { quantization: 'bar' });
      await adapter.waitForBeats(BAR_BEATS); // stop row resolves
      await adapter.fireSlot(track, 0, { quantization: 'bar' });
      await adapter.waitForBeats(BAR_BEATS); // playing again
    },
  },
  {
    id: 'pending-launch',
    question: 'Does it converge while a bar-quantized launch is still committing? (the bridge comment\'s claim)',
    async arrange(adapter, track) {
      await recordAndRelaunch(adapter, track);
      await adapter.waitForBeats(BAR_BEATS);
      await adapter.fireSlot(track, 0, { quantization: 'bar' }); // queued, NOT yet fired
      // stop immediately, while the trigger is in flight
    },
  },
];

/**
 * Does the stop wait for the next bar?
 *
 * Every case above behaved identically — 12/12 first attempts timed out at
 * the bridge's 1s budget, 12/12 retries converged — so the delay is not
 * about track state. Total time to stop lands near 1.7-1.9s, and a bar at
 * 118 BPM is 2.03s. If Live is applying `stop_all_clips` QUANTIZED, the wait
 * should track the distance to the next bar line: stop just before a
 * boundary and it should be quick, stop just after and it should take
 * almost a whole bar. A flat wait means something else entirely.
 */
async function probePhase(adapter) {
  const track = 'ARR-Probe-Phase';
  const msPerBeat = 60_000 / TEMPO;
  const samples = [];
  await recordAndRelaunch(adapter, track);
  for (const phase of [0.1, 1, 2, 3, 3.8]) {
    // Park the transport at `phase` beats into a bar, then stop.
    const transport = await adapter.getTransport();
    const currentPhase = transport.beats % BAR_BEATS;
    let delta = phase - currentPhase;
    while (delta < 0.05) delta += BAR_BEATS;
    await adapter.waitForBeats(delta);
    const at = await adapter.getTransport();
    const observedPhase = at.beats % BAR_BEATS;
    const beatsToBar = BAR_BEATS - observedPhase;

    let total = 0;
    let converged = false;
    for (let attempt = 0; attempt < 6 && !converged; attempt += 1) {
      const outcome = await attemptStop(adapter, track);
      total += outcome.elapsedMs;
      converged = outcome.converged;
    }
    samples.push({
      requestedPhase: phase,
      observedPhase: Number(observedPhase.toFixed(3)),
      beatsToBar: Number(beatsToBar.toFixed(3)),
      predictedMsIfQuantized: Math.round(beatsToBar * msPerBeat),
      totalElapsedMs: total,
      converged,
    });
    // Re-arm for the next sample.
    await adapter.fireSlot(track, 0, { quantization: 'bar' });
    await adapter.waitForBeats(BAR_BEATS);
  }
  await adapter.deleteTrackByName(track).catch(() => {});
  return samples;
}

async function probe(adapter, repeats) {
  const cases = [];
  let trackIndex = 0;
  for (const testCase of CASES) {
    for (let round = 1; round <= repeats; round += 1) {
      trackIndex += 1;
      const track = `ARR-Probe-${trackIndex}`;
      const record = { id: testCase.id, round, question: testCase.question, track };
      try {
        await testCase.arrange(adapter, track);
        record.before = await slotState(adapter, track, 0);
        record.stop = await attemptStop(adapter, track);
        // A failed stop leaves the clip playing. Does a REPEAT of the same
        // call converge (the 1s budget is simply too short), or does the
        // track refuse to stop at all (a genuine state)?
        record.retries = [];
        for (let attempt = 0; attempt < 3 && !record.stop.converged; attempt += 1) {
          const retry = await attemptStop(adapter, track);
          record.retries.push(retry);
          if (retry.converged) break;
        }
        // Last resort: does the mechanism that DOES work — a reserved Stop
        // Button row, bar-quantized — stop a track the immediate stop cannot?
        if (!record.stop.converged && !record.retries.some(({ converged }) => converged)) {
          try {
            await adapter.queueStopTrack(track, 1, { quantization: 'bar' });
            await adapter.waitForBeats(BAR_BEATS);
            record.stopRowRescue = await slotState(adapter, track, 0);
          } catch (error) {
            record.stopRowRescue = { error: error?.code ?? 'unknown' };
          }
        }
        record.after = await slotState(adapter, track, 0);
      } catch (error) {
        record.arrangeFailed = { code: error?.code ?? 'unknown', message: error?.message };
      }
      cases.push(record);
      try {
        await adapter.deleteTrackByName(track);
      } catch (error) {
        record.cleanupFailed = error?.code ?? 'unknown';
      }
    }
  }
  return cases;
}

async function run() {
  await assertScreenUnlocked('the stopTrackNow probe');
  if (await liveIsRunning()) throw new Error('BLOCKED: the probe requires stopped Live');

  const proof = { schemaVersion: 1, recordedAtIso: new Date().toISOString(), tempo: TEMPO };
  const launched = await launchCanonicalTestSet();
  proof.observerBuild = launched.heartbeatBuild;
  let staging;
  try {
    // MUST be restored: staging swaps the TEST device into the maintainer's User
    // Library, and leaving it there blocks every later staging call
    // ("device staging bytes do not match production") and would hand a live
    // performance the harness build. The first run of this probe did exactly
    // that. Captured here and restored in the finally below.
    staging = await stageAuthorized({
      mode: STAGING_MODES.DEVELOPMENT_TEST,
      expectedSetPath: TEST_SET,
    });
    const startedAt = Date.now();
    await loadArranger(TEST_SET);
    const handoff = await waitForRuntimeHandoff({ notBeforeUnixMs: startedAt });
    const state = await waitForHealthyRuntime(handoff, 30_000);
    if (state.harnessCommands !== true) {
      throw new Error('BLOCKED: the probe needs the harness runtime (/cmd)');
    }
    proof.liveVersion = state.liveVersion ?? null;

    const adapter = new RealLiveAdapter(handoff, { source: SOURCE_TRACK });
    await adapter.command('createAudioTrack', SOURCE_TRACK);
    await adapter.setMonitor(SOURCE_TRACK, 'off');
    await adapter.setTempo(TEMPO);
    await adapter.setTimeSignature(4, 4);
    await adapter.setSongTime(0);
    await adapter.play();

    if (mode === 'phase') {
      proof.mode = 'phase';
      proof.phaseSamples = await probePhase(adapter);
    } else {
      proof.repeats = repeats;
      proof.cases = await probe(adapter, repeats);
    }

    await adapter.stop();
    try {
      await adapter.deleteTrackByName(SOURCE_TRACK);
    } catch {
      // cleanup is best effort; the guarded quit discards the Set anyway
    }
  } finally {
    await shutdownShellRuntime().catch(() => {});
    // The guarded quit refuses a dirty harness surface ("reset disposable
    // Arranger tracks before quitting"), so hand it a clean Set the way
    // release-refresh does. Without this the probe leaves Live running.
    await resetHarnessSet(TEST_SET).catch((error) => {
      proof.resetFailed = error?.message;
    });
    await quitVerifiedLive({
      expectedLoadedBuild: launched.heartbeatBuild,
      expectedSetPath: TEST_SET,
    }).catch((error) => {
      proof.quitFailed = error?.message;
    });
    await staging?.restoreProduction().catch((error) => {
      proof.restoreStagingFailed = error?.message;
    });
  }

  await writeFile(ARTIFACT, `${JSON.stringify(proof, null, 2)}\n`, 'utf8');
  return proof;
}

try {
  const proof = await run();
  for (const sample of proof.phaseSamples ?? []) {
    process.stdout.write(
      `phase ${String(sample.observedPhase).padEnd(6)} beatsToBar ${String(sample.beatsToBar).padEnd(6)}`
      + ` predicted-if-quantized ${String(sample.predictedMsIfQuantized).padStart(5)}ms`
      + `  actual ${String(sample.totalElapsedMs).padStart(5)}ms${sample.converged ? '' : ' (NEVER CONVERGED)'}\n`,
    );
  }
  for (const item of proof.cases ?? []) {
    if (item.arrangeFailed) {
      process.stdout.write(`${item.id.padEnd(18)} r${item.round} ARRANGE FAILED (${item.arrangeFailed.code})\n`);
      continue;
    }
    const retries = (item.retries ?? [])
      .map((retry) => (retry.converged ? `retry ${retry.elapsedMs}ms OK` : `retry ${retry.elapsedMs}ms fail`))
      .join(', ');
    const rescue = item.stopRowRescue
      ? ` | stop-row rescue: ${item.stopRowRescue.isPlaying === false ? 'STOPPED' : JSON.stringify(item.stopRowRescue)}`
      : '';
    const verdict = item.stop.converged
      ? `converged in ${item.stop.elapsedMs}ms`
      : `TIMED OUT ${item.stop.elapsedMs}ms (actual=${item.stop.details?.actual})${retries ? ` | ${retries}` : ''}${rescue}`;
    process.stdout.write(`${item.id.padEnd(18)} r${item.round} ${verdict}\n`);
  }
  process.stdout.write(`\nartifact: ${ARTIFACT}\n`);
} catch (error) {
  process.stderr.write(`${error.message}\n`);
  process.exitCode = 2;
}
