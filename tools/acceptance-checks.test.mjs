import assert from 'node:assert/strict';
import test from 'node:test';
import {
  HUMAN_JUDGED_CHECK_IDS,
  MACHINE_JUDGED_CHECK_IDS,
  SIGNAL_FLOOR,
  judgeAcceptanceChecks,
} from './acceptance-checks.mjs';

const LOUD = 0.41;
const SILENT = 0;

function passingMeasurements(overrides = {}) {
  return {
    preparedMaterial: { assetLanePeak: LOUD },
    audioCapture: { loopLanePeak: LOUD },
    midiCapture: { sourceLanePeak: 0.18 },
    playbackStopToggle: { playingPrintPeak: LOUD, stoppedPrintPeak: 0.0004 },
    automationFade: { samples: [1, 0.72, 0.31, 0], target: 0 },
    panic: {
      mainPrintPeakAfterPanic: SILENT,
      monitoringBefore: 'in',
      monitoringAfter: 'in',
      transportPlayingAfter: true,
    },
    audibleMainRouting: { mainPrintPeak: LOUD },
    // T3: Series 2's ear, printed to Main.
    soundChainAudible: { selectedPrintPeak: 0.24, otherMutedPrintPeak: SILENT },
    railSourceAudible: { baselinePrintPeak: SILENT, openPrintPeak: 0.3, closedPrintPeak: SILENT },
    improvOverlayAudible: { baselinePrintPeak: SILENT, openPrintPeak: 0.3, closedPrintPeak: SILENT },
    // S3c: the join rule, one printed file across a Part boundary.
    joinedBoundaryHolds: { joinedBoundaryDipPeak: 0.298, runningPeak: 0.3 },
    blockEndSilent: { blockEndPeak: 0.0003, runningPeak: 0.3 },
    ...overrides,
  };
}

test('a complete measurement set passes every machine-judged check', () => {
  const { verdicts, failures } = judgeAcceptanceChecks(passingMeasurements());
  assert.deepEqual(failures, []);
  assert.deepEqual(Object.keys(verdicts).sort(), [...MACHINE_JUDGED_CHECK_IDS].sort());
  for (const id of MACHINE_JUDGED_CHECK_IDS) {
    assert.equal(verdicts[id].verdict, 'passed', id);
    assert.ok(verdicts[id].proves.length > 0, `${id} must state what its number licenses`);
  }
});

// The whole point of V8. On 2026-09-07 the Demo groove was silent and the gate
// had nothing to say about it; an hour at the rig produced the verdict instead.
test('a silenced prerecorded Clip fails preparedMaterial instead of passing quietly', () => {
  const { verdicts, failures } = judgeAcceptanceChecks(
    passingMeasurements({ preparedMaterial: { assetLanePeak: 0 } }),
  );
  assert.equal(verdicts.preparedMaterial.verdict, 'failed');
  assert.match(verdicts.preparedMaterial.why, /silence/u);
  assert.equal(failures.length, 1);
  assert.match(failures[0], /^preparedMaterial: /u);
});

test('a peak sitting exactly on the signal floor is silence, not signal', () => {
  const { verdicts } = judgeAcceptanceChecks(
    passingMeasurements({ audibleMainRouting: { mainPrintPeak: SIGNAL_FLOOR } }),
  );
  assert.equal(verdicts.audibleMainRouting.verdict, 'failed');
});

test('a missing measurement fails the check rather than skipping it', () => {
  const measurements = passingMeasurements();
  delete measurements.midiCapture;
  const { verdicts, failures } = judgeAcceptanceChecks(measurements);
  assert.equal(verdicts.midiCapture.verdict, 'failed');
  assert.match(failures[0], /no measurement was recorded/u);
});

test('judging nothing at all fails every machine check', () => {
  const { failures } = judgeAcceptanceChecks(undefined);
  assert.equal(failures.length, MACHINE_JUDGED_CHECK_IDS.length);
});

test('a scheduled Stop that leaves Main sounding fails playbackStopToggle', () => {
  const { verdicts } = judgeAcceptanceChecks(passingMeasurements({
    playbackStopToggle: { playingPrintPeak: LOUD, stoppedPrintPeak: 0.05 },
  }));
  assert.equal(verdicts.playbackStopToggle.verdict, 'failed');
  assert.match(verdicts.playbackStopToggle.why, /stayed above/u);
});

