export const NO_INPUT_ROUTING = 'No Input';
export const DEFAULT_MIDI_CAPTURE_INPUT_ROUTING = 'All Ins';
export const DEFAULT_MIDI_CAPTURE_INPUT_SUBROUTING = 'All Channels';
// T6 (maintainer at the rig, 2026-09-10): a MIDI Source never asks Live for its
// channels. Live lists channels only for the input a track holds now, and at
// Ready a Source sits gated on No Input, so the list came back empty and the
// stored All Channels fell to Custom…. The vocabulary is fixed and pinned
// against Live by the conformance suite (the MIDI track on All Ins).
export const MIDI_CAPTURE_CHANNELS = Object.freeze([
  DEFAULT_MIDI_CAPTURE_INPUT_SUBROUTING,
  ...Array.from({ length: 16 }, (_, index) => `Ch. ${index + 1}`),
]);

const RAW_PUSH_CAPTURE_INPUT = /^Push2 Input(?:\s*\(|$)/u;

function routeName(value) {
  return String(value ?? '').trim();
}

function genericSourceBankLabel(entry = {}) {
  const kind = entry.type === 'midi' ? 'MIDI' : 'Audio';
  const ordinal = Number(String(entry.id ?? '').match(/(\d+)$/u)?.[1] ?? 0);
  return ordinal > 0 ? `${kind} Source ${ordinal}` : `${kind} Source`;
}

function normalizedInputChannelName(value) {
  const name = String(value ?? '').trim();
  const legacy = /^Input\s+(\d+(?:\/\d+)?)$/iu.exec(name);
  return legacy?.[1] ?? name;
}

/**
 * Live exposes external input channels as `1`, `2`, `1/2`, and so on. Older
 * editor copy invited values such as `Input 1`; accept that legacy spelling
 * while retaining Live's independent, canonical read-back value.
 */
export function inputSubRoutingMatches(actual, requested) {
  return normalizedInputChannelName(actual) === normalizedInputChannelName(requested);
}

/**
 * Classify a persisted or observed Live input without assuming that every
 * enumerated route can feed Arranger capture. `available` is deliberately
 * separate from `selectable`: Live enumerates the raw Push 2 control-surface
 * port, but the 2026-09-03 capture proof found that it does not deliver the
 * notes Arranger needs while Live owns Push.
 */
export function classifyCaptureInputRoute(value, { availableInputRoutings } = {}) {
  const inputRouting = routeName(value);
  const available = Array.isArray(availableInputRoutings)
    ? availableInputRoutings.some((candidate) => routeName(candidate) === inputRouting)
    : false;
  const knownIncompatible = RAW_PUSH_CAPTURE_INPUT.test(inputRouting);
  return {
    inputRouting,
    available,
    selectable: Boolean(inputRouting)
      && inputRouting !== NO_INPUT_ROUTING
      && !knownIncompatible,
    knownIncompatible,
  };
}

export function selectableCaptureInputRoutes(availableInputRoutings = []) {
  return [...new Set(availableInputRoutings.map(routeName).filter(Boolean))]
    .filter((inputRouting) => classifyCaptureInputRoute(inputRouting, {
      availableInputRoutings,
    }).selectable);
}

export function defaultCaptureInputRoute(type) {
  return type === 'midi'
    ? {
        captureInputRouting: DEFAULT_MIDI_CAPTURE_INPUT_ROUTING,
        captureInputSubRouting: DEFAULT_MIDI_CAPTURE_INPUT_SUBROUTING,
      }
    : {};
}

/** Resolve explicit capture metadata, retaining schema-v2 legacy readability. */
export function captureInputRoute(entry = {}) {
  const inputRouting = entry.captureInputRouting ?? entry.inputRouting;
  const inputSubRouting = entry.captureInputSubRouting ?? entry.inputSubRouting;
  return {
    ...(inputRouting ? { inputRouting } : {}),
    ...(inputSubRouting ? { inputSubRouting } : {}),
  };
}

export function idleInputRoute(entry = {}) {
  return entry.idleInputRouting ?? NO_INPUT_ROUTING;
}

/** One performer-facing Source Bank label shared by authoring and runtime. */
export function sourceBankDisplayLabel(entry = {}) {
  const preparedState = routeName(entry.preparedState);
  if (preparedState) return preparedState;
  const capture = captureInputRoute(entry);
  const inputRouting = routeName(capture.inputRouting);
  const inputSubRouting = routeName(capture.inputSubRouting);
  if (inputRouting) return [inputRouting, inputSubRouting].filter(Boolean).join(' / ');
  return genericSourceBankLabel(entry);
}
