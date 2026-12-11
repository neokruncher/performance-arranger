// T6 (maintainer at the rig, 2026-09-10): one Source, one name. The Source Bank
// entry `Piano`, the Song Source `Bass` bound to it and its loop `Piano a`
// were three names for one instrument, and the journal showed Bass capturing
// `Piano a`. A Song Source SHOWS its Bank entry's name unless it was renamed
// on purpose (`renamed: true`, set by the rename command); its alias stays the
// model's identity, so nothing that refers to it is rewritten and a Bank
// rename follows through by construction.
import { uniqueLogicalAlias } from './logical-alias.js';

/** The Bank entry's own name: what the performer typed for it, or nothing. */
export function bankSourceName(entry) {
  const name = String(entry?.preparedState ?? '').trim();
  return name || null;
}

/**
 * KR walk (maintainer, 2026-09-15): the name a Source Bank track goes by — what the
 * performer typed for it, else the first device Live reports on its track
 * (`deviceName`, written into the entry by the bank read), else nothing. This
 * is the name the card shows, so it is the name loops default from.
 */
export function sourceTrackName(entry) {
  const device = String(entry?.deviceName ?? '').trim();
  return bankSourceName(entry) ?? (device || null);
}

/** The one name a Song Source shows. */
export function songSourceName(source, entry) {
  if (source?.renamed === true) return source.alias;
  return sourceTrackName(entry) ?? source?.alias ?? '';
}

/**
 * A new loop's default (K7, the maintainer 2026-09-15, chips option A): the Source's
 * shown name, `Loop`, and the first free number — `Guitar Loop 3`.
 */
// Maintainer, 2026-09-18: a new take is `Take A`, `Take B`, … — the first letter
// this lane does not hold yet (a loop's name is unique on its lane; every
// lane starts at A) and no Source or Asset in the Song carries. The entry
// is accepted for the callers that still pass it.
export function nextLoopName(song, source, _entry) {
  const taken = new Set([
    ...(source?.loops ?? []),
    ...(song.sources ?? []).map(({ alias }) => alias),
    ...(song.assets ?? []).map(({ alias }) => alias),
  ]);
  for (let index = 0; ; index += 1) {
    const candidate = `Take ${takeLetters(index)}`;
    if (!taken.has(candidate)) return candidate;
  }
}

/** 0 → A … 25 → Z, 26 → AA, 27 → AB … */
function takeLetters(index) {
  let letters = '';
  let remaining = index;
  do {
    letters = String.fromCharCode(65 + (remaining % 26)) + letters;
    remaining = Math.floor(remaining / 26) - 1;
  } while (remaining >= 0);
  return letters;
}

const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');

/**
 * K7: the number a loop name carries as a default for `shownName` — `<name>
 * <Letter>` (the T6 default, A = 1) or `<name> Loop <N>` — or null for a name
 * the performer typed.
 */
export function defaultLoopNumber(loop, shownName) {
  if (!shownName) return null;
  const base = escapeRegExp(shownName);
  const letter = new RegExp(`^${base} ([A-Z])$`, 'u').exec(loop);
  if (letter) return letter[1].charCodeAt(0) - 64;
  const numbered = new RegExp(`^${base} Loop (\\d+)$`, 'u').exec(loop);
  return numbered ? Number(numbered[1]) : null;
}

/**
 * K7: when a Source's shown name changes from `previous` to `next`, its
 * default-named loops follow as `<next> Loop <N>`, and every action on that
 * Source that names one follows too. A loop the performer typed, or a default
 * whose new name is already taken in the Song, keeps its name.
 */
export function renameDefaultLoops(song, source, previous, next) {
  if (!previous || !next || previous === next) return;
  source.loops = source.loops.map((loop) => {
    const number = defaultLoopNumber(loop, previous);
    if (number === null) return loop;
    const renamed = `${next} Loop ${number}`;
    if (renamed === loop || uniqueLogicalAlias(song, renamed) !== renamed) return loop;
    for (const part of Array.isArray(song.parts) ? song.parts : []) {
      for (const action of Array.isArray(part?.actions) ? part.actions : []) {
        if (action.source === source.alias && action.loop === loop) action.loop = renamed;
      }
    }
    return renamed;
  });
}

/**
 * HP4 (2026-09-17): the one name each Song Source shows, keyed by the alias
 * that identifies it. The HUD's song map carries these so a lane reads what
 * the editor reads — the alias stays the model's identity, because everything
 * from lane allocation to the journal refers to it, and only the label
 * changes. Resolved here rather than in the HUD so there is still one place
 * that answers "what is this Source called", which is what T6 was for.
 */
export function shownSourceNames(song, sourceBank = []) {
  const bank = Array.isArray(sourceBank) ? sourceBank : [];
  const names = new Map();
  for (const source of Array.isArray(song?.sources) ? song.sources : []) {
    if (typeof source?.alias !== 'string') continue;
    const entry = bank.find((candidate) => candidate?.id === source.sourceBankId);
    names.set(source.alias, songSourceName(source, entry));
  }
  return names;
}

/** A Bank entry's generic name, `Audio Source 1` / `MIDI Source 2`. */
export function genericSourceName(entry) {
  const ordinal = /^source-(?:audio|midi)-(\d+)$/u.exec(entry?.id ?? '')?.[1];
  if (!ordinal) return null;
  return `${entry.type === 'midi' ? 'MIDI' : 'Audio'} Source ${Number(ordinal)}`;
}

/**
 * KR walk (maintainer, 2026-09-15): a default loop named after a name its Source no
 * longer shows — its alias or its Bank entry's generic name, from before K7's
 * rename-follow — takes the name it shows (`Audio Source 1 A` under Guitar is
 * `Guitar Loop 1`). Loops the performer typed are left alone.
 */
export function settleStaleLoopNames(song, sourceBank = []) {
  for (const source of Array.isArray(song?.sources) ? song.sources : []) {
    if (!Array.isArray(source?.loops)) continue;
    const entry = sourceBank.find((candidate) => candidate?.id === source.sourceBankId);
    const shown = songSourceName(source, entry);
    for (const stale of new Set([source.alias, genericSourceName(entry)])) {
      if (stale && stale !== shown) renameDefaultLoops(song, source, stale, shown);
    }
  }
}

/**
 * Maintainer, 2026-09-25: a HUD lane names the track that plays it — `M5` for
 * `ARR-S5-MIDI` — so it matches the Source the maintainer reaches for on Push and the
 * monitor rail's cell. Keyed by alias like `shownSourceNames`; the value is
 * the Bank entry's Live track name, which the HUD shortens the way the rail
 * does. A Source bound to no Bank entry is left out.
 */
export function shownSourceTracks(song, sourceBank = []) {
  const bank = Array.isArray(sourceBank) ? sourceBank : [];
  const tracks = new Map();
  for (const source of Array.isArray(song?.sources) ? song.sources : []) {
    if (typeof source?.alias !== 'string') continue;
    const track = bank.find((candidate) => candidate?.id === source.sourceBankId)?.trackAlias;
    if (typeof track === 'string' && track) tracks.set(source.alias, track);
  }
  return tracks;
}
