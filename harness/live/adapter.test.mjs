import assert from 'node:assert/strict';
import os from 'node:os';
import { access, readFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { runConformance } from '../../core/adapter/conformance.js';
import { BRIDGE_BUILD, SERVER_BUILD, SHELL_BUILD } from '../../device/src/builds.js';
import { readSavedVariations } from '../../device/src/saved-variations-read.mjs';
import { LIVE_VERSION_PATTERN, REPO_ROOT, TEST_SET } from './config.mjs';
import { loadArranger, resetHarnessSet, sendCommand } from './live.mjs';
import { getLivePreflight } from './preflight.mjs';
import { RealLiveAdapter } from './real-live-adapter.mjs';
import {
  assertTimingBudget,
  classifyLiveGateFailure,
  isTimingBudgetFailure,
  recordCheckOutcome,
  recordLiveGateOutcome,
} from './live-gate-outcome.mjs';
import {
  RUNTIME_HANDOFF,
  requestRuntime,
  shutdownShellRuntime,
  waitForHealthyRuntime,
  waitForRuntimeHandoff,
} from './shell-runtime.mjs';
import { STAGING_MODES, stageAuthorized } from './staging.mjs';

const TEST_DEVICE = path.join(REPO_ROOT, 'device', 'build', 'Arranger-test.amxd');
const TEST_BUNDLE = path.join(REPO_ROOT, 'device', 'build', 'arranger.test.bundle.mjs');
const PRODUCTION_BUNDLE = path.join(REPO_ROOT, 'device', 'build', 'arranger.bundle.mjs');
const TEMPO_EPSILON = 1e-5;
const FIXED_CASES = [
  { tempo: 118, sigNum: 4, sigDen: 4 },
  { tempo: 130, sigNum: 4, sigDen: 4 },
  { tempo: 97.3, sigNum: 4, sigDen: 4 },
  { tempo: 118, sigNum: 7, sigDen: 8 },
];

function beatsIntoBar(beats, barBeats) {
  return ((beats % barBeats) + barBeats) % barBeats;
}

// How far from a bar line a boundary-aligned event may be OBSERVED.
//
// These checks sample the transport after a poll loop notices a state change,
// so they measure detection latency, not Live's alignment. Measured bridge
// round-trips are small (harness/out/f0-bridge-rtt.json: transportRead p99
// 7.4ms, slotRead p99 6.8ms) and the poll cadence is 30ms, so a nominal worst
// case is ~45ms — but under gate load the poll loop stalls well past that, and
// a 0.25-beat budget is only 115ms at 130 BPM. On 2026-09-02 two consecutive
// release gates failed here, at two different call sites, while a standalone
// run on a quiet machine passed.
//
// 0.25 was never a measured threshold, just a value that held on an idle
// machine. The failure mode worth catching is a landing a whole BAR late
// (4 beats), so 0.5 keeps an 8x margin while surviving a starved poll.
// F10 added that stamp (spike-v8 witnessSlotStop); this budget now applies
// only to the polled observations that remain.
const BOUNDARY_TOLERANCE_BEATS = 0.5;
// How far from a bar line the BRIDGE may witness a bar-quantized stop. The
// witness is a Live property observer (is_playing) inside Max stamping
// current_song_time, so the harness poll loop, the HTTP hop, and this
// process's scheduling are out of the measurement. What remains is Live's
// own notification latency, which the 2026-09-02 stalls also hit, so the
// proof is still wrapped in the stall-aware retry. 0.25 beats is 125ms at
// 120 BPM: an order of magnitude above idle observer latency and a
// sixteenth of the whole-bar failure this exists to catch.
const STOP_WITNESS_TOLERANCE_BEATS = 0.25;

function assertOnBoundary(beats, barBeats, tempo, label) {
  const distance = distanceFromBoundary(beats, barBeats);
  assertTimingBudget(
    distance < BOUNDARY_TOLERANCE_BEATS,
    `${label}: observed ${distance.toFixed(3)} beats from the bar line at `
    + `${tempo} BPM (${(distance * 60_000 / tempo).toFixed(0)}ms), budget `
    + `${BOUNDARY_TOLERANCE_BEATS}. A value near ${barBeats} means the event `
    + 'landed a whole bar late; a value just over budget more likely means the '
    + 'poll loop stalled under load.',
  );
  return distance;
}

function distanceFromBoundary(beats, barBeats) {
  const position = beatsIntoBar(beats, barBeats);
  return Math.min(position, barBeats - position);
}

async function assertHarnessDevice() {
  try {
    const bytes = await readFile(TEST_DEVICE);
    for (const marker of [SHELL_BUILD, SERVER_BUILD, BRIDGE_BUILD, '/cmd']) {
      assert.equal(
        bytes.includes(Buffer.from(marker)),
        true,
        `harness device is missing ${marker}`,
      );
    }
  } catch (error) {
    if (error?.code === 'ENOENT') {
      throw new Error(
        'BLOCKED: Live-connected Max must freeze device/build/Arranger-test-freeze.maxpat as device/build/Arranger-test.amxd',
      );
    }
    throw error;
  }
}

async function independentDump() {
  const dump = await sendCommand('dump');
  assert.equal(dump.setPath, TEST_SET);
  // Pin the supported family, not a patch release: hardcoding 12.4.3 left
  // this suite — the ONLY place adapter semantics are pinned against real
  // Live — silently unrunnable from the 12.4.5 upgrade onward.
  assert.match(String(dump.liveVersion), LIVE_VERSION_PATTERN);
  return dump;
}

// Polling proofs read Live through a process the machine may not schedule.
// On 2026-09-02 an internal-SSD saturation (disk image + Time Machine +
// Spotlight, 270-600 MB/s) produced bridge stalls in ~1.07s quanta, up to
// three back-to-back, every couple of minutes (harness/live/rtt-stall-probe.mjs),
// and the same bridge code failed four different assertions in nine gate runs
// while every stop-row phase probe passed. A proof that fails while the
// adapter recorded a stall is evidence about the machine, not about Live:
// retry it, loudly, and let a real regression fail all attempts.
const STALL_RETRY_ATTEMPTS = 3;

async function discardProofTracks(adapter) {
  await adapter.stop().catch(() => {});
  for (const track of await adapter.findTracks().catch(() => [])) {
    if (!track.name.startsWith('ARR-Voice-')) continue;
    await adapter.arm(track.name, false).catch(() => {});
    await adapter.stopTrackNow(track.name).catch(() => {});
    await adapter.deleteTrackByName(track.name).catch(() => {});
  }
}

async function proveWithStallRetry(adapter, label, proof) {
  for (let attempt = 1; ; attempt += 1) {
    const stallsBefore = adapter.stalls.length;
    try {
      return await proof();
    } catch (error) {
      const stalls = adapter.stalls.slice(stallsBefore);
      if (!isTimingBudgetFailure(error) || stalls.length === 0) throw error;
      if (attempt >= STALL_RETRY_ATTEMPTS) {
        throw classifyLiveGateFailure(error, stalls);
      }
      const stallText = stalls.map(({ method, elapsedMs }) => `${method} ${elapsedMs}ms`).join(', ');
      process.stderr.write(
        `WARN adapter.test: ${label} attempt ${attempt} failed while the bridge stalled `
        + `(${stallText}; load average ${os.loadavg().map((n) => n.toFixed(1)).join(' ')}); `
        + `retrying. ${error.message}\n`,
      );
      await discardProofTracks(adapter);
    }
  }
}

async function proveFixedRecording(adapter, fixedCase, sequence) {
  const track = `ARR-Voice-Fixed-${sequence}`;
  const barBeats = fixedCase.sigNum * 4 / fixedCase.sigDen;
  const lengthBeats = barBeats * 4;
  await adapter.stop();
  await adapter.setTimeSignature(fixedCase.sigNum, fixedCase.sigDen);
  await adapter.setTempo(fixedCase.tempo);
  await adapter.setSongTime(0);
  await adapter.createAudioTrack(track);
  assert.equal(await adapter.setMonitor(track, 'off'), 'off');
  assert.equal(await adapter.arm(track, true), true);
  assert.equal(await adapter.play(), true);
  const queued = await adapter.fireSlot(track, 0, {
    recordLengthBeats: lengthBeats,
    quantization: 'bar',
  });
  assert.equal(queued.isTriggered, true);
  await adapter.waitForSlot(track, 0, (slot) => slot.isRecording);
  const started = await adapter.getTransport();
  assertOnBoundary(started.beats, barBeats, fixedCase.tempo, 'fixed recording start');
  const completed = await adapter.waitForSlot(
    track,
    0,
    (slot) => slot.hasClip && !slot.isRecording && slot.isPlaying,
    { timeoutMs: Math.ceil(lengthBeats * 60_000 / fixedCase.tempo) + 8_000 },
  );
  assert.equal(completed.lengthBeats, lengthBeats);

  const witness = await independentDump();
  assert.ok(Math.abs(witness.song.tempo - fixedCase.tempo) <= TEMPO_EPSILON);
  assert.equal(witness.song.signatureNumerator, fixedCase.sigNum);
  assert.equal(witness.song.signatureDenominator, fixedCase.sigDen);
  const observedTrack = witness.song.tracks.find(({ name }) => name === track);
  assert.ok(observedTrack);
  assert.equal(observedTrack.arm, true);
  assert.equal(observedTrack.currentMonitoringState, 2);
  assert.equal(observedTrack.clipSlots[0].hasClip, true);
  assert.ok(observedTrack.available_input_routing_types.some(
    ({ displayName }) => displayName === 'ARR-Tone',
  ));

  assert.deepEqual(await adapter.stopTrackNow(track), { stopped: true, playingSlots: [], clearedLaunch: false, clearedTrigger: false });
  assert.equal(await adapter.arm(track, false), false);
  assert.equal(await adapter.deleteTrackByName(track), true);
  await adapter.stop();
  return { ...fixedCase, lengthBeats };
}

async function proveStopSemantics(adapter) {
  const track = 'ARR-Voice-Stop-Proof';
  const barBeats = 4;
  const tempo = 120;
  await adapter.stop();
  await adapter.setTimeSignature(4, 4);
  await adapter.setTempo(tempo);
  await adapter.setSongTime(0);
  await adapter.createAudioTrack(track);
  await adapter.setMonitor(track, 'off');
  await adapter.arm(track, true);
  await adapter.play();
  await adapter.fireSlot(track, 0, { recordLengthBeats: barBeats, quantization: 'bar' });
  await adapter.waitForSlot(track, 0, (slot) => slot.hasClip && slot.isPlaying);

  // A bar-quantized Stop Button row must not take effect before its boundary,
  // so half a beat later the clip should still be playing.
  //
  // This check failed twice on 2026-09-02 (12:00 and 12:02) on bridge code
  // that passed a full gate at 11:19 and passed 8 more runs afterwards. Two
  // measurements settled what it was and was not:
  //   - harness/live/stop-row-phase-probe.mjs queued 20 stops between 21ms
  //     and 1031ms after a bar line, on fresh recordings and relaunches; every
  //     one stayed playing at +0.5 beats and stopped on the next bar line.
  //     Live honours bar quantization at every phase this harness can reach.
  //   - harness/live/rtt-stall-probe.mjs, on the same machine while an
  //     unrelated 1.1 TB rsync ran (load average 5-7), measured transport
  //     reads at p99 8ms but with episodes of three back-to-back ~1.07s
  //     stalls: 3.3s in which this process could not observe Live at all,
  //     while Live's transport kept advancing. 3.3s is 6.6 beats at 120 BPM,
  //     far more than the 3.5 beats between this request and its boundary.
  // So a bare `isPlaying === true` here asserts that the harness process was
  // scheduled promptly, not that Live honoured the row. Live stamps every
  // queued stop with the beat it was requested at (queued.requestedAtBeat),
  // which makes the scheduled boundary exact regardless of how late this
  // process observed anything. Decide from that stamp which state is correct.
  const queued = await adapter.queueStopTrack(track, 1, { quantization: 'bar' });
  assert.equal(queued.isTriggered, true);
  assert.ok(Number.isFinite(queued.requestedAtBeat), 'queued stop carries no requestedAtBeat stamp');
  const scheduledBoundaryBeat = queued.requestedAtBeat
    + (barBeats - beatsIntoBar(queued.requestedAtBeat, barBeats));
  // F10: arm the bridge-side witness now, before any waiting, so the stop is
  // stamped by Live's own observer rather than by whichever poll noticed it.
  const stopWitness = adapter.witnessSlotStop(track, 0, { timeoutMs: 8_000 });
  await adapter.waitForBeats(0.5);
  // The slot read is bracketed by two transport reads because a stall can
  // land between them: the first release-refresh with this check saw the
  // slot playing, then read the transport 0.76 beats past the boundary, and
  // wrongly concluded the row had not fired. The slot state is only known to
  // belong somewhere inside [before, after].
  const midWaitBefore = await adapter.getTransport();
  const midWait = await adapter.getSlot(track, 0);
  const midWaitAfter = await adapter.getTransport();
  const midWaitDetail = `Stop requested at beat ${queued.requestedAtBeat.toFixed(3)}, boundary at `
    + `${scheduledBoundaryBeat.toFixed(3)}, slot read between beats ${midWaitBefore.beats.toFixed(3)} `
    + `and ${midWaitAfter.beats.toFixed(3)} (${(midWaitAfter.beats - queued.requestedAtBeat).toFixed(3)} `
    + `beats after the request for a 0.5-beat wait). Slot: ${JSON.stringify(midWait)}.`;
  if (scheduledBoundaryBeat - midWaitAfter.beats > BOUNDARY_TOLERANCE_BEATS) {
    assert.equal(
      midWait.isPlaying,
      true,
      `a bar-quantized Stop Button row took effect before its boundary. ${midWaitDetail}`,
    );
  } else if (midWaitBefore.beats - scheduledBoundaryBeat > BOUNDARY_TOLERANCE_BEATS) {
    // The harness stalled across the boundary. The half-beat check is void,
    // but the row's contract can still be asserted: by now it must have fired.
    process.stderr.write(
      `WARN adapter.test: poll loop stalled across the scheduled stop boundary; ${midWaitDetail}\n`,
    );
    assert.equal(
      midWait.isPlaying,
      false,
      `a bar-quantized Stop Button row did not fire at its boundary. ${midWaitDetail}`,
    );
  }
  // T2: the within-tolerance branch asserts nothing, so it is an outcome the
  // gate counts (harness/out/check-outcomes.json), and three in a row fail it.
  const midWaitOutcome = scheduledBoundaryBeat - midWaitAfter.beats > BOUNDARY_TOLERANCE_BEATS
    ? 'before-boundary'
    : midWaitBefore.beats - scheduledBoundaryBeat > BOUNDARY_TOLERANCE_BEATS ? 'after-boundary' : 'inconclusive';
  const midWaitRecord = await recordCheckOutcome('stop.midWait', midWaitOutcome);
  assert.equal(
    midWaitRecord.exhausted,
    false,
    `the mid-wait check landed inconclusive ${midWaitRecord.consecutiveInconclusive} runs in a row: `
    + `it has stopped being evidence. ${midWaitDetail}`,
  );
  // The poll keeps running beside the witness: it is what records stalls for
  // the retry wrapper, and its lag behind the witness is reported below.
  const [witnessed] = await Promise.all([
    stopWitness,
    adapter.waitForSlot(track, 0, (slot) => !slot.isPlaying),
  ]);
  const scheduledAt = await adapter.getTransport();
  assert.ok(
    scheduledAt.beats >= scheduledBoundaryBeat - BOUNDARY_TOLERANCE_BEATS,
    `the Stop Button row fired early: clip found stopped at beat ${scheduledAt.beats.toFixed(3)}, `
    + `boundary was ${scheduledBoundaryBeat.toFixed(3)}`,
  );
  assertOnBoundary(scheduledAt.beats, barBeats, tempo, 'scheduled Stop Button row');
  assert.equal(
    witnessed.alreadyStopped,
    false,
    `the bridge witness was armed after the clip had already stopped: ${JSON.stringify(witnessed)}`,
  );
  assert.ok(
    Number.isFinite(witnessed.stoppedAtBeat),
    `the bridge witness carries no stoppedAtBeat stamp: ${JSON.stringify(witnessed)}`,
  );
  const witnessDetail = `witnessed at beat ${witnessed.stoppedAtBeat.toFixed(3)} after `
    + `${witnessed.waitedMs}ms in the bridge; boundary ${scheduledBoundaryBeat.toFixed(3)}; `
    + `poll loop saw it at ${scheduledAt.beats.toFixed(3)}`;
  assert.ok(
    witnessed.stoppedAtBeat >= scheduledBoundaryBeat - STOP_WITNESS_TOLERANCE_BEATS,
    `the bridge witnessed the Stop Button row firing early: ${witnessDetail}`,
  );
  const witnessBoundaryDistance = distanceFromBoundary(witnessed.stoppedAtBeat, barBeats);
  assertTimingBudget(
    witnessBoundaryDistance < STOP_WITNESS_TOLERANCE_BEATS,
    `the bridge witnessed the scheduled stop ${witnessBoundaryDistance.toFixed(3)} beats `
    + `(${(witnessBoundaryDistance * 60_000 / tempo).toFixed(0)}ms) from a bar line, budget `
    + `${STOP_WITNESS_TOLERANCE_BEATS}. A value near ${barBeats} means Live fired a bar late; `
    + `a value just over budget means Live's notification was late (main-thread stall). ${witnessDetail}`,
  );
  const witnessLagBeats = scheduledAt.beats - witnessed.stoppedAtBeat;

  await adapter.fireSlot(track, 0, { quantization: 'bar' });
  await adapter.waitForSlot(track, 0, (slot) => slot.isPlaying);
  // stopTrackNow must be IMMEDIATE, not bar-quantized. The clip above was
  // just relaunched on a bar line, so a quantized stop waits nearly a whole
  // bar here (~4 beats) and this assertion is the thing that catches it.
  //
  // It has already earned its keep once, and been bypassed once: R7 (a9694b0)
  // stripped the unquantized flag from the bridge's stop_all_clips call on
  // 2026-08-26 and Panic silently kept playing for up to a bar until e4d705e
  // restored it. This assertion did not fail during that week only because
  // the suite was dark. Keep it running; it is the cheap rung that makes the
  // ten-song gate unnecessary for this class of defect.
  const beforeImmediate = await adapter.getTransport();
  const immediateStartedAtMs = Date.now();
  assert.deepEqual(await adapter.stopTrackNow(track), { stopped: true, playingSlots: [], clearedLaunch: false, clearedTrigger: false });
  const afterImmediate = await adapter.getTransport();
  const immediateStopMs = Date.now() - immediateStartedAtMs;
  const immediateStopBeats = afterImmediate.beats - beforeImmediate.beats;
  const beatsToBarAtStop = barBeats - beatsIntoBar(beforeImmediate.beats, barBeats);
  assert.ok(
    immediateStopBeats < 0.5,
    `stopTrackNow took ${immediateStopBeats.toFixed(3)} beats (${immediateStopMs}ms); `
    + `${beatsToBarAtStop.toFixed(3)} beats remained to the next bar line, so a value `
    + 'near that means the stop is bar-quantized again — check that the bridge still '
    + "passes Live's unquantized flag: api.call('stop_all_clips', 0)",
  );

  await adapter.arm(track, false);
  await adapter.deleteTrackByName(track);
  await adapter.stop();
  return {
    scheduledBoundaryDistance: distanceFromBoundary(scheduledAt.beats, barBeats),
    witnessBoundaryDistance,
    witnessLagBeats,
    witnessWaitedMs: witnessed.waitedMs,
    witnessStoppedBy: witnessed.stoppedBy,
    witnessObservations: witnessed.observations,
    immediateStopBeats,
    immediateStopMs,
  };
}

test('M8 real adapter conforms and proves fixed recording and stop timing', async () => {
  const preflight = await getLivePreflight(TEST_SET);
  assert.deepEqual(preflight.reasons, []);
  assert.equal(preflight.authorized, true);
  await assertHarnessDevice();
  const productionBundle = await readFile(PRODUCTION_BUNDLE, 'utf8');
  const harnessBundle = await readFile(TEST_BUNDLE, 'utf8');
  assert.doesNotMatch(productionBundle, /['"]\/cmd['"]/u);
  assert.match(harnessBundle, /\/cmd/u);

  let staging;
  let adapter;
  let gateError;
  try {
    staging = await stageAuthorized({
      mode: STAGING_MODES.DEVELOPMENT_TEST,
      expectedSetPath: TEST_SET,
    });
    const startedAt = Date.now();
    await loadArranger(TEST_SET);
    const record = await waitForRuntimeHandoff({ notBeforeUnixMs: startedAt });
    const state = await waitForHealthyRuntime(record, 30_000);
    assert.equal(state.harnessCommands, true);
    assert.equal(state.bridge.values[0], BRIDGE_BUILD);

    const missingAuthorization = await requestRuntime(record, {
      method: 'POST',
      route: '/cmd',
      body: { method: 'getTransport', args: [] },
      authorize: false,
    });
    assert.equal(missingAuthorization.status, 401);
    const wrongAuthorization = await requestRuntime(record, {
      method: 'POST',
      route: '/cmd',
      body: { method: 'getTransport', args: [] },
      token: '0'.repeat(64),
    });
    assert.equal(wrongAuthorization.status, 401);

    adapter = new RealLiveAdapter(record);
    await adapter.command('createAudioTrack', 'ARR-Tone');
    assert.equal(await adapter.setMonitor('ARR-Tone', 'off'), 'off');

    assert.equal(await adapter.setTempo(118), 118);
    assert.equal((await independentDump()).song.tempo, 118);
    assert.equal(await adapter.setTempo(132), 132);
    assert.equal((await independentDump()).song.tempo, 132);
    assert.equal(await adapter.setTempo(118), 118);
    await adapter.setTimeSignature(4, 4);
    await adapter.setSongTime(0);

    const conformance = await runConformance(adapter, {
      advanceBeats: (beats) => adapter.waitForBeats(beats),
      audioTrack: 'ARR-Voice-Conformance',
      midiTrack: 'ARR-MIDI-Conformance',
      parameterTarget: 'ARR-Voice-Conformance/Volume',
      deviceTarget: 'ARR-Control/Arranger/Device On',
      // The canonical Set permanently carries non-ARR tracks (four at M8). M8 wrote
      // this expectation when the bridge's findTracks filtered to ARR-
      // names; M9 (863ae57) removed that filter, so findTracks returns
      // every track and the two-name expectation became unsatisfiable.
      // Do not 'fix' this by restoring the filter — shell-contract.test.mjs
      // forbids it. Verify the Set's tracks without Live:
      //   gunzip -c harness/test-show/test-show.als \
      //     | rg -o 'EffectiveName Value="[^"]*"' | sort -u
      expectedRemainingTracks: [
        '1-MIDI',
        // 2026-09-09 (S2b gate): Live's default `2-MIDI` became `Rack Host`,
        // a non-ARR MIDI track carrying an empty Instrument Rack with chains
        // `Keys` and `Pad`, read by the chain-enumeration assertion.
        'Rack Host',
        '3-Audio',
        '4-Audio',
        // 2026-09-09: the folded group and its member (PF5's unfold evidence).
        'Folded',
        'Folded Member',
        // K1 (2026-09-15): a Live-saved copy of the Drum Machine Selector Kit,
        // whose nine macro variations the variations block recalls.
        'Kit Host',
        'ARR-Control',
        'ARR-Tone',
      ],
      monitorState: 'off',
      stopWitnessToleranceBeats: STOP_WITNESS_TOLERANCE_BEATS,
      // K3: the bridge reads the open Set's path; the saved names come from it.
      expectedSetFilePath: TEST_SET,
    });
    assert.equal(conformance.fixedRecordingBeats, 4);
    // PFR housekeeping (2026-09-09): the canonical Set carries one folded group
    // track, `Folded`, holding the non-ARR audio track `Folded Member`, so
    // PF5's unfold is exercised on real Live every semantics run. T2: the
    // suite inserts a disposable ARR- member into it, so the select refusal
    // and the post-unfold select run on Live too; no skip is evidence.
    assert.deepEqual(conformance.foldedGroups, {
      groups: ['Folded'], unfolded: ['Folded'], memberSelect: 'exercised', memberSource: 'inserted',
    });
    process.stderr.write(`INFO adapter.test: folded groups ${JSON.stringify(conformance.foldedGroups)}; queued launch ${JSON.stringify(conformance.queuedLaunch)}\n`);
    // Series CY3: the Set-wide stop's evidence - the boot hypothesis is both
    // cases idle within 0.25 beat; the wall times are the ledger's numbers.
    process.stderr.write(`INFO adapter.test: set-wide stop ${JSON.stringify(conformance.setWideStop)}\n`);
    // S2b / S2R walk fix: the Rack evidence the capabilities row is written
    // from — each `Rack Host` chain selected by mute and read back, the
    // selector parked at 0, both chains restored, a missing name refused.
    const { kitChains, ...instrumentRack } = conformance.rack;
    assert.deepEqual(instrumentRack, {
      hostChains: ['Keys', 'Pad'], padMuted: [true, false], keysMuted: [false, true], selector: 0, chainMissing: true,
      chainInserted: { chains: ['Grown'], devices: ['Operator'] },
    });
    // 2026-09-20: the chain walk takes a Drum Rack too. 2026-09-25: `Kit Host`,
    // a real Selector Kit with every pad on its own note, reads as a kit with
    // no chains to choose — the finding is that Live's DrumChain.in_note reads
    // as a note number, which the kit rule stands on.
    assert.deepEqual(kitChains, { className: 'DrumGroupDevice', kit: true, count: 0 });
    process.stderr.write(`INFO adapter.test: rack ${JSON.stringify(conformance.rack)}\n`);
    process.stderr.write(`INFO adapter.test: variations ${JSON.stringify(conformance.variations)}\n`);
    // K3: the path the bridge reported is the Set on Live's disk, and the saved
    // Set it names holds the kit's nine variation names.
    const savedKit = (await readSavedVariations(conformance.variations.setFilePath, ['Kit Host'])).get('Kit Host');
    assert.deepEqual(savedKit?.variations.map(({ name }) => name), ['909', '808', '707', '606', '505', 'C78', 'DMX', 'LD', 'ER']);
    process.stderr.write(`INFO adapter.test: saved Kit Host ${JSON.stringify({ mappedMacros: savedKit.mappedMacros.length, names: savedKit.variations.map(({ name }) => name) })}\n`);
    // S2d: the Set-scale evidence the capabilities row is written from:
    // A Minor Pentatonic written and read back on the Song, an unknown name
    // refused, the Set restored to what it held.
    assert.deepEqual(conformance.scale.readback, { root: 'A', scale: 'Minor Pentatonic' }, JSON.stringify(conformance.scale));
    // T7: Scale mode on after a key write — the machine half of keyFollows.
    assert.equal(conformance.scale.scaleMode, true, JSON.stringify(conformance.scale));
    assert.equal(conformance.scale.nameInvalid, true, JSON.stringify(conformance.scale));
    assert.equal(conformance.scale.restored, true, JSON.stringify(conformance.scale));
    process.stderr.write(`INFO adapter.test: scale ${JSON.stringify(conformance.scale)}\n`);
    // S3c: the automation-target evidence the capabilities rows cite.
    process.stderr.write(`INFO adapter.test: automation ${JSON.stringify(conformance.automation)}\n`);
    // Series TV (TV3): the composite variant build on Live - a recorded MIDI
    // take, four inserted notes, one +7 variant read back with pitch 125
    // dropped, launched bar-quantized; then a forty-note, two-bar build while
    // the audio lane plays, which must not disturb it. The wall time is the
    // ledger's number.
    assert.deepEqual(conformance.transposedVariant, {
      baseNotes: 4, variantNotes: 3, dropped: 1, lengthBeats: 4, playing: true, occupiedRefused: true,
    }, JSON.stringify(conformance.transposedVariant));
    assert.equal(conformance.variantBuildWhilePlaying.laneUndisturbed, true, JSON.stringify(conformance.variantBuildWhilePlaying));
    assert.equal(conformance.variantBuildWhilePlaying.notes, 40);
    process.stderr.write(`INFO adapter.test: transposed variant ${JSON.stringify(conformance.transposedVariant)}; `
      + `build while playing ${JSON.stringify(conformance.variantBuildWhilePlaying)}\n`);

    const fixedRecordings = [];
    for (let index = 0; index < FIXED_CASES.length; index += 1) {
      fixedRecordings.push(await proveWithStallRetry(
        adapter,
        `fixed recording ${index + 1}`,
        () => proveFixedRecording(adapter, FIXED_CASES[index], index + 1),
      ));
    }
    assert.deepEqual(fixedRecordings.map(({ lengthBeats }) => lengthBeats), [16, 16, 16, 14]);
    const stops = await proveWithStallRetry(adapter, 'stop semantics', () => proveStopSemantics(adapter));
    assert.ok(
      stops.scheduledBoundaryDistance < BOUNDARY_TOLERANCE_BEATS,
      `scheduled stop observed ${stops.scheduledBoundaryDistance.toFixed(3)} beats from a bar line`,
    );
    assert.ok(stops.immediateStopBeats < 0.5, `stopTrackNow took ${stops.immediateStopBeats.toFixed(3)} beats`);
    assert.ok(
      stops.witnessBoundaryDistance < STOP_WITNESS_TOLERANCE_BEATS,
      `bridge witnessed the scheduled stop ${stops.witnessBoundaryDistance.toFixed(3)} beats from a bar line`,
    );
    process.stderr.write(
      `INFO adapter.test: bridge witnessed the scheduled stop ${stops.witnessBoundaryDistance.toFixed(3)} beats `
      + `from the bar line (${stops.witnessWaitedMs}ms in the bridge); the poll loop observed it `
      + `${stops.witnessLagBeats.toFixed(3)} beats later; notified by ${stops.witnessStoppedBy}; observations `
      + `${JSON.stringify(stops.witnessObservations)}\n`,
    );
    if (adapter.stalls.length) {
      process.stderr.write(
        `WARN adapter.test: ${adapter.stalls.length} bridge request(s) exceeded the stall threshold `
        + `during this run: ${adapter.stalls.map(({ method, elapsedMs }) => `${method} ${elapsedMs}ms`).join(', ')}\n`,
      );
    }
  } catch (error) {
    gateError = error;
    throw error;
  } finally {
    try {
      if (adapter) {
        await adapter.stop().catch(() => {});
        for (const track of await adapter.findTracks().catch(() => [])) {
          if (track.name.startsWith('ARR-') && track.name !== 'ARR-Control') {
            await adapter.arm(track.name, false).catch(() => {});
            await adapter.stopTrackNow(track.name).catch(() => {});
            await adapter.deleteTrackByName(track.name).catch(() => {});
          }
        }
      }
      try {
        await access(RUNTIME_HANDOFF);
        await shutdownShellRuntime();
      } catch (error) {
        if (error?.code !== 'ENOENT') throw error;
      }
      await resetHarnessSet(TEST_SET);
      await staging?.restoreProduction();
    } catch (error) {
      // A cleanup/read-back failure is semantic and must supersede any timing
      // marker prepared by the proof body.
      gateError = null;
      throw error;
    }
    if (gateError) {
      await recordLiveGateOutcome(gateError).catch((outcomeError) => {
        gateError.message += `; inconclusive outcome record failed: ${outcomeError.message}`;
      });
    }
  }
});
