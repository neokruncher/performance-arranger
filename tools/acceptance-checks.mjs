// V8: the acceptance checks a machine can judge, and the rule each one is
// judged by.
//
// Why this exists. On 2026-09-07 the rig smoke stopped at step 3 because the
// Demo groove was silent, and four G4 checks had no evidence. The cause was
// machine-detectable the whole time - the harness has measured downstream Main
// signal since U8 (`recordedAudioPeak` prints the Main bus to a WAV and reads
// its peak) and has polled `output_meter_level` since U1. G4 nonetheless asked
// a human "did you hear the groove?". An hour at the rig bought an answer a
// gate could have given at 09:20.
//
// The split below is deliberate and narrow. A meter proves sound ARRIVED; it
// cannot prove it was the right sound, that it was the performer's own input
// that got recorded, or that the latency was playable. Each machine check
// therefore carries a `proves` line stating exactly what its number licenses,
// and everything beyond that line stays with the maintainer.

/**
 * Peak below this is silence for acceptance purposes. Same constant the U8
 * hardening gate has used for downstream Main prints since U8
 * (harness/live/hardening.test.mjs), kept identical on purpose: two different
 * floors would let a signal be audible to one gate and silent to the other.
 */
export const SIGNAL_FLOOR = 0.002;

const audible = (id, field, proves) => ({
  id,
  unit: 'normalized peak (0-1)',
  fields: [field],
  proves,
  judge: (measurement) => {
    const value = measurement?.[field];
    if (!Number.isFinite(value)) return { ok: false, why: `${field} is not a finite number` };
    return {
      ok: value > SIGNAL_FLOOR,
      why: value > SIGNAL_FLOOR
        ? `${field}=${value} is above the ${SIGNAL_FLOOR} signal floor`
        : `${field}=${value} is at or below the ${SIGNAL_FLOOR} signal floor - silence`,
      observed: { [field]: value },
    };
  },
});

const contrast = (id, loudField, quietField, proves) => ({
  id,
  unit: 'normalized peak (0-1)',
  fields: [loudField, quietField],
  proves,
  judge: (measurement) => {
    const loud = measurement?.[loudField];
    const quiet = measurement?.[quietField];
    if (!Number.isFinite(loud) || !Number.isFinite(quiet)) {
      return { ok: false, why: `${loudField} and ${quietField} must both be finite numbers` };
    }
    const observed = { [loudField]: loud, [quietField]: quiet };
    if (!(loud > SIGNAL_FLOOR)) {
      return { ok: false, why: `${loudField}=${loud} never rose above ${SIGNAL_FLOOR}`, observed };
    }
    if (quiet > SIGNAL_FLOOR) {
      return { ok: false, why: `${quietField}=${quiet} stayed above ${SIGNAL_FLOOR}`, observed };
    }
    return { ok: true, why: `${loud} while open, ${quiet} once closed`, observed };
  },
});

/**
 * T3 (2026-09-10): a control that adds a Source to Main is judged against
 * the Main it was added to. Open must clear the baseline by more than the
 * signal floor, and closing must bring Main back within the floor of it: a
 * Source that adds a sliver to a loud Song is not one anybody can hear, and
 * one that keeps sounding after OFF has not been closed.
 */
const rise = (id, proves) => ({
  id,
  unit: 'printed Main peak (0-1), before, open and closed',
  fields: ['baselinePrintPeak', 'openPrintPeak', 'closedPrintPeak'],
  proves,
  judge: (measurement) => {
    const baseline = measurement?.baselinePrintPeak;
    const open = measurement?.openPrintPeak;
    const closed = measurement?.closedPrintPeak;
    if (![baseline, open, closed].every(Number.isFinite)) {
      return { ok: false, why: 'baselinePrintPeak, openPrintPeak and closedPrintPeak must all be finite numbers' };
    }
    const observed = { baselinePrintPeak: baseline, openPrintPeak: open, closedPrintPeak: closed };
    if (!(open - baseline > SIGNAL_FLOOR)) {
      return {
        ok: false,
        why: `openPrintPeak=${open} rose ${(open - baseline).toFixed(4)} over the baseline ${baseline}, `
          + `not by more than the ${SIGNAL_FLOOR} floor`,
        observed,
      };
    }
    if (closed - baseline > SIGNAL_FLOOR) {
      return {
        ok: false,
        why: `closedPrintPeak=${closed} stayed ${(closed - baseline).toFixed(4)} above the baseline ${baseline}`,
        observed,
      };
    }
    return { ok: true, why: `${baseline} -> ${open} open -> ${closed} closed`, observed };
  },
});

/**
 * The fade check reads the SHAPE, not the endpoints. A fade that jumps
 * straight from 1 to 0 satisfies both endpoints and is not a fade; that is the
 * failure this rule exists to catch, and it is why `automationFade` could not
 * simply assert a start and a stop value.
 */
