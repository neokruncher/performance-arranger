import { AdapterError } from '../../../core/adapter/adapter.js';
import { LiveAdapterBase, transportAtBeat } from './live-adapter-base.mjs';

export class RuntimeLiveAdapter extends LiveAdapterBase {
  constructor(request, { pollMs = 30 } = {}) {
    if (typeof request !== 'function') {
      throw new AdapterError('adapter.request', 'runtime adapter requires a bridge request function');
    }
    super({ pollMs, slotTimeoutMs: 30_000 });
    this.request = request;
  }

  command(method, ...args) {
    return this.request({ method, args });
  }

  async onTransportTick(listener) {
    if (typeof listener !== 'function') {
      throw new AdapterError('observer.listener', 'listener must be a function');
    }
    if (!this.transportSnapshot) await this.getTransport();
    const subscription = { listener, busy: false };
    this.transportListeners.add(subscription);
    return () => this.transportListeners.delete(subscription);
  }

  emitTransportTick(beats) {
    if (!this.transportSnapshot || !Number.isFinite(beats)) return false;
    const transport = transportAtBeat(this.transportSnapshot, beats);
    this.transportSnapshot = transport;
    this.notifyTransportListeners(transport);
    return true;
  }
}
