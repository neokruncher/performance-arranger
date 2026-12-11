/**
 * Part B (maintainer at the rig, 2026-09-20): "we need to evaluate the logic of
 * errors". Every refusal reaching a performer was rendered the same way, so a
 * bug in our code and a forgotten instrument looked identical on screen — and
 * 54 of the repository's error codes are read-back failures whose wording
 * describes our internals ("Rack chain read-back did not match", "a Panic lane
 * did not read back stopped"). Those fire DURING a Song transition, on stage.
 *
 * Two classes, and only two:
 *
 *   performer — something the performer authored or pressed, which they can
 *     act on. Its message already says what to do, and is shown unchanged.
 *     These had real work in S3R/KR/P7 and are the standard.
 *
 *   internal — our fault, or Live refusing a write we made. The performer is
 *     shown one plain line and the recovery control the refusal already names;
 *     the code, message and details keep going to the HUD journal and the Max
 *     window exactly as before, because diagnosability is why this repository
 *     writes read-backs at all.
 *
 * The maintainer's rulings (2026-09-20), recorded in the scope doc and enforced here:
 *
 *   · An unknown code is INTERNAL. Failing safe means failing toward "not your
 *     fault", never toward blaming a performer for a bug. That is why this
 *     module holds an allowlist of performer codes rather than a map of all
 *     365: a code added tomorrow is internal until someone decides otherwise.
 *   · The wording is plainest-no-blame. It names neither Live nor us, because
 *     on stage the only thing that matters is what stopped. Where to look
 *     afterwards is the journal's job, not the face's.
 *   · The recovery offered is the narrowest the error already names
 *     (`recoveryAction`), never a blanket Reset — a fault on one Song must not
 *     cost the whole Setlist.
 *
 * Pure: no I/O, no DOM. Served to the browser through `hud/assets.mjs`.
 */

/**
 * Codes a performer can act on. Everything absent from this set is internal.
 * Each names something they authored (a Song, a Source, a sound) or a control
 * they pressed — never a read-back, a bulk-request shape, or a LOM path.
 */
export const PERFORMER_CODES = new Set([
  // Takes already in the way, and the Song preflight that finds them.
  'slot.capture_occupied',
  'preflight.song',
  // Source readiness: no input, no instrument, an unusable route.
  'source_preflight_stale',
  'source_type_mismatch',
  // Prerecorded Clips the performer moved or renamed in Live.
  'asset_preflight_stale',
  // The Set is not in a state the operation allows, and says which.
  'preflight_required',
  'preflight.performance_active',
  'rig_clear.active',
  'performance.not_started',
  'performance.busy',
  'plan.load_unresolved',
  'invalid_plan',
  // Controls the performer pressed, refused in their own words.
  'control.monitor_unprepared',
  'control.monitor_unrouted',
  'control.monitor_source',
  'control.monitor_state',
  'control.not_running',
  'control.unavailable',
  'control.sound_check_enabled',
  // A sound or kit the Song names that the Rack no longer holds. The performer
  // chose it and can choose again; the editor greys it with the same wording.
  'rack.chain_missing',
  'rack.variation_missing',
  // Transport and navigation refused because of WHERE the Show is, not because
  // anything went wrong: "Already at the first Song", "The Show is already
  // paused; use Resume". These name the state and the way out, which is the
  // standard the rest of this list is measured against. (Found by the specs
  // that already pinned their wording — the allowlist is meant to be caught
  // out this way rather than audited by eye.)
  'song_navigation.first',
  'song_navigation.last',
  'song_selection.range',
  'show.not_running',
  'show.panicked',
  'show.pause_state',
  'show.pause_transition',
  'show.resume_state',
  'show.retry_state',
  'show.continue_state',
  'show.stop_state',
  'show.monitor_source',
  // The Show does not fit the Rig Profile — a plan problem the performer owns.
  'migration.failed',
]);

/**
 * What an internal fault gets called, by the family of its code. Deliberately
 * coarse: a performer needs to know which part of the Song change stopped, not
 * which call returned what.
 */
const SUBJECTS = [
  [/^transition\.sound|^rack\.chain|^rack\.missing/u, 'the sound change'],
  [/^transition\.variation|^rack\.variation|^rack\./u, 'the kit change'],
  [/^transition\.key|^scale\.|^key\./u, 'the key change'],
  [/^monitor\.|^input_gate\./u, 'the monitor change'],
  [/^engine\.|^record\.|^rerecord\./u, 'the recording setup'],
  [/^scheduler\.|^slot\.|^lane\./u, 'the clip launch'],
  [/^transport\.|^tempo\.|^metronome\.|^clock\./u, 'the transport change'],
  [/^asset/u, 'the Clip change'],
  [/^clip\.|^variant\.|^transpose\./u, 'the clip build'],
  [/^provision\.|^track\.|^routing\.|^scene\./u, 'the track setup'],
  [/^hygiene\.|^reset\./u, 'the clear'],
  [/^panic\./u, 'the Panic'],
  [/^show_print\.|^print\./u, 'the Show print'],
];

/** 'performer' or 'internal'. An unknown code is internal, by the maintainer's ruling. */
export function errorClass(code) {
  return PERFORMER_CODES.has(code) ? 'performer' : 'internal';
}

/** True when the performer is not the one at fault and must not be told they are. */
export function isInternalFault(code) {
  return errorClass(code) === 'internal';
}

/**
 * The one line an internal fault is said in. Plainest, no blame: it names what
 * stopped and nothing else. The bridge being gone is the one case worth naming
 * outright, because no recovery control can fix it from here.
 */
export function internalFaultText(code) {
  if (code === 'bridge.gone' || code === 'adapter.outlet') {
    return 'The Arranger device stopped responding.';
  }
  if (code === 'adapter.timeout') return 'Something went wrong — Live did not answer in time.';
  const subject = SUBJECTS.find(([pattern]) => pattern.test(code ?? ''))?.[1] ?? 'the change';
  return `Something went wrong — ${subject} didn't take.`;
}

/**
 * What to show a performer for a refusal: its own message when they can act on
 * it, otherwise the plain line. `details` is untouched either way — the caller
 * decides whether to render it, and the journal always keeps it.
 */
export function performerText(error) {
  const code = error?.code ?? null;
  return errorClass(code) === 'performer'
    ? (error?.message ?? internalFaultText(code))
    : internalFaultText(code);
}