const rampShape = {
  id: 'automationFade',
  unit: 'parameter read-backs along the ramp',
  fields: ['samples', 'target'],
  proves: 'the Song-bus parameter moved through interior values in one direction and '
    + 'landed on its target. It does not prove the fade sounded smooth.',
  judge: (measurement) => {
    const samples = measurement?.samples;
    const target = measurement?.target;
    if (!Array.isArray(samples) || !samples.every((value) => Number.isFinite(value))) {
      return { ok: false, why: 'samples must be an array of finite numbers' };
    }
    if (!Number.isFinite(target)) return { ok: false, why: 'target must be a finite number' };
    const observed = { sampleCount: samples.length, first: samples[0], last: samples.at(-1), target };
    if (samples.length < 3) {
      return { ok: false, why: `a ramp needs at least 3 read-backs, got ${samples.length}`, observed };
    }
    const first = samples[0];
    const last = samples.at(-1);
    if (first === last) {
      return { ok: false, why: `the parameter never moved (stayed at ${first})`, observed };
    }
    const descending = last < first;
    const reversed = samples.some((value, index) => index > 0 && (
      descending ? value > samples[index - 1] : value < samples[index - 1]
    ));
    if (reversed) return { ok: false, why: 'the ramp reversed direction', observed };
    const interior = samples.some((value) => value > Math.min(first, last)
      && value < Math.max(first, last));
    if (!interior) {
      return {
        ok: false,
        why: 'the parameter jumped between its endpoints with no interior value - a step, not a fade',
        observed,
      };
    }
    if (Math.abs(last - target) > 1e-6) {
      return { ok: false, why: `the ramp ended at ${last}, not its target ${target}`, observed };
    }
    return { ok: true, why: `${samples.length} read-backs ramped ${first} -> ${last}`, observed };
  },
};

/**
 * Panic has two halves and both must hold: every loop lane goes quiet, AND the
 * performer's own path is left alone. Panic that also killed the live input
 * would pass a loops-are-silent check and be useless on stage - which is the
 * regression that survived a week in August because nothing asserted the
 * second half.
 */
const panicSilence = {
  id: 'panic',
  unit: 'printed Main peak (0-1) plus source-path read-backs',
  fields: ['mainPrintPeakAfterPanic', 'monitoringBefore', 'monitoringAfter'],
  proves: 'nothing reached Main after Panic while the Source track kept its monitoring '
    + 'state. It does not prove the maintainer could still hear himself: the gate has no input to '
    + 'hear. Whether Panic also stops the transport is recorded, not judged - G2 asks only '
    + 'that loops stop dead and live input stays audible.',
  judge: (measurement) => {
    const peak = measurement?.mainPrintPeakAfterPanic;
    const { monitoringBefore, monitoringAfter, transportPlayingAfter } = measurement ?? {};
    const observed = {
      mainPrintPeakAfterPanic: peak,
      monitoringBefore,
      monitoringAfter,
      transportPlayingAfter,
    };
    if (!Number.isFinite(peak)) {
      return { ok: false, why: 'mainPrintPeakAfterPanic is not a finite number', observed };
    }
    if (peak > SIGNAL_FLOOR) {
      return { ok: false, why: `loops still sounded after Panic (${peak})`, observed };
    }
    if (!monitoringBefore || monitoringBefore !== monitoringAfter) {
      return {
        ok: false,
        why: `Panic changed the Source monitoring state (${monitoringBefore} -> ${monitoringAfter})`,
        observed,
      };
    }
    return { ok: true, why: `Main at ${peak}, monitoring held at ${monitoringAfter}`, observed };
  },
};

/**
 * S3c (2026-09-10): the join rule, heard. One printed file across a Part
 * boundary, read in one-beat windows. A joined boundary holds the level the
 * loop was playing at, because no stop is sent and nothing relaunches; a
 * block end with no join falls to the floor within a beat. Both need the loop
 * to have sounded first: a silent boundary after silence proves nothing.
 */
const joinedBoundaryHolds = {
  id: 'joinedBoundaryHolds',
  unit: 'printed Main peak (0-1) per beat window',
  fields: ['joinedBoundaryDipPeak', 'runningPeak'],
  proves: 'a PLAY block joined to the next Part\'s PLAY of the same loop played straight through '
    + 'the boundary: the lowest beat-window peak in the two beats around it stayed within the '
    + 'signal floor of the level the loop was playing at. It does not judge musical timing.',
  judge: (measurement) => {
    const dip = measurement?.joinedBoundaryDipPeak;
    const running = measurement?.runningPeak;
    if (!Number.isFinite(dip) || !Number.isFinite(running)) {
      return { ok: false, why: 'joinedBoundaryDipPeak and runningPeak must both be finite numbers' };
    }
    const observed = { joinedBoundaryDipPeak: dip, runningPeak: running };
    if (!(running > SIGNAL_FLOOR)) {
      return { ok: false, why: `runningPeak=${running} never rose above ${SIGNAL_FLOOR}`, observed };
    }
    if (dip < running - SIGNAL_FLOOR) {
      return { ok: false, why: `the boundary dipped to ${dip} under a running ${running}`, observed };
    }
    return { ok: true, why: `${dip} at the boundary against a running ${running}`, observed };
  },
};

