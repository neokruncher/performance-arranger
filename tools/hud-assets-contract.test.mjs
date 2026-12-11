// The served asset table must satisfy the browser, not just the file system.
//
// On 2026-09-03 S6 added `import … from './song-geometry.js'` to the editor
// and registered the file in hud/assets.mjs, but the bundler kept a private
// copy of that table and was not updated. Source-served Playwright runs stayed
// green because they import hud/assets.mjs directly; the bundled runtime that
// actually runs inside Live 404ed the import, so the whole editor module graph
// failed and the editor rendered as empty shell markup with dead buttons. No
// automated gate loads the bundled editor in a browser, so nothing caught it.
//
// These tests encode what the browser does: resolve every import against the
// REQUEST path it was served from, and require the table to answer.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { ASSET_FILES } from '../hud/assets.mjs';

const HUD_DIRECTORY = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'hud');
const JAVASCRIPT = /javascript/u;
const HTML = /html/u;

/** requestPath -> on-disk file, exactly as the runtime will serve it. */
function servedTable() {
  return new Map(ASSET_FILES.map(([requestPath, file, contentType]) => [
    requestPath,
    { file: path.join(HUD_DIRECTORY, file), contentType },
  ]));
}

/** Static import specifiers, including dynamic import() and bare side effects. */
function importSpecifiers(source) {
  return [
    ...source.matchAll(/(?:^|[\s;}])(?:import|export)[^'"]*?from\s*['"]([^'"]+)['"]/gu),
    ...source.matchAll(/\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/gu),
    ...source.matchAll(/^\s*import\s*['"]([^'"]+)['"]/gmu),
  ].map((match) => match[1]);
}

/** What a browser asks for, given a specifier seen at a request path. */
function resolveRequestPath(fromRequestPath, specifier) {
  if (/^[a-z][a-z0-9+.-]*:/iu.test(specifier)) return specifier;
  return new URL(specifier, `http://runtime${fromRequestPath}`).pathname;
}

test('every module imported by a served script is itself served', async () => {
  const table = servedTable();
  const missing = [];
  for (const [requestPath, { file, contentType }] of table) {
    if (!JAVASCRIPT.test(contentType)) continue;
    const source = await readFile(file, 'utf8');
    for (const specifier of new Set(importSpecifiers(source))) {
      const resolved = resolveRequestPath(requestPath, specifier);
      if (/^[a-z][a-z0-9+.-]*:/iu.test(resolved)) {
        missing.push(`${requestPath} imports off-runtime ${specifier}`);
      } else if (!table.has(resolved)) {
        missing.push(`${requestPath} imports ${specifier} -> ${resolved}, which the runtime does not serve`);
      }
    }
  }
  assert.deepEqual(missing, [], `unserved imports would blank the page:\n${missing.join('\n')}`);
});

test('every script and stylesheet a served page references is itself served', async () => {
  const table = servedTable();
  const missing = [];
  for (const [requestPath, { file, contentType }] of table) {
    if (!HTML.test(contentType)) continue;
    const source = await readFile(file, 'utf8');
    const references = [
      ...source.matchAll(/<script[^>]*\ssrc="([^"]+)"/gu),
      ...source.matchAll(/<link[^>]*\shref="([^"]+)"/gu),
    ].map((match) => match[1]);
    for (const reference of new Set(references)) {
      const resolved = resolveRequestPath(requestPath, reference);
      if (!table.has(resolved)) {
        missing.push(`${requestPath} references ${reference} -> ${resolved}, which the runtime does not serve`);
      }
    }
  }
  assert.deepEqual(missing, [], `unserved page references:\n${missing.join('\n')}`);
});

test('every served module is reachable from a served page', async () => {
  // A table entry nothing loads is dead weight, but more usefully: this fails
  // when a rename leaves the old path listed and the new one absent.
  const table = servedTable();
  const reachable = new Set();
  const queue = [];
  for (const [requestPath, { file, contentType }] of table) {
    if (!HTML.test(contentType)) continue;
    const source = await readFile(file, 'utf8');
    for (const match of source.matchAll(/<script[^>]*\ssrc="([^"]+)"/gu)) {
      queue.push(resolveRequestPath(requestPath, match[1]));
    }
  }
  while (queue.length) {
    const requestPath = queue.shift();
    if (reachable.has(requestPath) || !table.has(requestPath)) continue;
    reachable.add(requestPath);
    const { file, contentType } = table.get(requestPath);
    if (!JAVASCRIPT.test(contentType)) continue;
    const source = await readFile(file, 'utf8');
    for (const specifier of importSpecifiers(source)) {
      queue.push(resolveRequestPath(requestPath, specifier));
    }
  }
  const orphans = [...table]
    .filter(([requestPath, { contentType }]) => JAVASCRIPT.test(contentType) && !reachable.has(requestPath))
    .map(([requestPath]) => requestPath);
  assert.deepEqual(orphans, [], `served modules no page loads: ${orphans.join(', ')}`);
});
