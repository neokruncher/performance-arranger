// Print the Main output to disk and read the peak of the recorded file.
//
// This is the strongest audio measurement the harness has: it does not ask a
// meter what it is showing, it records what Live actually sent to the Main
// output and analyses the samples. U8 has used it for downstream Main proofs
// since the ten-song gate existed; V8 lifted it out of
// harness/live/hardening.test.mjs so the acceptance gate measures Main the
// same way, from the same code, rather than growing a second opinion about
// what "audible" means.
import assert from 'node:assert/strict';
import { access, readFile } from 'node:fs/promises';
import { recordedAudioPeak } from './audio-peak.mjs';

export const SHOW_PRINT_TRACK = 'ARR-Print';

/**
 * Record one bar of the Main output into `slot` on the print track and return
 * the recorded file's normalized peak. The transport must already be running
 * and whatever is being measured must already be playing.
 */
export async function recordMainPeak(adapter, slot, { track = SHOW_PRINT_TRACK } = {}) {
  assert.equal(await adapter.arm(track, true), true);
  const queued = await adapter.fireSlot(track, slot, {
    recordLengthBeats: 1,
    quantization: 'bar',
  });
  assert.equal(queued.isTriggered, true);
  await adapter.waitForSlot(track, slot, (state) => state.isRecording);
  const completed = await adapter.waitForSlot(
    track,
    slot,
    (state) => state.hasClip && !state.isRecording,
    { timeoutMs: 8_000 },
  );
  assert.equal(await adapter.arm(track, false), false);
  await access(completed.filePath);
  return recordedAudioPeak(await readFile(completed.filePath));
}

/** The first print slot at or after `from` that holds no take yet. */
export async function nextFreePrintSlot(adapter, from, { track = SHOW_PRINT_TRACK } = {}) {
  let slot = from;
  while ((await adapter.getSlot(track, slot)).hasClip) slot += 1;
  return slot;
}