test('a play/stop contrast that never rose fails, even though the stopped half is silent', () => {
  const { verdicts } = judgeAcceptanceChecks(passingMeasurements({
    playbackStopToggle: { playingPrintPeak: 0, stoppedPrintPeak: 0 },
  }));
  assert.equal(verdicts.playbackStopToggle.verdict, 'failed');
  assert.match(verdicts.playbackStopToggle.why, /never rose above/u);
});

test('a fade that jumps between its endpoints is a step, not a ramp', () => {
  const { verdicts } = judgeAcceptanceChecks(passingMeasurements({
    automationFade: { samples: [1, 1, 0], target: 0 },
  }));
  assert.equal(verdicts.automationFade.verdict, 'failed');
  assert.match(verdicts.automationFade.why, /no interior value/u);
});

test('a fade that reverses direction fails', () => {
  const { verdicts } = judgeAcceptanceChecks(passingMeasurements({
    automationFade: { samples: [1, 0.4, 0.7, 0], target: 0 },
  }));
  assert.equal(verdicts.automationFade.verdict, 'failed');
  assert.match(verdicts.automationFade.why, /reversed/u);
});

test('a fade that stops short of its target fails', () => {
  const { verdicts } = judgeAcceptanceChecks(passingMeasurements({
    automationFade: { samples: [1, 0.6, 0.2], target: 0 },
  }));
  assert.equal(verdicts.automationFade.verdict, 'failed');
  assert.match(verdicts.automationFade.why, /ended at 0\.2/u);
});

test('a rising fade is judged by the same shape rule', () => {
  const { verdicts } = judgeAcceptanceChecks(passingMeasurements({
    automationFade: { samples: [0, 0.3, 0.8, 1], target: 1 },
  }));
  assert.equal(verdicts.automationFade.verdict, 'passed');
});

// Panic that also silenced the performer is the August regression, and it
// would pass a loops-are-quiet check on its own.
test('Panic that changes the Source monitoring state fails even with silent loops', () => {
  const { verdicts } = judgeAcceptanceChecks(passingMeasurements({
    panic: {
      mainPrintPeakAfterPanic: 0,
      monitoringBefore: 'in',
      monitoringAfter: 'off',
      transportPlayingAfter: true,
    },
  }));
  assert.equal(verdicts.panic.verdict, 'failed');
  assert.match(verdicts.panic.why, /monitoring state/u);
});

test('Panic that leaves loops sounding fails', () => {
  const { verdicts } = judgeAcceptanceChecks(passingMeasurements({
    panic: {
      mainPrintPeakAfterPanic: 0.3,
      monitoringBefore: 'in',
      monitoringAfter: 'in',
      transportPlayingAfter: true,
    },
  }));
  assert.equal(verdicts.panic.verdict, 'failed');
  assert.match(verdicts.panic.why, /still sounded/u);
});

test('machine and human check lists do not overlap', () => {
  const machine = new Set(MACHINE_JUDGED_CHECK_IDS);
  for (const id of HUMAN_JUDGED_CHECK_IDS) {
    assert.equal(machine.has(id), false, `${id} cannot be judged by both a meter and an ear`);
  }
});

// PF4: monitoring at Ready is the check no meter can decide.
test('the sound check is a human-judged G4 line', () => {
  // S2e retired Sound Check for the rail; S2c/S2d/S2f each add an ear line.
  assert.equal(HUMAN_JUDGED_CHECK_IDS.includes('soundCheck'), false);
  for (const id of ['monitorRail', 'improvMonitor', 'soundPerSong', 'keyFollows']) {
    assert.ok(HUMAN_JUDGED_CHECK_IDS.includes(id), id);
    assert.equal(MACHINE_JUDGED_CHECK_IDS.includes(id), false, id);
  }
});

// T3 (2026-09-10): Series 2 gets an ear. The human lines stay, as the ear's
// confirmation of a measured fact; the measurement is the evidence.
test('the three Series 2 ear checks are machine-judged and fail when missing', () => {
  for (const id of ['soundChainAudible', 'railSourceAudible', 'improvOverlayAudible']) {
    assert.ok(MACHINE_JUDGED_CHECK_IDS.includes(id), id);
    assert.equal(HUMAN_JUDGED_CHECK_IDS.includes(id), false, id);
    const measurements = passingMeasurements();
    delete measurements[id];
    const { verdicts } = judgeAcceptanceChecks(measurements);
    assert.equal(verdicts[id].verdict, 'failed', id);
    assert.match(verdicts[id].why, /no measurement was recorded/u);
  }
});

