import { AdapterError } from '../adapter/adapter.js';

export function assetTrackName(alias) {
  return `ARR-Asset-${alias}`;
}

// The legacy (schema-1, voice-per-track) binding. S3b: an Asset launch is a
// block whose end is its stop, so its track keeps a Stop Button in the slot
// after the clip, as a Loop voice track does in slot 0.
export function createAssetBindings(assets) {
  return Object.fromEntries(assets.map((asset) => [asset.alias, {
    track: assetTrackName(asset.alias),
    slot: 0,
    stopSlot: 1,
    kind: asset.kind,
    quantization: asset.quantization,
  }]));
}

export class AssetLauncher {
  constructor({ adapter, assets, bindings, hud }) {
    this.adapter = adapter;
    this.assets = new Map(assets.map((asset) => [asset.alias, { ...asset }]));
    this.bindings = bindings;
    this.hud = hud;
  }

  resolve(alias) {
    const asset = this.assets.get(alias);
    const binding = this.bindings[alias];
    if (!asset || !binding) {
      throw new AdapterError('asset.missing', `asset is not bound: ${alias}`, { asset: alias });
    }
    return { asset, binding };
  }

  async fire(alias, { planned = false, launchGuard = {} } = {}) {
    const { asset, binding } = this.resolve(alias);
    const quantization = planned ? 'bar' : asset.quantization;
    const readback = await this.adapter.fireSlot(binding.track, binding.slot, {
      quantization,
      ...launchGuard,
    });
    this.hud?.emit(planned ? 'assetQueued' : 'manualAsset', {
      asset: alias,
      kind: asset.kind,
      quantization,
      readback,
    }, readback.requestedAtBeat);
    return readback;
  }

  async firePlanned(alias, options = {}) {
    return this.fire(alias, { ...options, planned: true });
  }

  async firePlannedBatch(aliases, { launchGuards = [] } = {}) {
    if (!Array.isArray(aliases) || aliases.length === 0) {
      throw new AdapterError('asset.batch', 'planned Asset batch must not be empty');
    }
    if (launchGuards.length > 0 && launchGuards.length !== aliases.length) {
      throw new AdapterError('asset.batch_guard', 'planned Asset guards must match the batch', {
        aliases: aliases.length,
        launchGuards: launchGuards.length,
      });
    }
    const resolved = aliases.map((alias) => ({ alias, ...this.resolve(alias) }));
    const readbacks = typeof this.adapter.fireSlots === 'function'
      ? await this.adapter.fireSlots(resolved.map(({ binding }, index) => ({
        track: binding.track,
        slot: binding.slot,
        options: { quantization: 'bar', ...(launchGuards[index] ?? {}) },
      })))
      : await Promise.all(resolved.map(({ binding }, index) => this.adapter.fireSlot(
        binding.track,
        binding.slot,
        { quantization: 'bar', ...(launchGuards[index] ?? {}) },
      )));
    if (readbacks.length !== resolved.length) {
      throw new AdapterError('asset.batch_readback', 'planned Asset batch read-back is incomplete', {
        requested: resolved.length,
        actual: readbacks.length,
      });
    }
    for (const [index, { alias, asset }] of resolved.entries()) {
      this.hud?.emit('assetQueued', {
        asset: alias,
        kind: asset.kind,
        quantization: 'bar',
        readback: readbacks[index],
      }, readbacks[index]?.requestedAtBeat);
    }
    return readbacks;
  }

  async fireManual(alias) {
    return this.fire(alias, { planned: false });
  }

  async stop(alias, { planned = true } = {}) {
    const { asset, binding } = this.resolve(alias);
    if (!Number.isInteger(binding.stopSlot)) {
      throw new AdapterError('asset.stop_slot', `asset has no reserved Stop row: ${alias}`, {
        asset: alias,
      });
    }
    const quantization = planned ? 'bar' : asset.quantization;
    const readback = await this.adapter.queueStopTrack(binding.track, binding.stopSlot, {
      quantization,
    });
    this.hud?.emit(planned ? 'assetStopQueued' : 'manualAssetStop', {
      asset: alias,
      kind: asset.kind,
      quantization,
      readback,
    }, readback.requestedAtBeat);
    return readback;
  }
}
