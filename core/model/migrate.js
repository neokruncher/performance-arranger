import { compileSong } from '../compile/compile.js';
import { STANDARD_RIG_PROFILE, STANDARD_RIG_TRACK_ALIASES } from '../setup/rig-profile.js';
import { normalizePlan } from './normalize.js';
import { validatePlan } from './schema.js';

function clone(value) {
  if (Array.isArray(value)) return value.map(clone);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, child]) => [key, clone(child)]));
  }
  return value;
}

function persistedTrack(entry, { source = false } = {}) {
  const captureInputRouting = entry.captureInputRouting ?? entry.inputRouting;
  const captureInputSubRouting = entry.captureInputSubRouting ?? entry.inputSubRouting;
  return {
    id: entry.id,
    type: entry.type,
    trackAlias: entry.trackAlias,
    ...(source && entry.inputRouting ? { inputRouting: entry.inputRouting } : {}),
    ...(source && entry.inputSubRouting ? { inputSubRouting: entry.inputSubRouting } : {}),
    ...(source && captureInputRouting ? { captureInputRouting } : {}),
    ...(source && captureInputSubRouting ? { captureInputSubRouting } : {}),
    ...(source && entry.outputRouting ? { outputRouting: entry.outputRouting } : {}),
    ...(source && entry.preparedState ? { preparedState: entry.preparedState } : {}),
  };
}

export function planRigFromProfile(rig = STANDARD_RIG_PROFILE) {
  return {
    id: rig.id,
    assetContentSlots: rig.assetContentSlots,
    assetStopSlot: rig.assetStopSlot,
    loopLanes: rig.loopLanes.map((entry) => persistedTrack(entry)),
    assetLanes: rig.assetLanes.map((entry) => persistedTrack(entry)),
    sourceBank: rig.sourceBank.map((entry) => persistedTrack(entry, { source: true })),
    songBus: persistedTrack(rig.songBus),
    control: persistedTrack(rig.control),
    ...(rig.showPrint ? { showPrint: persistedTrack(rig.showPrint) } : {}),
  };
}

const STANDARD_FAMILY_ID = /^standard-/u;

function standardFamilyEntries(rig) {
  return [
    rig.control, rig.songBus, rig.showPrint,
    ...(Array.isArray(rig.loopLanes) ? rig.loopLanes : [null]),
    ...(Array.isArray(rig.assetLanes) ? rig.assetLanes : [null]),
    ...(Array.isArray(rig.sourceBank) ? rig.sourceBank : [null]),
  ].filter((entry) => entry !== undefined);
}

/**
 * Is this persisted rig an earlier cut of the standard profile — the same
 * family (`standard-…`) whose every track id the current profile still
 * names — rather than a custom rig?
 */
export function isStandardFamilyRig(rig) {
  if (!rig || typeof rig !== 'object' || Array.isArray(rig)) return false;
  if (typeof rig.id !== 'string' || !STANDARD_FAMILY_ID.test(rig.id)) return false;
  return standardFamilyEntries(rig).every((entry) => (
    entry && typeof entry === 'object' && Object.hasOwn(STANDARD_RIG_TRACK_ALIASES, entry.id)
  ));
}

/**
 * S2a (maintainer, 2026-09-08: no backward compatibility for the profile). A Set
 * persisted under an earlier cut of the standard profile — `standard-8x8`
 * with eight Sources, or the eight-lane cut of `standard-4a6m` before the
 * MIDI lanes grew to eight (2026-09-19) — loads as the current one: ids,
 * aliases and lane counts come from `STANDARD_RIG_PROFILE`, every per-entry
 * field a Set saved (capture routing, prepared state, output routing) is
 * carried over by track id, and the grown tracks arrive bare so provisioning
 * creates them on first bind. The profile is the source of truth for every
 * standard-family rig: a persisted rig naming every track the profile names
 * is current and returned unchanged, whatever its id; a rig outside the
 * family is returned unchanged.
 */
export function upgradeStandardRig(rig) {
  if (!isStandardFamilyRig(rig)) return rig;
  // ARR-Print is the one optional rig track: a Set saved without it has
  // print disabled, not an older profile.
  const persistedIds = new Set(standardFamilyEntries(rig).map(({ id }) => id));
  const current = rig.id === STANDARD_RIG_PROFILE.id
    && Object.keys(STANDARD_RIG_TRACK_ALIASES)
      .filter((id) => id !== STANDARD_RIG_PROFILE.showPrint?.id)
      .every((id) => persistedIds.has(id));
  if (current) return rig;
  const persisted = new Map(standardFamilyEntries(rig).map((entry) => [entry.id, entry]));
  const carry = (entry) => {
    const { id, type, trackAlias, ...fields } = persisted.get(entry.id) ?? {};
    return { ...entry, ...fields };
  };
  const { showPrint, ...upgraded } = planRigFromProfile(STANDARD_RIG_PROFILE);
  return {
    ...upgraded,
    loopLanes: upgraded.loopLanes.map(carry),
    assetLanes: upgraded.assetLanes.map(carry),
    sourceBank: upgraded.sourceBank.map(carry),
    songBus: carry(upgraded.songBus),
    control: carry(upgraded.control),
    ...(showPrint && rig.showPrint ? { showPrint: carry(showPrint) } : {}),
  };
}

function migrationIssue(path, code, message, details) {
  return { path, code, message, ...(details ? { details } : {}) };
}

