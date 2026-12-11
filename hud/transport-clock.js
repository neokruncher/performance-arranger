export const MOVING_TRANSPORT_STATES = Object.freeze([
  'CountIn',
  'Running',
  'Transitioning',
]);

export const TRANSPORT_CLOCK_MAX_SLEW_FRACTION = 0.25;

const MOVING_STATE_SET = new Set(MOVING_TRANSPORT_STATES);

function finiteBpm(value) {
  const bpm = Number(value);
  return bpm > 0 && Number.isFinite(bpm) ? bpm : null;
}

function clamp(value, minimum, maximum) {
  return Math.min(maximum, Math.max(minimum, value));
}

export class TransportClock {
  constructor({
    monotonicNow = () => performance.now(),
    unixNow = () => Date.now(),
    maxSlewFraction = TRANSPORT_CLOCK_MAX_SLEW_FRACTION,
  } = {}) {
    if (!(maxSlewFraction >= 0 && maxSlewFraction < 1)) {
      throw new TypeError('maxSlewFraction must be between zero and one');
    }
    this.monotonicNow = monotonicNow;
    this.unixNow = unixNow;
    this.maxSlewFraction = maxSlewFraction;
    this.beat = null;
    this.anchorMonotonicMs = monotonicNow();
    this.bpm = null;
    this.moving = false;
    this.residualBeats = 0;
    this.lastObservedAtUnixMs = null;
    this.receiptAgeMs = null;
    this.bpmSamplePending = false;
  }

  advance(monotonicMs = this.monotonicNow()) {
    const elapsedMs = Math.max(0, monotonicMs - this.anchorMonotonicMs);
    if (Number.isFinite(this.beat) && this.moving && this.bpm) {
      const forwardBeats = elapsedMs * this.bpm / 60_000;
      const correctionLimit = forwardBeats * this.maxSlewFraction;
      const correction = clamp(
        this.residualBeats,
        -correctionLimit,
        correctionLimit,
      );
      this.beat += forwardBeats + correction;
      this.residualBeats -= correction;
    }
    this.anchorMonotonicMs = monotonicMs;
  }

  setView({ performanceState, bpm }) {
    this.advance();
    const nextBpm = finiteBpm(bpm);
    if (this.bpm && nextBpm && Math.abs(nextBpm - this.bpm) > 1e-7) {
      this.bpmSamplePending = true;
    }
    this.bpm = nextBpm;
    this.moving = MOVING_STATE_SET.has(performanceState);
    if (!this.moving) this.residualBeats = 0;
  }

  accept({ beat: beatValue, observedAtUnixMs: observedValue, discontinuity } = {}) {
    const beat = Number(beatValue);
    const observedAtUnixMs = Number(observedValue);
    if (!Number.isFinite(beat) || !Number.isFinite(observedAtUnixMs)) return false;
    if (
      Number.isFinite(this.lastObservedAtUnixMs)
      && observedAtUnixMs < this.lastObservedAtUnixMs
    ) return false;

    const monotonicMs = this.monotonicNow();
    this.advance(monotonicMs);
    const receiptAgeMs = Math.max(0, this.unixNow() - observedAtUnixMs);
    const targetBeat = beat + (
      this.moving && this.bpm ? receiptAgeMs * this.bpm / 60_000 : 0
    );
    const snap = (
      !Number.isFinite(this.beat)
      || !this.moving
      || Boolean(discontinuity)
      || this.bpmSamplePending
    );
    if (snap) {
      this.beat = targetBeat;
      this.residualBeats = 0;
    } else {
      this.residualBeats = targetBeat - this.beat;
    }
    this.anchorMonotonicMs = monotonicMs;
    this.lastObservedAtUnixMs = observedAtUnixMs;
    this.receiptAgeMs = receiptAgeMs;
    this.bpmSamplePending = false;
    return true;
  }

  value() {
    this.advance();
    return this.beat;
  }

  diagnostics() {
    this.advance();
    return {
      beat: this.beat,
      moving: this.moving,
      bpm: this.bpm,
      receiptAgeMs: this.receiptAgeMs,
      residualBeats: this.residualBeats,
      observedAtUnixMs: this.lastObservedAtUnixMs,
    };
  }
}
