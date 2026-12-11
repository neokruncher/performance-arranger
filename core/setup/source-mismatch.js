/**
 * Does this Song record from tracks where the instruments actually live?
 *
 * The 2026-09-05 session lost its longest stretch to a Song that declared
 * Audio Sources while every instrument sat on unused MIDI Source tracks. The
 * rig was healthy, preflight passed, Start ran, and the capture recorded
 * silence — because an Audio Source with no working input records exactly
 * that, quietly and without error. Every fact needed to see it was already on
 * screen in two different panels; nothing put them together.
 *
 * Pure and Live-free: it takes the Song, the Source Bank, and the observed
 * per-track readings the runtime already publishes.
 */

/** The Source Bank entries a Song declares, paired with what was observed. */
function declaredSources(song, sourceBank, observedById) {
  const bankById = new Map(sourceBank.map((entry) => [entry.id, entry]));
  return (song?.sources ?? [])
    .map(({ sourceBankId }) => bankById.get(sourceBankId))
    .filter(Boolean)
    .map((entry) => ({ entry, observed: observedById.get(entry.id) ?? null }));
}

/**
 * Returns null when the Song can reach the instruments, or a finding naming
 * the Song, the tracks that hold the instruments, and the two ways out.
 *
 * Deliberately narrow. It fires only when ALL THREE are true, so a genuine
 * audio-only Song on a rig that merely happens to hold a MIDI instrument stays
 * quiet:
 *   1. the Song declares Audio Sources and no MIDI Source;
 *   2. not one of those Audio Sources has a working capture input;
 *   3. at least one MIDI Source track carries an instrument.
 */
export function songSourceTypeMismatch(song, { sourceBank = [], observed = [] } = {}) {
  const observedById = new Map(observed.map((entry) => [entry.id, entry]));
  const declared = declaredSources(song, sourceBank, observedById);
  if (!declared.length) return null;
  if (declared.some(({ entry }) => entry.type === 'midi')) return null;

  const capturable = declared.some(({ observed: reading }) => (
    ['ready', 'updated'].includes(reading?.status)
  ));
  if (capturable) return null;

  const instrumentTracks = sourceBank
    .filter(({ type }) => type === 'midi')
    .filter(({ id }) => Number(observedById.get(id)?.deviceCount) > 0)
    .map(({ trackAlias }) => trackAlias);
  if (!instrumentTracks.length) return null;

  const tracks = instrumentTracks.join(', ');
  return {
    code: 'source_type_mismatch',
    songId: song.id,
    instrumentTracks,
    message: `${song.name} records from Audio Sources only, and none of them has a `
      + `working capture input. The instruments in this Set are on ${tracks}. `
      + 'Started as it is, the capture records silence — add a MIDI Source to this '
      + 'Song, or give its Audio Sources an input in Inputs.',
  };
}
