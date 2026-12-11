import assert from 'node:assert/strict';
import test from 'node:test';
import { recordedAudioPeak } from '../harness/live/audio-peak.mjs';
import { waveFile } from '../harness/live/wave-file.mjs';

function aiff24(samples, channels = 2) {
  const data = Buffer.alloc(samples.length * 3);
  samples.forEach((sample, index) => data.writeIntBE(sample, index * 3, 3));
  const format = Buffer.alloc(18);
  format.writeUInt16BE(channels, 0);
  format.writeUInt32BE(samples.length / channels, 2);
  format.writeUInt16BE(24, 6);
  Buffer.from('400ebb80000000000000', 'hex').copy(format, 8);
  const buffer = Buffer.alloc(12 + 8 + format.length + 8 + 8 + data.length);
  buffer.write('FORM', 0);
  buffer.writeUInt32BE(buffer.length - 8, 4);
  buffer.write('AIFF', 8);
  buffer.write('COMM', 12);
  buffer.writeUInt32BE(format.length, 16);
  format.copy(buffer, 20);
  const soundChunk = 20 + format.length;
  buffer.write('SSND', soundChunk);
  buffer.writeUInt32BE(data.length + 8, soundChunk + 4);
  buffer.writeUInt32BE(0, soundChunk + 8);
  buffer.writeUInt32BE(0, soundChunk + 12);
  data.copy(buffer, soundChunk + 16);
  return buffer;
}

test('recorded audio peak reads deterministic WAV PCM', () => {
  const peak = recordedAudioPeak(waveFile({ amplitude: 0.25 }));
  assert.ok(peak > 0.249 && peak <= 0.25);
});

test('recorded audio peak reads Live-style stereo 24-bit AIFF PCM', () => {
  const peak = recordedAudioPeak(aiff24([
    0,
    4_194_304,
    -2_097_152,
    1_048_576,
  ]));
  assert.equal(peak, 0.5);
});

test('recorded audio peak rejects unknown containers', () => {
  assert.throws(
    () => recordedAudioPeak(Buffer.from('bogus audio')),
    /unsupported ARR-Print audio container/iu,
  );
});

// S3c: the join-rule ear reads one printed file in one-beat windows.
test('window peaks follow the level inside each window, WAV and AIFF alike', async () => {
  const { recordedAudioWindowPeaks } = await import('../harness/live/audio-peak.mjs');
  const loud = waveFile({ seconds: 1, sampleRate: 1_000, frequency: 50, amplitude: 0.5 });
  const silent = waveFile({ seconds: 1, sampleRate: 1_000, frequency: 50, amplitude: 0 });
  const joined = Buffer.concat([loud, silent.subarray(44), loud.subarray(44)]);
  joined.writeUInt32LE(joined.length - 8, 4);
  joined.writeUInt32LE(joined.length - 44, 40);
  const peaks = recordedAudioWindowPeaks(joined, 0.5);
  assert.equal(peaks.length, 6);
  assert.deepEqual(peaks.map((peak) => (peak > 0.4 ? 'loud' : peak === 0 ? 'silent' : peak)), [
    'loud', 'loud', 'silent', 'silent', 'loud', 'loud',
  ]);
  // 44.1 kHz stereo AIFF, four frames: one window of two frames each.
  const aiffPeaks = recordedAudioWindowPeaks(aiff24([0, 4_194_304, 0, 0, 1_048_576, 0, 0, 0]), 2 / 44_100);
  assert.deepEqual(aiffPeaks, [0.5, 0.125]);
});