function migrateSong(song, songIndex, rig, issues) {
  const compiled = compileSong(song, { schemaVersion: 1 });
  const lanePools = {
    audio: rig.loopLanes.filter(({ type }) => type === 'audio'),
    midi: rig.loopLanes.filter(({ type }) => type === 'midi'),
  };
  const bankPools = {
    audio: rig.sourceBank.filter(({ type }) => type === 'audio'),
    midi: rig.sourceBank.filter(({ type }) => type === 'midi'),
  };
  const laneCursor = { audio: 0, midi: 0 };
  const bankCursor = { audio: 0, midi: 0 };
  const sourceGroups = new Map();
  const loopOwners = new Map();
  const sources = song.sources.flatMap((source, sourceIndex) => {
    const path = `$.songs[${songIndex}].sources[${sourceIndex}]`;
    const assignments = compiled.voiceMap[source.alias] ?? {};
    const required = Math.max(
      1,
      ...Object.values(assignments).map(({ voice }) => voice),
    );
    const lanes = lanePools[source.type].slice(
      laneCursor[source.type],
      laneCursor[source.type] + required,
    );
    const bank = bankPools[source.type][bankCursor[source.type]];
    laneCursor[source.type] += required;
    bankCursor[source.type] += 1;
    if (lanes.length !== required) {
      issues.push(migrationIssue(
        `${path}.laneIds`,
        'migration.loop_capacity',
        `requires ${required} ${source.type} Loop Lanes; ${lanes.length} remain`,
        { source: source.alias, type: source.type, required, available: lanes.length },
      ));
    }
    if (!bank) {
      issues.push(migrationIssue(
        `${path}.sourceBankId`,
        'migration.source_capacity',
        `requires another prepared ${source.type} Source Bank entry`,
        { source: source.alias, type: source.type },
      ));
    }
    const aliases = Array.from({ length: required }, (_, index) => (
      index === 0 ? source.alias : `${source.alias} Voice ${index + 1}`
    ));
    sourceGroups.set(source.alias, aliases);
    return aliases.map((alias, voiceIndex) => {
      const voice = voiceIndex + 1;
      const loops = source.loops.filter((loop) => (
        (assignments[loop]?.voice ?? 1) === voice
      ));
      for (const loop of loops) loopOwners.set(`${source.alias}\u0000${loop}`, alias);
      return {
        ...clone(source),
        alias,
        loops,
        sourceBankId: bank?.id ?? `missing-${source.type}-source`,
        laneIds: lanes[voiceIndex] ? [lanes[voiceIndex].id] : [],
      };
    });
  });
  const parts = song.parts.map((part) => ({
    ...clone(part),
    actions: part.actions.flatMap((action) => {
      const aliases = sourceGroups.get(action.source);
      if (!aliases) return [clone(action)];
      if (action.loop) {
        return [{
          ...clone(action),
          source: loopOwners.get(`${action.source}\u0000${action.loop}`) ?? aliases[0],
        }];
      }
      return aliases.map((alias, index) => ({
        ...clone(action),
        ...(index === 0 ? {} : { id: `${action.id}-voice-${index + 1}` }),
        source: alias,
      }));
    }),
  }));
  const assets = song.assets.map((asset, assetIndex) => {
    const lane = rig.assetLanes[assetIndex];
    if (!lane) {
      issues.push(migrationIssue(
        `$.songs[${songIndex}].assets[${assetIndex}].laneId`,
        'migration.asset_capacity',
        'requires another prerecorded Clip Lane',
        { asset: asset.alias, requiredIndex: assetIndex },
      ));
    }
    const laneId = lane?.id ?? `missing-asset-${assetIndex + 1}`;
    const slot = 0;
    return {
      ...clone(asset),
      laneId,
      slot,
      preparedId: `${laneId}:${slot}`,
      label: asset.alias,
    };
  });
  return { ...clone(song), sources, assets, parts };
}

/**
 * Explicitly migrate a normalized or raw schema-v1 Show to the fixed-pool
 * schema. It never creates capacity: failures return actionable issues.
 */
export function migratePlanV1(input, { rig = STANDARD_RIG_PROFILE } = {}) {
  const source = normalizePlan(input);
  if (source?.schemaVersion === 2) {
    const validation = validatePlan(source);
    // KL (2026-09-23): the document rides with a validation-only failure, so
    // the runtime can load what the editor could save (core/model/sets.js).
    return {
      ok: validation.ok,
      migrated: false,
      ...(validation.ok ? { plan: source } : { issues: validation.errors, document: source }),
    };
  }
  if (source?.schemaVersion !== 1) {
    return {
      ok: false,
      migrated: false,
      issues: [migrationIssue('$.schemaVersion', 'migration.version', 'can migrate only schema version 1')],
    };
  }
  const legacyValidation = validatePlan(source);
  if (!legacyValidation.ok) {
    return { ok: false, migrated: false, issues: legacyValidation.errors };
  }

  const issues = [];
  const songs = source.songs.map((song, index) => migrateSong(song, index, rig, issues));
  const plan = normalizePlan({
    ...clone(source),
    schemaVersion: 2,
    rig: planRigFromProfile(rig),
    songs,
  });
  const validation = validatePlan(plan);
  issues.push(...validation.errors.map((error) => ({
    ...error,
    code: error.code === 'record.length' ? 'migration.record_length' : error.code,
  })));
  if (validation.ok) {
    for (const [songIndex, song] of plan.songs.entries()) {
      const compiled = compileSong(song, { schemaVersion: 2, rig: plan.rig });
      issues.push(...compiled.errors.map((error) => migrationIssue(
        `$.songs[${songIndex}].${error.path}`,
        `migration.${error.code}`,
        error.message,
        error.details,
      )));
    }
  }
  return issues.length > 0
    ? { ok: false, migrated: false, issues }
    : { ok: true, migrated: true, plan };
}
