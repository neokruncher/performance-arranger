// V8: measure the acceptance checks that used to be the maintainer's ears.
//
// The instrument existed before this file did. U1 proved routing by polling
// `output_meter_level` (harness/live/routing-monitoring.test.mjs) and U8 proved
// downstream Main by printing it to disk and reading the peak. What was missing
// was the wiring from those numbers to G4: the gate went green while asking a
// human whether the groove was audible, and on 2026-09-07 the groove was not.
//
// This module owns the two live-side jobs: sampling a peak over a window, and
// writing the measurement artifact (harness/gates/g4-measurements.json). The
// judging itself lives in tools/acceptance-checks.mjs and is deliberately pure
// - a rule you can only exercise by booting Live is a rule nobody exercises.
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { SIGNAL_FLOOR } from '../../tools/acceptance-checks.mjs';
import { REPO_ROOT } from './config.mjs';

export { SIGNAL_FLOOR };

const METER_WINDOW_MS = 700;
const METER_SAMPLE_MS = 60;

export const GATES_DIRECTORY = path.join(REPO_ROOT, 'harness', 'gates');
export const MEASUREMENTS_FILE = path.join(GATES_DIRECTORY, 'g4-measurements.json');
const PRODUCTION_AMXD = path.join(REPO_ROOT, 'device', 'Arranger.amxd');
const TEST_AMXD = path.join(REPO_ROOT, 'device', 'build', 'Arranger-test.amxd');

const delay = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));

/**
 * The loudest thing a track's output meter shows across a window.
 *
 * A single read is worthless here: Live's meters decay, and one sample landing
 * between transients reads as silence on a track that is plainly sounding.
 * Sampling a window is what U1 settled on and this keeps that decision.
 */
export async function peakTrackMeter(adapter, track, { windowMs = METER_WINDOW_MS } = {}) {
  const deadline = Date.now() + windowMs;
  let peak = 0;
  while (Date.now() < deadline) {
    const meter = await adapter.getTrackMeter(track);
    peak = Math.max(peak, meter.output ?? 0, meter.outputLeft ?? 0, meter.outputRight ?? 0);
    await delay(METER_SAMPLE_MS);
  }
  return peak;
}

async function sha256(file) {
  return createHash('sha256').update(await readFile(file)).digest('hex');
}

/**
 * Write the measurement artifact.
 *
 * It names TWO containers on purpose. `device.sha256` is the production
 * `device/Arranger.amxd` the sign-off will approve; `device.measured` is
 * `device/build/Arranger-test.amxd`, which is what the live harness actually
 * loads. Claiming to have measured the production file would be the same class
 * of lie this whole milestone exists to remove - so the artifact states both,
 * and `release:refresh` step 3c is what holds the pair in step.
 */
export async function writeAcceptanceMeasurements({ measurements, run, producedBy }) {
  const artifact = {
    schemaVersion: 1,
    artifact: 'G4-acceptance-measurements',
    producedAt: new Date().toISOString(),
    producedBy,
    device: {
      sha256: await sha256(PRODUCTION_AMXD),
      measured: {
        file: path.relative(REPO_ROOT, TEST_AMXD),
        sha256: await sha256(TEST_AMXD),
      },
    },
    run,
    signalFloor: SIGNAL_FLOOR,
    measurements,
  };
  await mkdir(GATES_DIRECTORY, { recursive: true });
  await writeFile(MEASUREMENTS_FILE, `${JSON.stringify(artifact, null, 2)}\n`, 'utf8');
  return artifact;
}
