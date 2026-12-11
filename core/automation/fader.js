const BREAKPOINT_POSITION = 0.40510;
const MAX_DB = 6;
const LOW_A = -199.587;
const LOW_B = 201.702;
const LOW_C = -66.747;

function assertPosition(position) {
  if (typeof position !== 'number' || !Number.isFinite(position) || position < 0 || position > 1) {
    throw new RangeError('fader position must be a finite number from 0 to 1');
  }
}

function lowCurve(position) {
  return LOW_A * position * position + LOW_B * position + LOW_C;
}

export function faderPositionToDb(position) {
  assertPosition(position);
  if (position === 0) return Number.NEGATIVE_INFINITY;
  if (position >= BREAKPOINT_POSITION) return 39.995 * position - 33.995;
  return lowCurve(position);
}

export function faderDbToPosition(db) {
  if (db === Number.NEGATIVE_INFINITY) return 0;
  if (typeof db !== 'number' || !Number.isFinite(db) || db > MAX_DB) {
    throw new RangeError('fader dB must be finite and no greater than +6 dB');
  }
  const breakpointDb = faderPositionToDb(BREAKPOINT_POSITION);
  if (db >= breakpointDb) return (db + 33.995) / 39.995;
  if (db <= LOW_C) return 0;

  const discriminant = LOW_B * LOW_B - 4 * LOW_A * (LOW_C - db);
  const roots = [
    (-LOW_B + Math.sqrt(discriminant)) / (2 * LOW_A),
    (-LOW_B - Math.sqrt(discriminant)) / (2 * LOW_A),
  ];
  const position = roots.find((root) => root >= 0 && root <= BREAKPOINT_POSITION);
  if (position === undefined) throw new RangeError('fader dB is outside the measured taper');
  return position;
}

export function midiFaderValueToDb(value) {
  if (!Number.isInteger(value) || value < 0 || value > 127) {
    throw new RangeError('MIDI fader value must be an integer from 0 to 127');
  }
  return faderPositionToDb(value / 127);
}

export function interpolateFaderDb(fromDb, toDb, progress) {
  if (typeof progress !== 'number' || !Number.isFinite(progress)) {
    throw new TypeError('fader ramp progress must be finite');
  }
  const clamped = Math.max(0, Math.min(1, progress));
  const db = fromDb + (toDb - fromDb) * clamped;
  return faderDbToPosition(db);
}

