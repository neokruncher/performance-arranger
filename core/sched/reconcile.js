import { createAssetBindings } from '../assets/assets.js';
import { AdapterError } from '../adapter/adapter.js';
import { MonitorController } from './monitor.js';
import { sourceBankDisplayLabel } from '../setup/source-routing.js';

export function voiceTrackName(source, voice) {
  return `ARR-${source}-V${voice}`;
}

export function scratchTrackName(source) {
  return `ARR-${source}-Scratch`;
}

function requireRigTrack(bindingTable, rigId) {
  const track = bindingTable?.[rigId]?.expectedName;
  if (!track) {
    throw new AdapterError('binding.missing', 'compiled song references an uncached Rig track', {
      rigId,
    });
  }
  return track;
}

// S3c: automation is authored by Source alias (`Guitar/volume`,
// `Guitar/send/Reverb`, `Guitar/macro/Brightness`), so a Source moved to
// another Source Bank entry keeps its rows. Every target the Song uses is
// mapped onto the track its Source is bound to; the longest alias wins, so
// `Guitar 2/…` is never read as `Guitar`.
function sourceAutomationParams(compiled, sources) {
  const aliases = Object.keys(sources).sort((left, right) => right.length - left.length);
  const params = {};
  for (const event of compiled.parts.flatMap(({ events }) => events)) {
    if (!['setParam', 'rampParam'].includes(event.kind) || typeof event.target !== 'string') continue;
    const alias = aliases.find((candidate) => event.target.startsWith(`${candidate}/`));
    if (alias) params[event.target] = `${sources[alias].track}${event.target.slice(alias.length)}`;
  }
  return params;
}

