// K1 (2026-09-15): the canonical Set gains `Kit Host`, a Live-saved copy of
// the Drum Machine Selector Kit (the maintainer: "just use the drum machine rack but make
// a copy"). Live writes the copy, not this script: a fresh persistence scratch
// Project is opened, the observer loads the kit onto `ARR-Kit-Host`, Live's own
// Save writes it, and the guarded quit discards nothing but verified bytes.
// The saved Set is then installed over the canonical fixture with the track
// renamed `Kit Host` (every gate asserts no ARR- track at baseline) — the S2b
// precedent (4e7407a) — and the saved variations are written to
// core/adapter/kit-host-variations.js.
//
// usage: node harness/live/author-kit-host.mjs
//   Requires stopped Live and an unlocked screen. Refuses a canonical Set that
//   already holds Kit Host. Prints the new SHA-256 for TEST_SET_SHA256.
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { gunzipSync, gzipSync } from 'node:zlib';
import { KIT_HOST_TRACK } from '../../core/adapter/kit-host-variations.js';
import { kitHostSnapshots } from '../../tools/kit-host-fixture.mjs';
import { PERSISTENCE_TEST_SET, REPO_ROOT, TEST_SET } from './config.mjs';
import { launchTestSet } from './launch-test-set.mjs';
import { createFreshPersistenceCopy } from './live.mjs';
import { sendObserverCommand } from './observer-command.mjs';
import { assertScreenUnlocked, liveIsRunning } from './process.mjs';
import { quitVerifiedLive } from './quit-live.mjs';
import { savePersistenceScratchSet } from './save-scratch-set.mjs';

const LOAD_TRACK = 'ARR-Kit-Host';
const VARIATIONS_MODULE = path.join(REPO_ROOT, 'core', 'adapter', 'kit-host-variations.js');

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');

export function renameKitHost(xml) {
  const names = [`<EffectiveName Value="${LOAD_TRACK}" />`, `<UserName Value="${LOAD_TRACK}" />`];
  let renamed = xml;
  for (const tag of names) {
    const count = renamed.split(tag).length - 1;
    if (count !== 1) throw new Error(`BLOCKED: expected one ${tag} in the saved Set, found ${count}`);
    renamed = renamed.replace(tag, tag.replace(LOAD_TRACK, KIT_HOST_TRACK));
  }
  if (renamed.includes(LOAD_TRACK)) throw new Error(`BLOCKED: ${LOAD_TRACK} survives the rename`);
  return renamed;
}

// Live records where the preset came from as absolute home-directory paths
// (LastPresetRef, BranchSourceContext). They are pointers, not dependencies:
// the kit's samples are Core Library pack references. Blank them the way S4a's
// portableFileRefs blanked the templates' preset pointers.
export function blankHomePaths(xml) {
  const nameAt = xml.indexOf(`<EffectiveName Value="${KIT_HOST_TRACK}" />`);
  const start = xml.lastIndexOf('<MidiTrack ', nameAt);
  const end = xml.indexOf('</MidiTrack>', nameAt);
  const track = xml.slice(start, end).replace(/<Path Value="\/Users\/[^"]*" \/>/gu, '<Path Value="" />');
  return xml.slice(0, start) + track + xml.slice(end);
}

// Live rewrites every RelativePath against where it saved the Set. The
// scratch Project sits deeper than harness/test-show/, so the canonical Set's
// own pointers outside Kit Host come back with extra `../`. Put the canonical
// values back, in order, refusing if the pointers themselves changed.
export function restoreCanonicalRelativePaths(xml, canonicalXml) {
  const tag = /<RelativePath Value="[^"]*" \/>/gu;
  const nameAt = xml.indexOf(`<EffectiveName Value="${KIT_HOST_TRACK}" />`);
  const start = xml.lastIndexOf('<MidiTrack ', nameAt);
  const end = xml.indexOf('</MidiTrack>', nameAt);
  const canonical = canonicalXml.match(tag) ?? [];
  const outside = (text) => text.match(tag) ?? [];
  const before = outside(xml.slice(0, start));
  const after = outside(xml.slice(end));
  if (before.length + after.length !== canonical.length) {
    throw new Error(`BLOCKED: ${before.length + after.length} relative paths outside Kit Host, canonical has ${canonical.length}`);
  }
  let index = 0;
  const restore = (text) => text.replace(tag, () => canonical[index++]);
  return restore(xml.slice(0, start)) + xml.slice(start, end) + restore(xml.slice(end));
}

function variationsModule(snapshots) {
  return `// K1 (2026-09-15): the canonical Set's \`Kit Host\` saved variations, written by
// harness/live/author-kit-host.mjs from the Live-saved Set and checked against
// it by tools/kit-host-fixture.test.mjs. Do not edit by hand.
export const KIT_HOST_TRACK = '${KIT_HOST_TRACK}';
export const KIT_HOST_VARIATIONS = ${JSON.stringify(snapshots, null, 2)};
`;
}

export async function authorKitHost() {
  await assertScreenUnlocked('Kit Host authoring');
  if (await liveIsRunning()) throw new Error('BLOCKED: Kit Host authoring requires stopped Live');
  const canonical = gunzipSync(await readFile(TEST_SET)).toString('utf8');
  if (canonical.includes(`<EffectiveName Value="${KIT_HOST_TRACK}" />`)) {
    throw new Error('BLOCKED: the canonical Set already holds Kit Host');
  }
  const scratchSet = await createFreshPersistenceCopy();
  const launched = await launchTestSet(scratchSet);
  let loaded;
  let savedSha256;
  try {
    loaded = await sendObserverCommand('load_preset', { trackName: LOAD_TRACK }, scratchSet);
    await savePersistenceScratchSet({ expectedLoadedBuild: launched.heartbeatBuild });
    savedSha256 = sha256(await readFile(scratchSet));
  } finally {
    await quitVerifiedLive({
      expectedLoadedBuild: launched.heartbeatBuild,
      expectedSetPath: PERSISTENCE_TEST_SET,
      ...(savedSha256 ? { discardVerifiedScratchSha256: savedSha256 } : {}),
    });
  }
  const saved = gunzipSync(await readFile(scratchSet)).toString('utf8');
  const installed = restoreCanonicalRelativePaths(blankHomePaths(renameKitHost(saved)), canonical);
  const kit = kitHostSnapshots(installed);
  if (!kit || kit.className !== 'DrumGroupDevice' || kit.snapshots.length !== 9) {
    throw new Error(`BLOCKED: the saved Kit Host is not the nine-variation Drum Rack (${JSON.stringify({ className: kit?.className, count: kit?.snapshots?.length })})`);
  }
  const bytes = gzipSync(Buffer.from(installed, 'utf8'));
  await writeFile(TEST_SET, bytes);
  await writeFile(VARIATIONS_MODULE, variationsModule(kit.snapshots));
  return { loaded: loaded.device, savedSha256, testSetSha256: sha256(bytes) };
}

if (process.argv[1] === new URL(import.meta.url).pathname) {
  try {
    process.stdout.write(`${JSON.stringify(await authorKitHost(), null, 2)}\n`);
  } catch (error) {
    process.stderr.write(`${error?.stack ?? error}\n`);
    process.exitCode = 2;
  }
}
