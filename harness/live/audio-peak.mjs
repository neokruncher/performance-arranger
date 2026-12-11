import assert from 'node:assert/strict';

function chunkRecords(buffer, byteOrder) {
  const records = [];
  for (let offset = 12; offset + 8 <= buffer.length;) {
    const id = buffer.subarray(offset, offset + 4).toString('ascii');
    const size = byteOrder === 'little'
      ? buffer.readUInt32LE(offset + 4)
      : buffer.readUInt32BE(offset + 4);
    const start = offset + 8;
    const end = Math.min(start + size, buffer.length);
    records.push({ id, size, start, end });
    const next = start + size + (size % 2);
    if (next <= offset) break;
    offset = next;
  }
  return records;
}

function pcmPeak(data, bits, byteOrder) {
  const bytes = bits / 8;
  if (![1, 2, 3, 4].includes(bytes)) {
    assert.fail(`unsupported PCM sample width: ${bits}`);
  }
  let peak = 0;
  for (let offset = 0; offset + bytes <= data.length; offset += bytes) {
    const sample = bytes === 1
      ? data.readInt8(offset)
      : byteOrder === 'little'
        ? data.readIntLE(offset, bytes)
        : data.readIntBE(offset, bytes);
    peak = Math.max(peak, Math.abs(sample) / (2 ** (bits - 1)));
  }
  return peak;
}

function wavePeak(buffer) {
  assert.equal(buffer.subarray(8, 12).toString('ascii'), 'WAVE');
  const chunks = chunkRecords(buffer, 'little');
  const formatChunk = chunks.find(({ id }) => id === 'fmt ');
  const dataChunk = chunks.find(({ id }) => id === 'data');
  assert.ok(formatChunk && formatChunk.size >= 16, 'ARR-Print WAV lacks a format chunk');
  assert.ok(dataChunk, 'ARR-Print WAV lacks a data chunk');
  const code = buffer.readUInt16LE(formatChunk.start);
  const bits = buffer.readUInt16LE(formatChunk.start + 14);
  const data = buffer.subarray(dataChunk.start, dataChunk.end);
  if (code === 1) return pcmPeak(data, bits, 'little');
  if (code === 3 && bits === 32) {
    let peak = 0;
    for (let offset = 0; offset + 4 <= data.length; offset += 4) {
      peak = Math.max(peak, Math.abs(data.readFloatLE(offset)));
    }
    return peak;
  }
  assert.fail(`unsupported ARR-Print WAV format ${code}/${bits}`);
}

function aiffPeak(buffer) {
  assert.equal(buffer.subarray(8, 12).toString('ascii'), 'AIFF');
  const chunks = chunkRecords(buffer, 'big');
  const formatChunk = chunks.find(({ id }) => id === 'COMM');
  const soundChunk = chunks.find(({ id }) => id === 'SSND');
  assert.ok(formatChunk && formatChunk.size >= 18, 'ARR-Print AIFF lacks a format chunk');
  assert.ok(soundChunk && soundChunk.size >= 8, 'ARR-Print AIFF lacks a sound chunk');
  const bits = buffer.readUInt16BE(formatChunk.start + 6);
  const soundOffset = buffer.readUInt32BE(soundChunk.start);
  const dataStart = soundChunk.start + 8 + soundOffset;
  assert.ok(dataStart <= soundChunk.end, 'ARR-Print AIFF sound offset is invalid');
  return pcmPeak(buffer.subarray(dataStart, soundChunk.end), bits, 'big');
}

/** Measure the normalized absolute PCM/float peak in a Live-recorded WAV or AIFF file. */
export function recordedAudioPeak(buffer) {
  const container = buffer.subarray(0, 4).toString('ascii');
  if (container === 'RIFF') return wavePeak(buffer);
  if (container === 'FORM') return aiffPeak(buffer);
  assert.fail(`unsupported ARR-Print audio container: ${container}`);
}

