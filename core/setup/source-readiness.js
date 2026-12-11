// E6 (maintainer at the rig, 2026-09-15): the words a Source Bank entry's readiness
// is said in. They were in `hud/edit/editor.js` only, so a Start refused by the
// same payload printed one generic sentence on the HUD — "Prepared Sources are
// missing required input, instrument, or compatible track state" — while the
// editor said which Source and why. One helper, both surfaces.
//
// Pure ESM, and served to the browser through `hud/assets.mjs` the way
// `core/model/source-name.js` already is.

/** The readiness record inside a refusal, in either shape the runtime sends. */
export function readinessOf(issue) {
  if (issue?.trackAlias && issue.status) return issue;
  if (issue?.details?.trackAlias && issue.details.status) return issue.details;
  return null;
}

/** One Source's readiness in words, named by what the Bank card calls it. */
export function panelReadinessText(entry, name = entry.trackAlias) {
  const route = entry.captureInputRouting;
  const routeText = `${route}${entry.captureInputSubRouting ? ` / ${entry.captureInputSubRouting}` : ''}`;
  switch (entry.status) {
    case 'missing': return `${name}'s track is missing from the Set · Preflight rebuilds it`;
    case 'ambiguous': return `${name}: two tracks share its name · rename one in Live`;
    case 'type_mismatch':
      return `${name}'s track is ${entry.actualType}, not ${entry.type} · open Inputs`;
    case 'input_unavailable': return `${name}'s input ${routeText} is not available · choose one in Inputs`;
    case 'input_incompatible':
      return `${name}'s input ${entry.observedInputRouting ?? route} cannot record while Live owns Push · choose another in Inputs`;
    case 'needs_instrument': return `${name} needs an instrument · load one on its track in Live`;
    default:
      return route
        ? `${name} is ready · ${routeText}`
        : `${name} has no input to record from · choose one in Inputs`;
  }
}

/**
 * Every readiness in a refusal, in one line, named. The runtime puts a `name`
 * on each issue (the K7 name its Bank card shows); `trackAlias` is the
 * fallback for a payload made before it did.
 */
export function refusedSourcesText(issues) {
  return (issues ?? [])
    .map((issue) => {
      const entry = readinessOf(issue);
      return entry ? panelReadinessText(entry, entry.name ?? entry.trackAlias) : null;
    })
    .filter(Boolean)
    .join(' · ');
}

/**
 * Part A (maintainer at the rig, 2026-09-20): "if lane uses an input then check it —
 * if wrong SMALL indication (set channel, load instrument) in its lane title".
 * The short form of the same status, so the lane badge and the Source Bank
 * card cannot disagree about what is wrong. Null when there is nothing to fix.
 */
export function readinessBadgeText(status) {
  switch (status) {
    case 'missing': return 'Track missing';
    case 'ambiguous': return 'Rename in Live';
    case 'type_mismatch': return 'Wrong track type';
    case 'input_unavailable':
    case 'input_incompatible':
    case 'needs_input': return 'Set input';
    case 'needs_instrument': return 'Load instrument';
    default: return null;
  }
}
