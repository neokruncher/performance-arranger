/**
 * E6 (maintainer at the rig, 2026-09-15): Start refused with the red banner
 * "Prepared Sources are missing required input, instrument, or compatible
 * track state", and the cause was that he had typed `Test Label` into an Audio
 * Source card. Nothing used it. Naming it was the whole offence.
 *
 * A Source Bank entry stops being `empty` — and so becomes something Start
 * judges — the moment it is DECLARED. Five things used to declare one, and
 * they were not equal evidence:
 *
 *   deliberate — the performer asked for capture, so a fault here is a real
 *     fault and must still refuse Start:
 *       · a Song uses it
 *
 *   observations — every one of these fires without anyone asking for
 *     anything to be recorded, and each can be true of a spare track being
 *     auditioned mid-session:
 *       · a typed name
 *       · a device sitting on the track
 *       · a capture input route, saved or observed
 *
 * Only use declares. The observations become an advisory the Source Bank
 * shows, which says what the track is carrying without refusing to start the
 * show. A MIDI Source a Song DOES use, with an instrument and no route, is
 * still `needs_input` and still refuses: that one is a real fault.
 *
 * AMENDED 2026-09-20 (maintainer at the rig): a capture route used to declare, on
 * the reasoning that "routing a track in Live is an act on the rig". That
 * fails when the Arranger made the track. The scene fix that morning let
 * provisioning create ARR-S5..S8-MIDI; Live gives a new MIDI track "All Ins"
 * by default; a Source refresh adopted it into the plan; and ARR-S6-MIDI,
 * which no Song mentions, refused Start with "MIDI Source 6 needs an
 * instrument". The maintainer: "i dont see the track being used" — he was right, the
 * route declared it. Clearing the input then left an orphan channel that failed
 * plan validation outright, so a benign leftover took the whole Set down.
 * The maintainer's ruling: "if lane uses an input then check it", and nothing else. The
 * cost is that a Source deliberately pre-routed but unused is no longer checked
 * before Start, which is correct: there is nothing to prepare for it.
 *
 * Pure so the rule is assertable; the runtime's own version was inside a
 * closure nothing offline could reach.
 */
export function sourceDeclaration({
  usedByASong = false,
  // The route this pass RESOLVES to: the saved one, or an active compatible
  // one Live reports and the refresh is writing into the plan. Not the raw
  // observation — an incompatible route resolves to nothing and declares
  // nothing, which is what keeps a spare track holding Push's input out of a
  // refusal.
  captureInputRouting = null,
  preparedState = null,
  observedActiveRoute = false,
  observedInputRouting = null,
  deviceCount = null,
} = {}) {
  const declared = usedByASong === true;
  const deviceLoaded = Number.isInteger(deviceCount) && deviceCount > 0;
  const observedOnly = !declared
    && (Boolean(preparedState) || observedActiveRoute === true
      || Boolean(captureInputRouting) || deviceLoaded);
  if (!observedOnly) return { declared, advisory: null };
  // Most specific first: a route Live reports is the nearest thing to a
  // capture route without being one.
  const advisory = observedActiveRoute === true
    ? `Live shows an input on this track (${observedInputRouting}). No Song uses it, so Start does not check it.`
    : captureInputRouting
      ? `This track has a capture input (${captureInputRouting}). No Song uses it, so Start does not check it.`
      : deviceLoaded
        ? 'A device is loaded on this track. No Song uses it, so Start does not check it.'
        : 'Named, but no Song uses it and it has no saved capture input, so Start does not check it.';
  return { declared, advisory };
}
