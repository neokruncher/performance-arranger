// A5 (2026-09-22, at the rig): a Set prepared on the laptop refused on the
// Studio with "Prerecorded Clip … contains different media". The identity was
// the absolute path - one machine's home folder against the other's external
// drive - and the file was the same one. A Set moves between machines; the
// media it names does not change because the folder above it did.
//
// (No absolute home path is written here on purpose: this file is bundled into
// the frozen device, and release-refresh refuses an artifact that names the
// machine it was built on.)
//
// Same media: the same path, or the same file name in a different folder.
// No imports - the editor loads this file as it is (hud/assets.mjs).

export function mediaFileName(path) {
  if (typeof path !== 'string') return '';
  return path.split(/[\\/]/u).filter(Boolean).at(-1) ?? '';
}

export function sameAssetMedia(expected, actual) {
  if (typeof expected !== 'string' || typeof actual !== 'string') return false;
  if (expected === actual) return true;
  const name = mediaFileName(expected);
  return name !== '' && name === mediaFileName(actual);
}