const blockEndSilent = {
  id: 'blockEndSilent',
  unit: 'printed Main peak (0-1) per beat window',
  fields: ['blockEndPeak', 'runningPeak'],
  proves: 'a PLAY block with nothing joined after it stopped at its end: the beat window one beat '
    + 'after the block ended printed at or below the signal floor, after the loop had sounded.',
  judge: (measurement) => {
    const end = measurement?.blockEndPeak;
    const running = measurement?.runningPeak;
    if (!Number.isFinite(end) || !Number.isFinite(running)) {
      return { ok: false, why: 'blockEndPeak and runningPeak must both be finite numbers' };
    }
    const observed = { blockEndPeak: end, runningPeak: running };
    if (!(running > SIGNAL_FLOOR)) {
      return { ok: false, why: `runningPeak=${running} never rose above ${SIGNAL_FLOOR}`, observed };
    }
    if (end > SIGNAL_FLOOR) {
      return { ok: false, why: `blockEndPeak=${end} stayed above ${SIGNAL_FLOOR} a beat after the block ended`, observed };
    }
    return { ok: true, why: `${running} playing, ${end} a beat after the block ended`, observed };
  },
};

/** The checks a measurement decides. A human may not record a verdict for any of these. */
export const MACHINE_JUDGED_CHECKS = Object.freeze([
  audible(
    'preparedMaterial',
    'assetLanePeak',
    'a prerecorded clip reached the Main output above the signal floor. It does not '
    + 'prove the right sample loaded, only that something audible did.',
  ),
  audible(
    'audioCapture',
    'loopLanePeak',
    'a clip sitting in an audio capture lane plays through Source -> Song Bus -> Main. It '
    + 'does NOT prove Live recorded a real instrument - the gate has no live input, so the '
    + 'clip is seeded. Real-input capture stays with the maintainer as capturedFromRealInput.',
  ),
  audible(
    'midiCapture',
    'sourceLanePeak',
    'a MIDI clip in a capture lane sounds through its instrument and reaches Main. Same '
    + 'limit as audioCapture: the notes are seeded, not played.',
  ),
  contrast(
    'playbackStopToggle',
    'playingPrintPeak',
    'stoppedPrintPeak',
    'a scheduled Play made Main audible and the scheduled Stop returned it to the floor. '
    + 'Both halves are printed to disk: a Live track meter holds its last value when the '
    + 'track stops processing, so a meter can prove sound arrived and never that it went away.',
  ),
  rampShape,
  panicSilence,
  audible(
    'audibleMainRouting',
    'mainPrintPeak',
    'the Song Bus reaches Main audibly, measured by printing Main to disk and reading the '
    + 'peak of the recorded file.',
  ),
  // T3 (2026-09-10): Series 2's ear. Each goes through the write the runtime
  // makes; the notes are seeded, because the gate has no player.
  contrast(
    'soundChainAudible',
    'selectedPrintPeak',
    'otherMutedPrintPeak',
    'a Rack chain chosen by setRackChain (the mute write every Song sound uses) reached Main, '
    + 'and choosing the other chain silenced it. The sounding chain sits at index 1, where the '
    + 'retired selector write reached nothing, so this fails the S2b defect. It does not prove '
    + 'the chain was the right instrument: that stays the ear\'s (soundPerSong).',
  ),
  rise(
    'railSourceAudible',
    'at Ready, picking a MIDI Source on the rail through the runtime\'s monitor route made a fed '
    + 'Source audible at Main, and OFF silenced it. The Source is fed by a MIDI track standing in '
    + 'for the keyboard; whether it was your instrument, and only it, stays the ear\'s (monitorRail).',
  ),
  rise(
    'improvOverlayAudible',
    'mid-Song, adding a MIDI Source the Song does not use, through the same route, raised Main '
    + 'above the Song\'s own level, and OFF put it back. Same stand-in feed; playing over the '
    + 'loops stays the ear\'s (improvMonitor).',
  ),
  joinedBoundaryHolds,
  blockEndSilent,
]);

/**
 * What a meter can never answer. Kept deliberately short: a long human list is
 * how twelve ear-judgements accumulated in the first place.
 */
