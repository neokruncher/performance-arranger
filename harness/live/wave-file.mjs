/** Build a deterministic mono 16-bit PCM sine-wave fixture. */
export function waveFile({
  frequency = 196,
  seconds = 1,
  sampleRate = 44_100,
  amplitude = 0.2,
  sampleScale = 32_767,
  fade = false,
} = {}) {
  const frames = Math.floor(seconds * sampleRate);
  const dataSize = frames * 2;
  const buffer = Buffer.alloc(44 + dataSize);
  buffer.write('RIFF', 0);
  buffer.writeUInt32LE(36 + dataSize, 4);
  buffer.write('WAVEfmt ', 8);
  buffer.writeUInt32LE(16, 16);
  buffer.writeUInt16LE(1, 20);
  buffer.writeUInt16LE(1, 22);
  buffer.writeUInt32LE(sampleRate, 24);
  buffer.writeUInt32LE(sampleRate * 2, 28);
  buffer.writeUInt16LE(2, 32);
  buffer.writeUInt16LE(16, 34);
  buffer.write('data', 36);
  buffer.writeUInt32LE(dataSize, 40);
  for (let frame = 0; frame < frames; frame += 1) {
    const at = frame / sampleRate;
    const envelope = fade
      ? Math.min(1, at * 40) * Math.min(1, (seconds - at) * 40)
      : 1;
    const tone = Math.sin(2 * Math.PI * frequency * at) * envelope * amplitude;
    buffer.writeInt16LE(Math.round(tone * sampleScale), 44 + frame * 2);
  }
  return buffer;
}
