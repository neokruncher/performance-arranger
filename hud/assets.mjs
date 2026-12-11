import { readFile } from 'node:fs/promises';

/**
 * The one table of everything the runtime serves. The bundler embeds THIS
 * list (tools/build-shell-runtime.mjs imports it); it used to keep a private
 * copy, and on 2026-09-03 S6 added `/edit/song-geometry.js` here but not
 * there, so every bundled editor 404ed that import and rendered blank while
 * source-served tests stayed green. One list, imported everywhere.
 */
export const ASSET_FILES = Object.freeze([
  ['/', 'index.html', 'text/html; charset=utf-8'],
  ['/index.html', 'index.html', 'text/html; charset=utf-8'],
  ['/hud.js', 'hud.js', 'text/javascript; charset=utf-8'],
  // E6: one wording for a refused Source, for the HUD banner and the editor.
  ['/source-readiness.js', '../core/setup/source-readiness.js', 'text/javascript; charset=utf-8'],
  ['/error-class.js', '../core/model/error-class.js', 'text/javascript; charset=utf-8'],
  ['/event-contract.js', 'event-contract.js', 'text/javascript; charset=utf-8'],
  ['/transport-clock.js', 'transport-clock.js', 'text/javascript; charset=utf-8'],
  ['/hud.css', 'hud.css', 'text/css; charset=utf-8'],
  ['/editor/', 'edit/index.html', 'text/html; charset=utf-8'],
  ['/editor/index.html', 'edit/index.html', 'text/html; charset=utf-8'],
  ['/edit/editor.js', 'edit/editor.js', 'text/javascript; charset=utf-8'],
  // S3d: the palette and the blocks; BLOCK_ACTIONS is the model's own list.
  ['/edit/blocks.js', 'edit/blocks.js', 'text/javascript; charset=utf-8'],
  ['/edit/palette.js', 'edit/palette.js', 'text/javascript; charset=utf-8'],
  // AB: the Asset browser.
  ['/edit/asset-browser.js', 'edit/asset-browser.js', 'text/javascript; charset=utf-8'],
  ['/edit/groups.js', 'edit/groups.js', 'text/javascript; charset=utf-8'],
  ['/edit/types.js', '../core/model/types.js', 'text/javascript; charset=utf-8'],
  // Series OD: the loop's cycle length and the whole-cycle snap an OVERDUB uses.
  ['/edit/song-geometry.js', '../core/model/song-geometry.js', 'text/javascript; charset=utf-8'],
  // Maintainer, 2026-09-18: where the capture click sounds, one function for the
  // runtime, the editor's lane and the HUD's Click row. The HUD's contract
  // imports it by its repo path (node loads that file too), the editor by
  // its own name.
  ['/core/model/click-windows.js', '../core/model/click-windows.js', 'text/javascript; charset=utf-8'],
  ['/edit/click-windows.js', '../core/model/click-windows.js', 'text/javascript; charset=utf-8'],
  ['/edit/logical-alias.js', '../core/model/logical-alias.js', 'text/javascript; charset=utf-8'],
  ['/edit/source-routing.js', '../core/setup/source-routing.js', 'text/javascript; charset=utf-8'],
  // T6: one name per Source.
  ['/edit/source-name.js', '../core/model/source-name.js', 'text/javascript; charset=utf-8'],
  ['/edit/source-mismatch.js', '../core/setup/source-mismatch.js', 'text/javascript; charset=utf-8'],
  ['/edit/source-readiness.js', '../core/setup/source-readiness.js', 'text/javascript; charset=utf-8'],
  ['/edit/error-class.js', '../core/model/error-class.js', 'text/javascript; charset=utf-8'],
  // S2d: the one list of Live's pitch classes and scale names.
  ['/edit/key.js', '../core/model/key.js', 'text/javascript; charset=utf-8'],
  // Series TV: the transpose's label, the same words the clip is named with.
  ['/edit/transpose.js', '../core/model/transpose.js', 'text/javascript; charset=utf-8'],
  // A5: one rule for "the same media", in the editor and the runtime.
  ['/edit/media-identity.js', '../core/assets/media-identity.js', 'text/javascript; charset=utf-8'],
  ['/edit/editor.css', 'edit/editor.css', 'text/css; charset=utf-8'],
]);

let cache;

export async function loadHudAssets() {
  cache ??= new Map(await Promise.all(ASSET_FILES.map(async ([requestPath, file, contentType]) => [
    requestPath,
    { body: await readFile(new URL(file, import.meta.url)), contentType },
  ])));
  return cache;
}
