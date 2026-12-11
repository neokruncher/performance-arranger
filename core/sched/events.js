export const PERFORMANCE_STATES = Object.freeze([
  'Idle',
  'Preflight',
  'Ready',
  'CountIn',
  'Running',
  'Paused',
  'Holding',
  'Transitioning',
  'Complete',
  'Panic',
]);

// A long-looping performance emits events indefinitely; the retained log is
// for tests and diagnostics, so it keeps a bounded window rather than
// growing for the life of the song (live consumers use subscribe()).
const RETAINED_EVENT_LIMIT = 5_000;

export class HudEventLog {
  constructor() {
    this.events = [];
    this.listeners = new Set();
  }

  emit(type, payload = {}, beat = 0) {
    const event = { type, beat, ...payload };
    this.events.push(event);
    if (this.events.length > RETAINED_EVENT_LIMIT) {
      this.events.splice(0, this.events.length - RETAINED_EVENT_LIMIT);
    }
    for (const listener of this.listeners) listener({ ...event });
    return { ...event };
  }

  subscribe(listener) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
}