test('a chain choice that leaves the muted chain sounding, or never sounds, fails', () => {
  const leaked = judgeAcceptanceChecks(passingMeasurements({
    soundChainAudible: { selectedPrintPeak: 0.24, otherMutedPrintPeak: 0.24 },
  }));
  assert.equal(leaked.verdicts.soundChainAudible.verdict, 'failed');
  const silent = judgeAcceptanceChecks(passingMeasurements({
    soundChainAudible: { selectedPrintPeak: 0, otherMutedPrintPeak: 0 },
  }));
  assert.equal(silent.verdicts.soundChainAudible.verdict, 'failed');
});

// A "rise" is measured against its own baseline and must clear it by the
// signal floor the other checks use: over a loud Song, a Source that adds a
// sliver is not a Source you can hear.
for (const id of ['railSourceAudible', 'improvOverlayAudible']) {
  test(`${id} refuses a rise that does not clear its baseline by the floor, and a close that does not return`, () => {
    const sliver = judgeAcceptanceChecks(passingMeasurements({
      [id]: { baselinePrintPeak: 0.3, openPrintPeak: 0.3 + SIGNAL_FLOOR / 2, closedPrintPeak: 0.3 },
    }));
    assert.equal(sliver.verdicts[id].verdict, 'failed');
    assert.match(sliver.verdicts[id].why, /rose/u);
    const stuck = judgeAcceptanceChecks(passingMeasurements({
      [id]: { baselinePrintPeak: 0, openPrintPeak: 0.3, closedPrintPeak: 0.2 },
    }));
    assert.equal(stuck.verdicts[id].verdict, 'failed');
    assert.match(stuck.verdicts[id].why, /stayed/u);
    const overLoud = judgeAcceptanceChecks(passingMeasurements({
      [id]: { baselinePrintPeak: 0.1, openPrintPeak: 0.4, closedPrintPeak: 0.1 },
    }));
    assert.equal(overLoud.verdicts[id].verdict, 'passed', overLoud.verdicts[id].why);
    const partial = judgeAcceptanceChecks(passingMeasurements({ [id]: { openPrintPeak: 0.3 } }));
    assert.equal(partial.verdicts[id].verdict, 'failed');
  });
}

// S3c: the join rule, heard. A joined boundary never dips; an unjoined end is silent.
test('S3c: a joined boundary that holds and a block end that falls silent both pass', () => {
  const { verdicts } = judgeAcceptanceChecks(passingMeasurements());
  assert.equal(verdicts.joinedBoundaryHolds.verdict, 'passed');
  assert.equal(verdicts.blockEndSilent.verdict, 'passed');
  assert.ok(MACHINE_JUDGED_CHECK_IDS.includes('joinedBoundaryHolds'));
  assert.ok(MACHINE_JUDGED_CHECK_IDS.includes('blockEndSilent'));
});

test('S3c: a dip at the joined boundary fails joinedBoundaryHolds', () => {
  const { verdicts } = judgeAcceptanceChecks(passingMeasurements({
    joinedBoundaryHolds: { joinedBoundaryDipPeak: 0.02, runningPeak: 0.3 },
  }));
  assert.equal(verdicts.joinedBoundaryHolds.verdict, 'failed');
  assert.match(verdicts.joinedBoundaryHolds.why, /dipped/u);
});

test('S3c: a block end that keeps sounding fails blockEndSilent, and so does one that never sounded', () => {
  const bleed = judgeAcceptanceChecks(passingMeasurements({
    blockEndSilent: { blockEndPeak: 0.05, runningPeak: 0.3 },
  }));
  assert.equal(bleed.verdicts.blockEndSilent.verdict, 'failed');
  const never = judgeAcceptanceChecks(passingMeasurements({
    blockEndSilent: { blockEndPeak: 0, runningPeak: 0 },
    joinedBoundaryHolds: { joinedBoundaryDipPeak: 0, runningPeak: 0 },
  }));
  assert.equal(never.verdicts.blockEndSilent.verdict, 'failed');
  assert.equal(never.verdicts.joinedBoundaryHolds.verdict, 'failed');
});

