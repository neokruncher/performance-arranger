import { AdapterError } from '../../core/adapter/adapter.js';
import {
  delay,
  LiveAdapterBase,
  transportAtBeat,
} from '../../device/src/lom-bridge/live-adapter-base.mjs';
import {
  RUNTIME_HANDOFF,
  readValidatedHandoff,
  requestRuntime,
} from './shell-runtime.mjs';

const REQUEST_TIMEOUT_MS = 12_000;
// A single request taking this long is a stall, not latency: transport reads
// measure p99 8ms (harness/live/rtt-stall-probe.mjs, 2026-09-02), and the
// stalls seen on a loaded machine came in ~1.07s quanta.
const STALL_THRESHOLD_MS = 250;
// Methods that deliberately wait inside the bridge. Their result reports how
// long the bridge itself waited (waitedMs); only the remainder is transport.
const LONG_POLL_METHODS = new Set(['witnessSlotStop']);

function asAdapterError(response, method) {
  return new AdapterError(
    response.body?.error ?? 'adapter.request',
    `real adapter command failed: ${method}`,
    response.body?.details ?? { status: response.status },
  );
}

export class RealLiveAdapter extends LiveAdapterBase {
  constructor(record, { pollMs = 30, source = 'ARR-Tone' } = {}) {
    super({ pollMs, slotTimeoutMs: 20_000 });
    this.record = record;
    this.source = source;
    this.transportTimer = null;
    this.transportPollBusy = false;
    // Every request that exceeded STALL_THRESHOLD_MS, so a proof that failed
    // can tell whether it was observing Live or waiting for the machine.
    this.stalls = [];
  }

  static async connect({ handoffFile = RUNTIME_HANDOFF, pollMs, source } = {}) {
    return new RealLiveAdapter(await readValidatedHandoff(handoffFile), { pollMs, source });
  }

  async command(method, ...args) {
    let response;
    const startedAt = Date.now();
    try {
      response = await requestRuntime(this.record, {
        method: 'POST',
        route: '/cmd',
        body: { method, args },
        timeoutMs: REQUEST_TIMEOUT_MS,
      });
    } catch (error) {
      throw new AdapterError(
        'adapter.request',
        `real adapter request failed: ${method}`,
        { cause: error.message },
      );
    } finally {
      const elapsedMs = Date.now() - startedAt;
      const waitedMs = LONG_POLL_METHODS.has(method)
        ? Math.max(0, Number(response?.body?.result?.waitedMs) || 0)
        : 0;
      if (elapsedMs - waitedMs > STALL_THRESHOLD_MS) {
        this.stalls.push({ method, elapsedMs, atIso: new Date(startedAt).toISOString() });
      }
    }
    if (response.status !== 200 || response.body?.ok !== true) {
      throw asAdapterError(response, method);
    }
    return response.body.result;
  }

  addMidiNotes(track, slot, notes) {
    return this.command('addMidiNotes', track, slot, notes);
  }

  createAudioClip(track, slot, options) {
    return this.command('createAudioClip', track, slot, options);
  }

  async createAudioTrack(name) {
    const created = await this.command('createAudioTrack', name);
    if (name === this.source) return created;
    return this.configureAudioTrack(name, this.source);
  }

  ensureStockDevice(name, deviceName) {
    return this.command('ensureStockDevice', name, deviceName);
  }

  getTrackMeter(name) {
    return this.command('getTrackMeter', name);
  }

  async waitForBeats(delta, { timeoutMs } = {}) {
    if (!(Number.isFinite(delta) && delta >= 0)) {
      throw new AdapterError('clock.delta', 'beat delta must be finite and non-negative');
    }
    const initial = await this.getTransport();
    const expectedMilliseconds = delta === 0 ? 0 : delta * 60_000 / initial.tempo;
    const deadline = Date.now() + (timeoutMs ?? Math.max(5_000, expectedMilliseconds * 2 + 2_000));
    while (Date.now() < deadline) {
      const current = await this.getTransport();
      if (current.beats >= initial.beats + delta - 1e-3) return current;
      await delay(this.pollMs);
    }
    throw new AdapterError('clock.timeout', 'transport did not advance by the requested beats', {
      delta,
      initialBeats: initial.beats,
    });
  }

  async onTransportTick(listener) {
    if (typeof listener !== 'function') {
      throw new AdapterError('observer.listener', 'listener must be a function');
    }
    if (!this.transportSnapshot) await this.getTransport();
    const subscription = { listener, busy: false };
    this.transportListeners.add(subscription);
    if (!this.transportTimer) {
      this.transportTimer = setInterval(() => {
        if (this.transportPollBusy || this.transportListeners.size === 0) return;
        this.transportPollBusy = true;
        void requestRuntime(this.record, {
          route: '/state',
          timeoutMs: 2_000,
        })
          .then((response) => {
            const transport = response.body?.state?.transport;
            const beats = Number(transport?.values?.[0]);
            if (response.status !== 200 || transport?.status !== 'ready' || !Number.isFinite(beats)) {
              throw new AdapterError(
                'transport.tick_state',
                'runtime did not expose a valid independent transport tick',
              );
            }
            return transportAtBeat(this.transportSnapshot, beats);
          })
          .then((transport) => this.notifyTransportListeners(transport))
          .catch(() => {})
          .finally(() => { this.transportPollBusy = false; });
      }, this.pollMs);
      this.transportTimer.unref?.();
    }
    return () => {
      this.transportListeners.delete(subscription);
      if (this.transportListeners.size === 0 && this.transportTimer) {
        clearInterval(this.transportTimer);
        this.transportTimer = null;
      }
    };
  }
}
