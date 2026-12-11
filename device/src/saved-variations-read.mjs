// K3 (2026-09-15): read the saved Set's Rack variations for some tracks. The
// bridge gives the open Set's path (getSetFilePath); the file is gzip XML and
// is parsed once per call by core/setup/saved-variations.js. Read on every
// Source refresh: a save the runtime cannot see must not leave stale names.
// A Set never saved, a missing file, or bytes that are not a gzipped Set read
// as nothing saved (null per track), never as an error — the labels then fall
// back to `Variation N`.
import { readFile } from 'node:fs/promises';
import { gunzipSync } from 'node:zlib';
import { savedRackVariations } from '../../core/setup/saved-variations.js';

// K4: the show's reader — the open Set's path from the adapter on every call.
export function savedVariationsFor(adapter) {
  return async (trackNames) => readSavedVariations(await adapter.getSetFilePath(), trackNames);
}

export async function readSavedVariations(setFilePath, trackNames) {
  const nothing = () => new Map(trackNames.map((name) => [name, null]));
  if (typeof setFilePath !== 'string' || !setFilePath) return nothing();
  let xml;
  try {
    xml = gunzipSync(await readFile(setFilePath)).toString('utf8');
  } catch {
    return nothing();
  }
  return new Map(trackNames.map((name) => [name, savedRackVariations(xml, name)]));
}
