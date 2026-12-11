// S2d: a key is `Root Scale` as Live's control bar shows it — the Set's
// `root_note` (0–11, 0 = C) and `scale_name`. This is the one module that
// knows Live's names: the schema, the compiler, FakeLive, the Live adapter and
// the editor all read it, so the editor cannot offer a scale the bridge would
// be refused for, and the conformance suite's "unknown scale name" case is a
// name outside this list.

/** The twelve pitch classes in Live's root_note order, named with sharps. */
export const PITCH_CLASSES = Object.freeze([
  'C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B',
]);

/** Live 12's scale names, in the order the control bar's menu lists them. */
export const LIVE_SCALE_NAMES = Object.freeze([
  'Major',
  'Minor',
  'Dorian',
  'Mixolydian',
  'Lydian',
  'Phrygian',
  'Locrian',
  'Whole Tone',
  'Half-whole Dim.',
  'Whole-half Dim.',
  'Minor Blues',
  'Minor Pentatonic',
  'Major Pentatonic',
  'Harmonic Minor',
  'Harmonic Major',
  'Dorian #4',
  'Phrygian Dominant',
  'Melodic Minor',
  'Lydian Augmented',
  'Lydian Dominant',
  'Super Locrian',
  '8-Tone Spanish',
  'Bhairav',
  'Hungarian Minor',
  'Hirajoshi',
  'In-Sen',
  'Iwato',
  'Kumoi',
  'Pelog Selisir',
  'Pelog Tembung',
  'Messiaen 1',
  'Messiaen 2',
  'Messiaen 3',
  'Messiaen 4',
  'Messiaen 5',
  'Messiaen 6',
  'Messiaen 7',
]);

// Series TV (2026-09-19): the semitone pattern of every scale above, root
// first, so a PLAY in degrees (core/model/transpose.js) can step through the
// key in force. Written from the scales' definitions, not read from Live: a
// name here without a pattern is refused at compile (`transpose.scale`).
export const SCALE_INTERVALS = Object.freeze({
  Major: [0, 2, 4, 5, 7, 9, 11],
  Minor: [0, 2, 3, 5, 7, 8, 10],
  Dorian: [0, 2, 3, 5, 7, 9, 10],
  Mixolydian: [0, 2, 4, 5, 7, 9, 10],
  Lydian: [0, 2, 4, 6, 7, 9, 11],
  Phrygian: [0, 1, 3, 5, 7, 8, 10],
  Locrian: [0, 1, 3, 5, 6, 8, 10],
  'Whole Tone': [0, 2, 4, 6, 8, 10],
  'Half-whole Dim.': [0, 1, 3, 4, 6, 7, 9, 10],
  'Whole-half Dim.': [0, 2, 3, 5, 6, 8, 9, 11],
  'Minor Blues': [0, 3, 5, 6, 7, 10],
  'Minor Pentatonic': [0, 3, 5, 7, 10],
  'Major Pentatonic': [0, 2, 4, 7, 9],
  'Harmonic Minor': [0, 2, 3, 5, 7, 8, 11],
  'Harmonic Major': [0, 2, 4, 5, 7, 8, 11],
  'Dorian #4': [0, 2, 3, 6, 7, 9, 10],
  'Phrygian Dominant': [0, 1, 4, 5, 7, 8, 10],
  'Melodic Minor': [0, 2, 3, 5, 7, 9, 11],
  'Lydian Augmented': [0, 2, 4, 6, 8, 9, 11],
  'Lydian Dominant': [0, 2, 4, 6, 7, 9, 10],
  'Super Locrian': [0, 1, 3, 4, 6, 8, 10],
  '8-Tone Spanish': [0, 1, 3, 4, 5, 6, 8, 10],
  Bhairav: [0, 1, 4, 5, 7, 8, 11],
  'Hungarian Minor': [0, 2, 3, 6, 7, 8, 11],
  Hirajoshi: [0, 2, 3, 7, 8],
  'In-Sen': [0, 1, 5, 7, 10],
  Iwato: [0, 1, 5, 6, 10],
  Kumoi: [0, 2, 3, 7, 9],
  'Pelog Selisir': [0, 1, 3, 7, 8],
  'Pelog Tembung': [0, 1, 5, 7, 8],
  'Messiaen 1': [0, 2, 4, 6, 8, 10],
  'Messiaen 2': [0, 1, 3, 4, 6, 7, 9, 10],
  'Messiaen 3': [0, 2, 3, 4, 6, 7, 8, 10, 11],
  'Messiaen 4': [0, 1, 2, 5, 6, 7, 8, 11],
  'Messiaen 5': [0, 1, 5, 6, 7, 11],
  'Messiaen 6': [0, 2, 4, 5, 6, 8, 10, 11],
  'Messiaen 7': [0, 1, 2, 3, 5, 6, 7, 8, 9, 11],
});

/** The semitone steps of a Live scale name, root first; undefined for a name without one. */
export function scaleIntervals(scale) {
  return typeof scale === 'string' && Object.hasOwn(SCALE_INTERVALS, scale)
    ? [...SCALE_INTERVALS[scale]]
    : undefined;
}

const KEY_FIELDS = new Set(['root', 'scale']);

/** Live's root_note for a pitch class name, or -1 for a name Live lacks. */
export function rootNoteIndex(root) {
  return typeof root === 'string' ? PITCH_CLASSES.indexOf(root) : -1;
}

/** The pitch class name for Live's root_note, or null outside 0–11. */
export function pitchClassName(rootNote) {
  return Number.isInteger(rootNote) && rootNote >= 0 && rootNote < PITCH_CLASSES.length
    ? PITCH_CLASSES[rootNote]
    : null;
}

export function isLiveScaleName(scale) {
  return typeof scale === 'string' && LIVE_SCALE_NAMES.includes(scale);
}

/**
 * What is wrong with a key, as `{ field, code }` entries; empty when nothing.
 * @param {unknown} key
 * @returns {{field:string, code:string}[]}
 */
export function validateKey(key) {
  if (!key || typeof key !== 'object' || Array.isArray(key)) {
    return [{ field: 'key', code: 'key.object' }];
  }
  const issues = [];
  if (rootNoteIndex(key.root) < 0) issues.push({ field: 'root', code: 'key.root' });
  if (!isLiveScaleName(key.scale)) issues.push({ field: 'scale', code: 'key.scale' });
  for (const field of Object.keys(key)) {
    if (!KEY_FIELDS.has(field)) issues.push({ field, code: 'key.unknown_field' });
  }
  return issues;
}

/** `Root Scale`, as the control bar shows it; '' for no key. */
export function keyLabel(key) {
  return key ? `${key.root} ${key.scale}` : '';
}
