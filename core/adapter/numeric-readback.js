/**
 * Live numeric setters can return IEEE-754 float32-rounded values. The default
 * 1e-7 absolute tolerance matches parameter and track-volume bridge writes;
 * tempo passes its bridge-matched 1e-5 tolerance explicitly. Every variant
 * rejects non-finite values.
 */
export const NUMERIC_READBACK_ABSOLUTE_TOLERANCE = 1e-7;
export const TEMPO_READBACK_ABSOLUTE_TOLERANCE = 1e-5;

export function numericReadbackMatches(
  actual,
  requested,
  absoluteTolerance = NUMERIC_READBACK_ABSOLUTE_TOLERANCE,
) {
  return Number.isFinite(actual)
    && Number.isFinite(requested)
    && Number.isFinite(absoluteTolerance)
    && absoluteTolerance >= 0
    && Math.abs(actual - requested) <= absoluteTolerance;
}
