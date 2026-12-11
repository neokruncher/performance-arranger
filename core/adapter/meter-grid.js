const GRID_EPSILON_BEATS = 1e-9;

function assertFinitePositive(value, name) {
  if (!(Number.isFinite(value) && value > 0)) {
    throw new TypeError(`${name} must be a positive finite number`);
  }
}

export function meterBarBeats(sigNum, sigDen) {
  assertFinitePositive(sigNum, 'time-signature numerator');
  assertFinitePositive(sigDen, 'time-signature denominator');
  return sigNum * 4 / sigDen;
}

export function meterGridAtBeat(beats, sigNum, sigDen) {
  if (!Number.isFinite(beats)) throw new TypeError('song beat must be finite');
  const barBeats = meterBarBeats(sigNum, sigDen);
  const relative = ((beats % barBeats) + barBeats) % barBeats;
  const beatInBar = (
    relative <= GRID_EPSILON_BEATS
    || barBeats - relative <= GRID_EPSILON_BEATS
  ) ? 0 : relative;
  return {
    bar: Math.floor((beats + GRID_EPSILON_BEATS) / barBeats) + 1,
    beatInBar,
  };
}

export function nextBarBeat(transport, { includeCurrent = false } = {}) {
  const { beats, beatInBar, sigNum, sigDen } = transport ?? {};
  if (!Number.isFinite(beats) || !Number.isFinite(beatInBar)) {
    throw new TypeError('transport must expose finite beats and beatInBar values');
  }
  const barBeats = meterBarBeats(sigNum, sigDen);
  const relative = ((beatInBar % barBeats) + barBeats) % barBeats;
  const atBoundary = (
    relative <= GRID_EPSILON_BEATS
    || barBeats - relative <= GRID_EPSILON_BEATS
  );
  if (includeCurrent && atBoundary) return beats;
  return beats + (atBoundary ? barBeats : barBeats - relative);
}
