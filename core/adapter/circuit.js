import { AdapterError } from './adapter.js';

const TIMEOUT_CODES = new Set(['adapter.timeout']);

// Bridge circuit-breaker (C11 remediation F1). Sequential commands against a
// stalled bridge each consume the full per-command timeout, so an N-command
// recovery path pends for N x budget while the transport lock is held. The
// circuit bounds that: consecutive timeouts trip it open, open fails fast
// with `adapter.unhealthy`, and a successful probe closes it again. Slow but
// succeeding commands never count — only genuine timeouts do.
export function createBridgeCircuit({ send, probe, tripAfter = 2 }) {
  if (typeof send !== 'function') throw new TypeError('circuit send must be a function');
  if (typeof probe !== 'function') throw new TypeError('circuit probe must be a function');
  if (!(Number.isInteger(tripAfter) && tripAfter >= 1)) {
    throw new TypeError('tripAfter must be a positive integer');
  }
  let state = 'closed';
  let consecutiveTimeouts = 0;
  let probing = null;
  const openListeners = new Set();

  const trip = (error) => {
    if (state === 'open') return;
    state = 'open';
    for (const listener of openListeners) {
      try {
        listener(error);
      } catch {
        // Listeners must never break command dispatch.
      }
    }
  };

  const recordSuccess = () => {
    consecutiveTimeouts = 0;
    state = 'closed';
  };

  const recordFailure = (error) => {
    if (!TIMEOUT_CODES.has(error?.code)) {
      consecutiveTimeouts = 0;
      return;
    }
    consecutiveTimeouts += 1;
    if (consecutiveTimeouts >= tripAfter) trip(error);
  };

  return {
    get state() { return state; },
    get consecutiveTimeouts() { return consecutiveTimeouts; },
    onOpen(listener) {
      openListeners.add(listener);
      return () => openListeners.delete(listener);
    },
    async send(command, options) {
      if (state === 'open') {
        throw new AdapterError('adapter.unhealthy', 'Live bridge is unresponsive; command failed fast', {
          method: command?.method,
        });
      }
      try {
        const result = await send(command, options);
        recordSuccess();
        return result;
      } catch (error) {
        recordFailure(error);
        throw error;
      }
    },
    async probeNow() {
      if (probing) return probing;
      probing = (async () => {
        try {
          const result = await probe();
          recordSuccess();
          return result;
        } finally {
          probing = null;
        }
      })();
      return probing;
    },
  };
}