export const HUMAN_JUDGED_CHECKS = Object.freeze([
  // Measured, then moved back here on the evidence (V8, 2026-09-07). The
  // product's monitoring gate closes the EXTERNAL input - setInputGate swaps
  // the Source's input routing between its capture route and 'No Input' while
  // holding monitoringState at 'in'. An internal track-to-track send is
  // unaffected by it: the ten-song gate closes every Source gate and then
  // prints audible signal through those same Sources. So a recorded Loop
  // cannot stand in for an instrument here, and nothing the gate can play
  // responds to the control being tested. The routing half IS asserted
  // automatically (harness/live/hardening.test.mjs); the audible half is
  // The maintainer's, and pretending otherwise would be a green tick over an untested
  // control.
  Object.freeze({
    id: 'monitoring',
    asks: 'Monitor Off silenced your live input and Monitor On restored it audibly. No '
      + 'machine check covers this: the gate has no external input, and the gate control '
      + 'only affects external input.',
  }),
  Object.freeze({
    id: 'capturedFromRealInput',
    asks: 'Your own playing - guitar into the interface and keys on the Push - was recorded '
      + 'and played back. No machine check covers this: the gate has no instrument.',
  }),
  Object.freeze({
    id: 'playableLatency',
    asks: 'Playing along with the click and the loops felt playable, not laggy.',
  }),
  Object.freeze({
    id: 'musicalTimbre',
    asks: 'It sounded right - correct material, correct instrument, no distortion or '
      + 'wrong-sample surprise.',
  }),
  Object.freeze({
    id: 'captureClickLifecycle',
    asks: 'The lead-in click arrived before each capture and stopped itself afterwards.',
  }),
  Object.freeze({
    id: 'songTransition',
    asks: 'Songs handed over cleanly, unattended where the plan said auto.',
  }),
  Object.freeze({
    id: 'holdContinue',
    asks: 'Hold let the current Part finish and Continue resumed on a later bar.',
  }),
  // S2e/S2f (2026-09-09): the rail replaced PF4's Sound Check. The gate
  // writes are the ones every capture makes and the conformance suite pins;
  // which instrument was audible, and whether it was only that one, is the ear's.
  Object.freeze({
    id: 'monitorRail',
    asks: 'At Ready, picking one MIDI Source on the rail made only that instrument audible, '
      + 'and OFF silenced it. (Measured as railSourceAudible; this line confirms it was your '
      + 'instrument.)',
  }),
  Object.freeze({
    id: 'improvMonitor',
    asks: 'Mid-Song, adding a MIDI Source on the rail let you play it over the loops, and '
      + 'pressing OFF put the plan back exactly as it was. (Measured as improvOverlayAudible.)',
  }),
  // S2c (2026-09-09): a sound is a Rack chain; the selector write reads back,
  // but only an ear knows the chain that sounded was the one named.
  Object.freeze({
    id: 'soundPerSong',
    asks: 'Two Songs on the same MIDI Source sounded different, and the first note of the '
      + 'second was already the new sound. (The chain mute is measured as soundChainAudible.)',
  }),
  // S2d (2026-09-09): the Set scale write reads back; whether Push follows it
  // is Live\'s to show and yours to see.
  Object.freeze({
    id: 'keyFollows',
    asks: 'Push\'s pads were in the Song\'s key before the count-in, and a Part override '
      + 'landed at the Part boundary.',
  }),
]);

export const MACHINE_JUDGED_CHECK_IDS = Object.freeze(
  MACHINE_JUDGED_CHECKS.map(({ id }) => id),
);
export const HUMAN_JUDGED_CHECK_IDS = Object.freeze(HUMAN_JUDGED_CHECKS.map(({ id }) => id));

/**
 * Judge every machine check against one measurement set.
 *
 * A missing measurement is a FAILURE, never a skip. Proof-by-absence is the
 * single most expensive mistake in this repository's history, and an
 * acceptance module that quietly passed a check nobody measured would
 * reintroduce it wearing a meter.
 */
export function judgeAcceptanceChecks(measurements) {
  const verdicts = {};
  for (const check of MACHINE_JUDGED_CHECKS) {
    const measurement = measurements?.[check.id];
    if (measurement === undefined || measurement === null) {
      verdicts[check.id] = {
        verdict: 'failed',
        why: 'no measurement was recorded for this check',
        proves: check.proves,
      };
      continue;
    }
    const result = check.judge(measurement);
    verdicts[check.id] = {
      verdict: result.ok ? 'passed' : 'failed',
      why: result.why,
      proves: check.proves,
      ...(result.observed ? { observed: result.observed } : {}),
    };
  }
  const failures = Object.entries(verdicts)
    .filter(([, { verdict }]) => verdict !== 'passed')
    .map(([id, { why }]) => `${id}: ${why}`);
  return { verdicts, failures };
}
