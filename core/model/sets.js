import { migratePlanV1, upgradeStandardRig } from './migrate.js';
import { normalizePlan } from './normalize.js';
import { validatePlan } from './schema.js';

// F12f (maintainer, 2026-09-02): songs and sets. A schema-version-3 document is
// a song LIBRARY plus SETS — ordered collections of library songs, shared
// between sets — with one active set:
//   { schemaVersion: 3, rig, warningBars, songs: [<library>],
//     sets: [{ id, name, songIds: [] }], activeSetId }
// Everything downstream (compile, the show engine, the runtime's current
// plan, the editor) keeps consuming the schema-version-2 shape: the active
// set RESOLVED — `{ schemaVersion: 2, name: set.name, rig, warningBars,
// songs }` in set order. Code identifiers keep "show"; the vocabulary the
// performer reads is set / song.

const FIRST_SET_ID = 'set-1';

function clone(value) {
  if (Array.isArray(value)) return value.map(clone);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, child]) => [key, clone(child)]));
  }
  return value;
}

/**
 * Migrate any plan (schema 1, 2, or 3) to the schema-version-3 library.
 * A version-1 or -2 plan becomes one set named after the plan holding all
 * its songs in order; a version-3 plan is validated and returned as is.
 * @returns {{ok:boolean, migrated:boolean, plan?:object, issues?:Array}}
 */
export function migratePlan(input) {
  // S2a: every loaded plan — the runtime's plan blob and PUT /plan, the
  // editor, the template verifier — passes through here, so this is where
  // an earlier standard rig becomes the current profile.
  const source = upgradePlanRig(normalizePlan(input));
  if (source?.schemaVersion === 3) {
    const validation = validatePlan(source);
    // KL (2026-09-23): a document that only fails validation rides along as
    // `document`, so the runtime can load what the editor could save and
    // show the errors instead of refusing the Set.
    return {
      ok: validation.ok,
      migrated: false,
      ...(validation.ok ? { plan: source } : { issues: validation.errors, document: source }),
    };
  }
  const legacy = migratePlanV1(source);
  if (!legacy.ok) {
    return {
      ok: false, migrated: false, issues: legacy.issues,
      ...(legacy.document ? { document: wrapAsLibrary(legacy.document) } : {}),
    };
  }
  const plan = wrapAsLibrary(legacy.plan);
  const validation = validatePlan(plan);
  return {
    ok: validation.ok,
    migrated: true,
    ...(validation.ok ? { plan } : { issues: validation.errors, document: plan }),
  };
}

// The validation codes that mean the document's shape is wrong — a retired
// action, an unknown field, a broken library — as against a content rule
// the editor can put right (a degrees PLAY with no key, a bad value). A
// load refuses the first kind and shows the second.
const STRUCTURAL_ISSUE_PREFIXES = ['schema.', 'sets.', 'set.', 'rig.', 'action.retired', 'song.id_duplicate', 'alias.duplicate', 'source.lane', 'source.bank_type'];

export function isStructuralIssue(issue) {
  const code = String(issue?.code ?? '');
  return STRUCTURAL_ISSUE_PREFIXES.some((prefix) => code.startsWith(prefix));
}

function upgradePlanRig(plan) {
  if (!plan || typeof plan !== 'object' || !plan.rig) return plan;
  const rig = upgradeStandardRig(plan.rig);
  return rig === plan.rig ? plan : normalizePlan({ ...plan, rig });
}

/**
 * Wrap a schema-version-2 show as a one-set library WITHOUT validating it
 * (the editor's history holds documents mid-edit). A version-3 document is
 * returned normalized; null stays null.
 */
export function wrapAsLibrary(show) {
  if (show === null || show === undefined) return null;
  const source = normalizePlan(show);
  if (source.schemaVersion === 3) return source;
  return normalizePlan({
    schemaVersion: 3,
    rig: clone(source.rig),
    warningBars: source.warningBars,
    songs: clone(source.songs ?? []),
    sets: [{
      id: FIRST_SET_ID,
      name: source.name,
      songIds: (source.songs ?? []).map(({ id }) => id),
    }],
    activeSetId: FIRST_SET_ID,
  });
}

function activeSetOf(plan) {
  const set = (plan?.sets ?? []).find(({ id }) => id === plan?.activeSetId);
  if (!set) {
    const error = new Error('the plan has no active set');
    error.code = 'sets.active_missing';
    throw error;
  }
  return set;
}

/**
 * The active set as the schema-version-2 plan every consumer understands:
 * the set's name, the shared rig and warning bars, and the set's songs in
 * set order.
 */
export function resolveActiveSet(plan) {
  if (plan?.schemaVersion !== 3) return normalizePlan(plan);
  const set = activeSetOf(plan);
  const byId = new Map((plan.songs ?? []).map((song) => [song.id, song]));
  return normalizePlan({
    schemaVersion: 2,
    name: set.name,
    rig: clone(plan.rig),
    warningBars: plan.warningBars,
    songs: set.songIds.map((id) => clone(byId.get(id))).filter(Boolean),
  });
}

/**
 * Write an edited active-set plan (schema-version-2 shape) back into the
 * library: the set's name and order follow the edit, edited songs replace
 * their library entries (shared songs change in every set), new songs join
 * the library, and a song dropped from its last set leaves the library.
 */
export function applyActiveSetEdit(library, edited) {
  const plan = clone(library);
  const set = activeSetOf(plan);
  const show = normalizePlan(edited);
  set.name = show.name;
  plan.rig = clone(show.rig);
  plan.warningBars = show.warningBars;
  const songs = Array.isArray(plan.songs) ? plan.songs : [];
  for (const song of show.songs ?? []) {
    const index = songs.findIndex(({ id }) => id === song.id);
    if (index >= 0) songs[index] = clone(song);
    else songs.push(clone(song));
  }
  set.songIds = (show.songs ?? []).map(({ id }) => id);
  const referenced = new Set(plan.sets.flatMap(({ songIds }) => songIds));
  plan.songs = songs.filter(({ id }) => referenced.has(id));
  return normalizePlan(plan);
}

/**
 * The set list the HUD and the editor show: every set with its songs'
 * names, tempos, and follow actions, plus which set is active.
 */
export function setListFor(plan) {
  if (plan?.schemaVersion !== 3) return { activeSetId: null, sets: [] };
  const byId = new Map((plan.songs ?? []).map((song) => [song.id, song]));
  return {
    activeSetId: plan.activeSetId,
    sets: plan.sets.map((set) => ({
      id: set.id,
      name: set.name,
      songs: set.songIds.map((id) => byId.get(id)).filter(Boolean).map((song) => ({
        id: song.id,
        name: song.name,
        bpm: song.bpm,
        follow: song.transition?.mode ?? null,
      })),
    })),
  };
}