// S3c: one printed file read in fixed windows (the join-rule ear reads one-beat
// windows across a Part boundary). Frames are split into windows of
// `windowSeconds`; each window's peak is taken over every channel.
function sampleReader(data, bits, byteOrder, float) {
  const bytes = bits / 8;
  if (float) return (offset) => Math.abs(data.readFloatLE(offset));
  if (![1, 2, 3, 4].includes(bytes)) assert.fail(`unsupported PCM sample width: ${bits}`);
  return (offset) => {
    const sample = bytes === 1
      ? data.readInt8(offset)
      : byteOrder === 'little' ? data.readIntLE(offset, bytes) : data.readIntBE(offset, bytes);
    return Math.abs(sample) / (2 ** (bits - 1));
  };
}

function extended80(buffer, offset) {
  const exponent = buffer.readUInt16BE(offset) & 0x7fff;
  const mantissa = buffer.readUInt32BE(offset + 2) * 2 ** 32 + buffer.readUInt32BE(offset + 6);
  return mantissa * 2 ** (exponent - 16_383 - 63);
}

function audioLayout(buffer) {
  const container = buffer.subarray(0, 4).toString('ascii');
  if (container === 'RIFF') {
    assert.equal(buffer.subarray(8, 12).toString('ascii'), 'WAVE');
    const chunks = chunkRecords(buffer, 'little');
    const format = chunks.find(({ id }) => id === 'fmt ');
    const data = chunks.find(({ id }) => id === 'data');
    assert.ok(format && format.size >= 16 && data, 'ARR-Print WAV lacks a format or data chunk');
    const code = buffer.readUInt16LE(format.start);
    const bits = buffer.readUInt16LE(format.start + 14);
    return {
      channels: buffer.readUInt16LE(format.start + 2),
      sampleRate: buffer.readUInt32LE(format.start + 4),
      bits,
      data: buffer.subarray(data.start, data.end),
      read: sampleReader(buffer.subarray(data.start, data.end), bits, 'little', code === 3 && bits === 32),
    };
  }
  if (container === 'FORM') {
    assert.equal(buffer.subarray(8, 12).toString('ascii'), 'AIFF');
    const chunks = chunkRecords(buffer, 'big');
    const format = chunks.find(({ id }) => id === 'COMM');
    const sound = chunks.find(({ id }) => id === 'SSND');
    assert.ok(format && format.size >= 18 && sound && sound.size >= 8, 'ARR-Print AIFF lacks COMM or SSND');
    const bits = buffer.readUInt16BE(format.start + 6);
    const dataStart = sound.start + 8 + buffer.readUInt32BE(sound.start);
    const data = buffer.subarray(dataStart, sound.end);
    return {
      channels: buffer.readUInt16BE(format.start),
      sampleRate: extended80(buffer, format.start + 8),
      bits,
      data,
      read: sampleReader(data, bits, 'big', false),
    };
  }
  return assert.fail(`unsupported ARR-Print audio container: ${container}`);
}

/** Peaks of a Live-recorded WAV or AIFF file in consecutive windows of `windowSeconds`. */
export function recordedAudioWindowPeaks(buffer, windowSeconds) {
  assert.ok(windowSeconds > 0, 'a window must be longer than zero');
  const { channels, sampleRate, bits, data, read } = audioLayout(buffer);
  const frameBytes = channels * (bits / 8);
  const frames = Math.floor(data.length / frameBytes);
  const windowFrames = Math.max(1, Math.round(windowSeconds * sampleRate));
  const peaks = [];
  for (let first = 0; first < frames; first += windowFrames) {
    let peak = 0;
    for (let frame = first; frame < Math.min(frames, first + windowFrames); frame += 1) {
      for (let channel = 0; channel < channels; channel += 1) {
        peak = Math.max(peak, read(frame * frameBytes + channel * (bits / 8)));
      }
    }
    peaks.push(peak);
  }
  return peaks;
}

