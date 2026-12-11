import { DEFAULT_CAPTURE_METRONOME, LEGACY_CAPTURE_METRONOME, defaultWarningBars } from './types.js';
import {
  STANDARD_RIG_PROFILE,
  STANDARD_RIG_TRACK_ALIASES,
} from '../setup/rig-profile.js';

import { settleStaleLoopNames } from './source-name.js';

export const DEFAULT_WARNING_BARS = 2;
export const DEFAULT_QUANTIZATION = 'bar';
export const DEFAULT_ONE_SHOT_QUANTIZATION = 'beat';
export { DEFAULT_CAPTURE_METRONOME };

function clone(value) {
  if (Array.isArray(value)) return value.map(clone);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, child]) => [key, clone(child)]));
  }
  return value;
}

function normalizeAction(action, warningBars) {
  if (!action || typeof action !== 'object' || Array.isArray(action)) return clone(action);
  return {
    ...clone(action),
    quantization: action.quantization
      ?? (action.type === 'triggerOneShot' ? DEFAULT_ONE_SHOT_QUANTIZATION : DEFAULT_QUANTIZATION),
    warningBars: action.warningBars ?? defaultWarningBars(action.type),
  };
}

function normalizeSong(song, warningBars) {
  if (!song || typeof song !== 'object' || Array.isArray(song)) return clone(song);
  const normalized = clone(song);
  // Maintainer, 2026-09-18: the modes were renamed; a plan saved with `auto` or
  // `keep` reads back as the mode it meant.
  normalized.captureMetronome = LEGACY_CAPTURE_METRONOME[song.captureMetronome]
    ?? song.captureMetronome ?? DEFAULT_CAPTURE_METRONOME;
  if (Array.isArray(song.assets)) {
    normalized.assets = song.assets.map((asset) => ({
      ...clone(asset),
      quantization: asset?.quantization
        ?? (asset?.kind === 'oneShot' ? DEFAULT_ONE_SHOT_QUANTIZATION : DEFAULT_QUANTIZATION),
    }));
  }
  if (Array.isArray(song.parts)) {
    normalized.parts = song.parts.map((part) => ({
      ...clone(part),
      actions: Array.isArray(part?.actions)
        ? part.actions.map((action) => normalizeAction(action, warningBars))
        : clone(part?.actions),
    }));
  }
  if (Array.isArray(song.arrangement)) {
    normalized.arrangement = song.arrangement.map((entry) => (
      typeof entry === 'string'
        ? { partId: entry, repeats: 1 }
        : { ...clone(entry), repeats: entry?.repeats ?? 1 }
    ));
  }
  if (typeof song.transition === 'string') normalized.transition = { mode: song.transition };
  return normalized;
}

function normalizeRig(rig) {
  if (!rig || typeof rig !== 'object' || Array.isArray(rig)) return clone(rig);
  const normalized = clone(rig);
  const normalizeStandardEntry = (entry) => {
    const copy = clone(entry);
    if (
      rig.id === STANDARD_RIG_PROFILE.id
      && Object.hasOwn(STANDARD_RIG_TRACK_ALIASES, copy?.id)
    ) {
      copy.trackAlias = STANDARD_RIG_TRACK_ALIASES[copy.id];
    }
    return copy;
  };
  for (const collection of ['loopLanes', 'assetLanes']) {
    if (Array.isArray(rig[collection])) {
      normalized[collection] = rig[collection].map(normalizeStandardEntry);
    }
  }
  for (const singleton of ['control', 'songBus', 'showPrint']) {
    if (rig[singleton]) normalized[singleton] = normalizeStandardEntry(rig[singleton]);
  }
  if (Array.isArray(rig.sourceBank)) {
    normalized.sourceBank = rig.sourceBank.map((entry) => {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return clone(entry);
      const captureInputRouting = entry.captureInputRouting ?? entry.inputRouting;
      const captureInputSubRouting = entry.captureInputSubRouting ?? entry.inputSubRouting;
      return {
        ...normalizeStandardEntry(entry),
        ...(captureInputRouting ? { captureInputRouting } : {}),
        ...(captureInputSubRouting ? { captureInputSubRouting } : {}),
      };
    });
  }
  return normalized;
}

/** Return a normalized deep copy without mutating the input document. */
export function normalizePlan(plan) {
  if (!plan || typeof plan !== 'object' || Array.isArray(plan)) return clone(plan);
  const warningBars = plan.warningBars ?? DEFAULT_WARNING_BARS;
  const normalized = {
    ...clone(plan),
    schemaVersion: plan.schemaVersion ?? 1,
    warningBars,
    ...(plan.rig === undefined ? {} : { rig: normalizeRig(plan.rig) }),
    songs: Array.isArray(plan.songs)
      ? plan.songs.map((song) => normalizeSong(song, warningBars))
      : clone(plan.songs),
  };
  if (Array.isArray(normalized.songs)) {
    const bank = Array.isArray(normalized.rig?.sourceBank) ? normalized.rig.sourceBank : [];
    for (const song of normalized.songs) settleStaleLoopNames(song, bank);
  }
  return normalized;
}

function sortKeys(value) {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.keys(value).sort().map((key) => [key, sortKeys(value[key])]),
    );
  }
  return value;
}

export function parsePlan(json) {
  return JSON.parse(json);
}

/** Serialize normalized data with recursively sorted keys for stable JSON bytes. */
export function serializePlan(plan) {
  return `${JSON.stringify(sortKeys(normalizePlan(plan)), null, 2)}\n`;
}
