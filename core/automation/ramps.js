function assertFinite(value, name) {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new TypeError(`${name} must be a finite number`);
  }
}

export function createRamp({ target, from, to, startBeat, endBeat }) {
  if (typeof target !== 'string' || target.length === 0) {
    throw new TypeError('ramp target must be a non-empty string');
  }
  assertFinite(from, 'ramp from');
  assertFinite(to, 'ramp to');
  assertFinite(startBeat, 'ramp startBeat');
  assertFinite(endBeat, 'ramp endBeat');
  if (endBeat <= startBeat) throw new RangeError('ramp endBeat must be after startBeat');
  return Object.freeze({ target, from, to, startBeat, endBeat });
}

export function rampProgress(ramp, beat) {
  assertFinite(beat, 'ramp beat');
  return Math.max(0, Math.min(1, (beat - ramp.startBeat) / (ramp.endBeat - ramp.startBeat)));
}

export function sampleRamp(ramp, beat) {
  const progress = rampProgress(ramp, beat);
  return ramp.from + (ramp.to - ramp.from) * progress;
}

export function rampComplete(ramp, beat, epsilon = 1e-9) {
  assertFinite(beat, 'ramp beat');
  return beat + epsilon >= ramp.endBeat;
}

