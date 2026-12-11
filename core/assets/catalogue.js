import { AdapterError } from '../adapter/adapter.js';
import { sameAssetMedia } from './media-identity.js';

function requireLaneSlot(laneId, slot) {
  if (typeof laneId !== 'string' || laneId.trim().length === 0) {
    throw new AdapterError('asset.binding_lane', 'Prerecorded Clip lane ID must be non-empty');
  }
  if (!Number.isInteger(slot) || slot < 0) {
    throw new AdapterError('asset.binding_slot', 'Prerecorded Clip slot must be a non-negative integer', {
      laneId,
      slot,
    });
  }
}

/** Stable prepared identity. Clip names are deliberately not part of the ID. */
export function preparedAssetId(laneId, slot) {
  requireLaneSlot(laneId, slot);
  return `${laneId}:${slot}`;
}

/** Resolve canonical schema-v2 Asset references by explicit stable identity. */
export function resolvePreparedAssetBindings(assets, { rig } = {}) {
  const bindings = {};
  for (const asset of assets ?? []) {
    const laneId = asset.laneId;
    if (asset.slot === undefined) {
      throw new AdapterError(
        'asset.binding_slot_missing',
        'Prerecorded Clip requires an explicit stable slot',
        { asset: asset.alias, laneId },
      );
    }
    const slot = asset.slot;
    requireLaneSlot(laneId, slot);
    if (Number.isInteger(rig?.assetContentSlots) && slot >= rig.assetContentSlots) {
      throw new AdapterError(
        'asset.binding_capacity',
        'Prerecorded Clip slot is outside the managed content window',
        { asset: asset.alias, laneId, slot, capacity: rig.assetContentSlots },
      );
    }
    const derivedId = preparedAssetId(laneId, slot);
    if (typeof asset.preparedId !== 'string' || asset.preparedId.trim().length === 0) {
      throw new AdapterError(
        'asset.binding_id_missing',
        'Prerecorded Clip requires an explicit stable ID',
        { asset: asset.alias, laneId, slot },
      );
    }
    if (asset.preparedId !== derivedId) {
      throw new AdapterError('asset.binding_id', 'Prerecorded Clip ID does not match lane and slot', {
        asset: asset.alias,
        expected: derivedId,
        actual: asset.preparedId,
      });
    }
    bindings[asset.alias] = {
      preparedId: derivedId,
      laneId,
      slot,
      label: asset.label ?? asset.alias,
      ...(asset.fileIdentity !== undefined ? { fileIdentity: asset.fileIdentity } : {}),
      kind: asset.kind,
      quantization: asset.quantization,
      legacy: false,
    };
  }
  return bindings;
}

export function createPreparedAssetCatalogue(inventory, { generation = 0 } = {}) {
  const descriptors = Array.isArray(inventory) ? inventory : inventory?.descriptors;
  if (!Array.isArray(descriptors)) {
    throw new AdapterError('asset.catalogue_inventory', 'Prerecorded Prerecorded Clip list requires inventory');
  }
  const entries = descriptors.filter(({ hasClip }) => hasClip).map((descriptor) => {
    requireLaneSlot(descriptor.laneId, descriptor.slot);
    return {
      id: preparedAssetId(descriptor.laneId, descriptor.slot),
      laneId: descriptor.laneId,
      track: descriptor.track,
      slot: descriptor.slot,
      label: descriptor.name,
      fileIdentitySupported: descriptor.fileIdentitySupported === true,
      fileIdentity: descriptor.fileIdentitySupported === true
        ? descriptor.fileIdentity
        : null,
    };
  }).sort((left, right) => (
    left.laneId.localeCompare(right.laneId) || left.slot - right.slot
  ));
  return {
    generation,
    rigId: Array.isArray(inventory) ? undefined : inventory?.rigId,
    entries,
  };
}

export function reconcilePreparedAssetReferences(assets, catalogue, { rig } = {}) {
  const bindings = resolvePreparedAssetBindings(assets, { rig });
  const entries = new Map((catalogue?.entries ?? []).map((entry) => [entry.id, entry]));
  const issues = [];
  const references = Object.fromEntries(Object.entries(bindings).map(([alias, binding]) => {
    const discovered = entries.get(binding.preparedId);
    let status = 'ready';
    if (!discovered) {
      status = 'missing';
      issues.push({
        code: 'asset.missing',
        message: `Prerecorded Clip ${alias} is missing from ${binding.preparedId}`,
        details: { asset: alias, preparedId: binding.preparedId },
      });
    } else if (binding.fileIdentity !== undefined) {
      if (!discovered.fileIdentitySupported) {
        status = 'identity_unavailable';
        issues.push({
          code: 'asset.identity_unavailable',
          message: `Prerecorded Clip ${alias} cannot verify its file identity`,
          details: { asset: alias, preparedId: binding.preparedId },
        });
      } else if (!sameAssetMedia(binding.fileIdentity, discovered.fileIdentity)) {
        status = 'changed';
        issues.push({
          code: 'asset.changed',
          message: `Prerecorded Clip ${alias} contains different media`,
          details: {
            asset: alias,
            preparedId: binding.preparedId,
            expected: binding.fileIdentity,
            actual: discovered.fileIdentity,
          },
        });
      }
    }
    return [alias, {
      ...binding,
      status,
      ...(discovered ? {
        track: discovered.track,
        resolvedLabel: discovered.label,
        fileIdentitySupported: discovered.fileIdentitySupported,
        discoveredFileIdentity: discovered.fileIdentity,
      } : {}),
    }];
  }));
  return {
    ok: issues.length === 0,
    generation: catalogue?.generation ?? null,
    references,
    issues,
  };
}

/** Explicitly adopt one discovered slot and its current media fingerprint. */
export function remapPreparedAsset(asset, entry) {
  if (!entry || typeof entry.id !== 'string') {
    throw new AdapterError('asset.remap_target', 'Prerecorded Clip remap target is invalid');
  }
  const expectedId = preparedAssetId(entry.laneId, entry.slot);
  if (entry.id !== expectedId) {
    throw new AdapterError('asset.remap_id', 'Prerecorded Clip remap target has inconsistent identity');
  }
  const { fileIdentity: _previousFileIdentity, ...withoutFileIdentity } = asset;
  return {
    ...withoutFileIdentity,
    preparedId: entry.id,
    laneId: entry.laneId,
    slot: entry.slot,
    label: entry.label,
    ...(entry.fileIdentitySupported ? { fileIdentity: entry.fileIdentity } : {}),
  };
}