/** Bind a compiled fixed-pool song to exact tracks and absolute Session rows. */
export function createFixedRuntimeBindings(compiled, {
  songBank,
  bindingTable,
  rigPlan,
  parameterTargets = {},
} = {}) {
  if (!compiled?.laneMap || !songBank || !rigPlan?.tracks) {
    throw new AdapterError(
      'binding.fixed',
      'fixed runtime binding requires a compiled lane map, song bank, and Rig plan',
    );
  }
  const loops = {};
  for (const [source, assignments] of Object.entries(compiled.laneMap)) {
    loops[source] = {};
    for (const [loop, assignment] of Object.entries(assignments)) {
      const absolute = songBank.captureSlots.find((slot) => (
        slot.source === source && slot.loop === loop && slot.laneId === assignment.laneId
      ));
      if (!absolute) {
        throw new AdapterError('binding.slot_missing', 'compiled Loop has no absolute capture slot', {
          songId: compiled.song.id,
          source,
          loop,
          laneId: assignment.laneId,
        });
      }
      // Series TV: the loop's transposed variants, one declared slot each on
      // the same lane; the engine launches `variants[event.variantKey]`.
      const variants = Object.fromEntries(Object.entries(compiled.variantMap?.[source]?.[loop] ?? {})
        .map(([key, variant]) => {
          const row = (songBank.variantSlots ?? []).find((slot) => (
            slot.source === source && slot.loop === loop && slot.variantKey === key
          ));
          if (!row) {
            throw new AdapterError('binding.slot_missing', 'compiled variant has no absolute slot', {
              songId: compiled.song.id, source, loop, variantKey: key,
            });
          }
          return [key, {
            laneId: variant.laneId,
            localSlot: variant.slot,
            slot: row.slot,
            stopSlot: songBank.stopSlots[variant.laneId],
            name: variant.name,
            transpose: { ...variant.transpose },
            key: variant.key ? { ...variant.key } : null,
          }];
        }));
      loops[source][loop] = {
        laneId: assignment.laneId,
        localSlot: assignment.slot,
        slot: absolute.slot,
        stopSlot: songBank.stopSlots[assignment.laneId],
        track: requireRigTrack(bindingTable, assignment.laneId),
        variants,
      };
    }
  }
  const sourceSpecs = new Map(rigPlan.tracks.map((track) => [track.alias, track]));
  const sources = Object.fromEntries(Object.entries(compiled.sourceBindings).map(([
    source,
    assignment,
  ]) => {
    const spec = sourceSpecs.get(assignment.sourceBankId) ?? {};
    return [source, {
      sourceBankId: assignment.sourceBankId,
      track: requireRigTrack(bindingTable, assignment.sourceBankId),
      laneIds: [...assignment.laneIds],
      ...(spec.captureInputRouting ? { captureInputRouting: spec.captureInputRouting } : {}),
      ...(spec.captureInputSubRouting
        ? { captureInputSubRouting: spec.captureInputSubRouting }
        : {}),
      ...(spec.preparedState ? { preparedState: spec.preparedState } : {}),
      sourceBankLabel: sourceBankDisplayLabel(spec),
      idleInputRouting: spec.idleInputRouting ?? 'No Input',
    }];
  }));
  const scratch = Object.fromEntries(compiled.song.sources.map(({ alias }) => [
    alias,
    (songBank.rerecordSlots ?? []).filter(({ source }) => source === alias).map((slot) => ({
      laneId: slot.laneId,
      localSlot: slot.localSlot,
      slot: slot.slot,
      stopSlot: songBank.stopSlots[slot.laneId],
      track: requireRigTrack(bindingTable, slot.laneId),
    })),
  ]));
  const assets = Object.fromEntries(compiled.song.assets.map((asset) => {
    const slot = compiled.assetBindings?.[asset.alias];
    if (!slot) {
      throw new AdapterError('binding.asset_slot_missing', 'compiled Asset has no prepared slot', {
        songId: compiled.song.id,
        asset: asset.alias,
      });
    }
    return [asset.alias, {
      laneId: slot.laneId,
      slot: slot.slot,
      preparedId: slot.preparedId,
      stopSlot: rigPlan.assetStopSlot,
      track: requireRigTrack(bindingTable, slot.laneId),
      label: slot.label,
      ...(slot.fileIdentity !== undefined ? { fileIdentity: slot.fileIdentity } : {}),
      kind: asset.kind,
      quantization: asset.quantization,
    }];
  }));
  const roleTracks = (role) => rigPlan.tracks.filter((track) => track.role === role).map((track) => ({
    id: track.alias,
    type: track.type,
    track: requireRigTrack(bindingTable, track.alias),
    ...(track.captureInputRouting ? { captureInputRouting: track.captureInputRouting } : {}),
    ...(track.captureInputSubRouting
      ? { captureInputSubRouting: track.captureInputSubRouting }
      : {}),
    ...(track.idleInputRouting ? { idleInputRouting: track.idleInputRouting } : {}),
    ...((track.role === 'Asset' ? rigPlan.assetStopSlot : songBank.stopSlots[track.alias]) !== undefined
      ? { stopSlot: track.role === 'Asset' ? rigPlan.assetStopSlot : songBank.stopSlots[track.alias] }
      : {}),
  }));
  const [songBus] = roleTracks('Song-Bus');
  const [showPrint] = roleTracks('Show-Print');
  const rig = {
    loopLanes: roleTracks('Loop'),
    assetLanes: roleTracks('Asset'),
    sourceBank: roleTracks('Source'),
    songBus,
    showPrint,
    // Series CY3: an Asset lane's content window, rows 0..n-1; Panic reads
    // back those rows and the Clip stop slot after its Set-wide stop.
    ...(Number.isInteger(rigPlan.assetContentSlots) ? { assetContentSlots: rigPlan.assetContentSlots } : {}),
  };
  return {
    mode: 'fixed',
    songId: compiled.song.id,
    bank: songBank,
    loops,
    scratch,
    assets,
    sources,
    params: {
      ...(songBus ? {
        'Song Volume': `${songBus.track}/Volume`,
        'Song Bus/volume': `${songBus.track}/volume`,
      } : {}),
      'Main/volume': 'Main/volume',
      ...sourceAutomationParams(compiled, sources),
      ...parameterTargets,
    },
    rig,
  };
}

export function createRuntimeBindings(compiled, options = {}) {
  if (compiled?.laneMap) return createFixedRuntimeBindings(compiled, options);
  const {
    voiceTrack = voiceTrackName,
    scratchTrack = scratchTrackName,
  } = options;
  const loops = {};
  const scratch = {};
  for (const [source, assignments] of Object.entries(compiled.voiceMap)) {
    loops[source] = Object.fromEntries(Object.entries(assignments).map(([loop, assignment]) => [
      loop,
      { ...assignment, track: voiceTrack(source, assignment.voice) },
    ]));
    scratch[source] = compiled.scratchBySource[source]
      ? { ...compiled.scratchBySource[source], track: scratchTrack(source) }
      : null;
  }
  return { loops, scratch, assets: createAssetBindings(compiled.song.assets) };
}

export async function reconcileState(adapter, bindings, desiredState, { monitor } = {}) {
  const missingLoops = [];
  for (const [source, sourceState] of Object.entries(desiredState.sources)) {
    const desired = new Set(sourceState.playing);
    const stopTracks = new Set();
    for (const [loop, assignment] of Object.entries(bindings.loops[source] ?? {})) {
      const slot = await adapter.getSlot(assignment.track, assignment.slot);
      if (desired.has(loop)) {
        if (!slot.hasClip) missingLoops.push({ source, loop });
        else if (!slot.isPlaying) {
          await adapter.fireSlot(assignment.track, assignment.slot, { quantization: 'bar' });
        }
      } else if (slot.isPlaying || slot.isRecording || slot.isTriggered) {
        stopTracks.add(assignment.track);
      }
    }
    for (const track of stopTracks) {
      const stopSlot = Object.values(bindings.loops[source] ?? {})
        .find((assignment) => assignment.track === track)?.stopSlot ?? 0;
      await adapter.queueStopTrack(track, stopSlot, { quantization: 'bar' });
    }
  }
  // Use the caller's live controller when provided so an active capture
  // overlay is respected; a fresh controller would silently close its gate.
  const monitorController = monitor ?? new MonitorController({
    adapter,
    sourceInputs: bindings.sources,
  });
  await monitorController.setAll(Object.fromEntries(Object.entries(desiredState.sources).map(([
    source,
    sourceState,
  ]) => [source, sourceState.monitor])));
  for (const [target, value] of Object.entries(desiredState.params)) {
    await adapter.setParam(bindings.params?.[target] ?? target, value);
  }
  for (const [target, enabled] of Object.entries(desiredState.devices)) {
    await adapter.setDeviceOn(target, enabled);
  }
  const missingAssets = [];
  const desiredAssetsByLane = new Map();
  for (const [alias, state] of Object.entries(desiredState.assets ?? {})) {
    if (!state.playing) continue;
    const binding = bindings.assets?.[alias];
    if (binding) desiredAssetsByLane.set(binding.laneId, { alias, binding });
  }
  const assetsByLane = new Map();
  for (const [alias, binding] of Object.entries(bindings.assets ?? {})) {
    if (!assetsByLane.has(binding.laneId)) assetsByLane.set(binding.laneId, []);
    assetsByLane.get(binding.laneId).push({ alias, binding });
  }
  for (const [laneId, candidates] of assetsByLane) {
    const desired = desiredAssetsByLane.get(laneId);
    if (desired) {
      const slot = await adapter.getSlot(desired.binding.track, desired.binding.slot);
      if (!slot.hasClip) missingAssets.push({ asset: desired.alias, preparedId: desired.binding.preparedId });
      else if (!slot.isPlaying) {
        await adapter.fireSlot(desired.binding.track, desired.binding.slot, { quantization: 'bar' });
      }
      continue;
    }
    let active = false;
    for (const { binding } of candidates) {
      const slot = await adapter.getSlot(binding.track, binding.slot);
      if (slot.isPlaying || slot.isRecording || slot.isTriggered) active = true;
    }
    if (active) {
      const [first] = candidates;
      await adapter.queueStopTrack(first.binding.track, first.binding.stopSlot, {
        quantization: 'bar',
      });
    }
  }
  return { missingLoops, missingAssets };
}
