// F8c — offline verification for the committed blank starter template.
// Pure functions only: no Live process, no network, no LOM. The authoring
// CLI (author-template.mjs) and the unit tests (tools/author-template.
// test.mjs) share this module.
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';
import { REPO_ROOT } from './config.mjs';
import { waveFile } from './wave-file.mjs';
import {
  DEMO_ASSET_SAMPLE,
  DEMO_ASSET_TRACK,
  DEMO_INSTRUMENTS,
  templateDemoShow,
} from '../../core/fixtures/demo-template.js';
import { templateStarterShow } from '../../core/fixtures/starter-template.js';
import { serializePlan } from '../../core/model/normalize.js';
import { migratePlan, resolveActiveSet } from '../../core/model/sets.js';
import { STANDARD_RIG_PROFILE, buildRigTopology } from '../../core/setup/rig-profile.js';
import { decodePlanBlob } from '../../device/src/plan-blob.mjs';

export const TEMPLATE_SET = path.join(
  REPO_ROOT,
  'template',
  'Performance Arranger Starter.als',
);

export const DEMO_TEMPLATE_SET = path.join(
  REPO_ROOT,
  'template',
  'Performance Arranger Demo.als',
);

/** The committed demo groove sample the Demo Set references relatively. */
export const DEMO_ASSET_SAMPLE_FILE = path.join(
  REPO_ROOT,
  'template',
  'Samples',
  DEMO_ASSET_SAMPLE,
);

/**
 * Deterministic demo groove bytes: two 4/4 bars at Song 1's 100 BPM. The
 * committed template/Samples WAV must equal these bytes exactly.
 */
export function demoAssetWaveBytes() {
  return waveFile({
    frequency: 196,
    seconds: 4.8,
    amplitude: 0.3,
    fade: true,
  });
}

/** Rig track names in the required template order (design note §12.1). */
export const EXPECTED_RIG_TRACK_NAMES = Object.freeze(
  buildRigTopology(STANDARD_RIG_PROFILE, { printEnabled: true })
    .tracks.map(({ trackAlias }) => trackAlias),
);

const aliases = (entries) => entries.map(({ trackAlias }) => trackAlias);

/**
 * S2a: the committed templates predate the ten-Source profile, and (the maintainer,
 * 2026-09-19) the eight-MIDI-lane profile. These Sources and lanes are not
 * in their tracks; the load path upgrades the persisted rig and
 * provisioning creates them on the Set's first bind, so the verifier
 * accepts them absent (never duplicated, never out of order when present).
 */
export const PROVISIONED_ON_FIRST_BIND = Object.freeze([
  ...aliases(
    STANDARD_RIG_PROFILE.sourceBank.filter(({ id }) => (
      ['source-midi-5', 'source-midi-6', 'source-midi-7', 'source-midi-8'].includes(id)
    )),
  ),
  ...aliases(
    STANDARD_RIG_PROFILE.loopLanes.filter(({ id }) => (
      ['loop-midi-5', 'loop-midi-6', 'loop-midi-7', 'loop-midi-8'].includes(id)
    )),
  ),
]);

/**
 * The maintainer's F8c grouping ruling: audio sources, MIDI sources, and assets each
 * grouped; loop lanes grouped AND collapsed; returns tucked (the tuck is
 * GUI-only view state and stays humanly confirmed). Group names are typed
 * during the human gate exactly as printed by the blocked-for-grouping
 * report.
 */
export const TEMPLATE_GROUPS = Object.freeze([
  Object.freeze({
    name: 'Audio Source',  // the maintainer's naming at the F8c gate (2026-09-01)
    members: Object.freeze(aliases(STANDARD_RIG_PROFILE.sourceBank.filter(({ type }) => type === 'audio'))),
    folded: false,
  }),
  Object.freeze({
    name: 'Midi Sources',  // the maintainer's naming at the F8c gate (2026-09-01)
    members: Object.freeze(aliases(STANDARD_RIG_PROFILE.sourceBank.filter(({ type }) => type === 'midi'))),
    folded: false,
  }),
  Object.freeze({
    name: 'Clips',  // the maintainer's naming at the F8c gate (2026-09-01)
    members: Object.freeze(aliases(STANDARD_RIG_PROFILE.assetLanes)),
    folded: false,
  }),
  Object.freeze({
    name: 'Loops',  // the maintainer's naming at the F8c gate (2026-09-01)
    members: Object.freeze(aliases(STANDARD_RIG_PROFILE.loopLanes)),
    folded: true,
  }),
]);

/** Live default names ("1 Audio", "2 MIDI") and harness inputs ("3-Audio"). */
export const DEFAULT_TRACK_NAME_PATTERN = /^\d+[ -](?:Audio|MIDI)$/iu;

const TRACK_ELEMENT = /<(AudioTrack|MidiTrack|GroupTrack)\s+Id="(-?\d+)"[^>]*>([\s\S]*?)<\/\1>/gu;
const BLOB_ELEMENT = /<MxDBlob[^>]*>\s*<Blob>\s*([\s\S]*?)\s*<\/Blob>/gu;

function firstValue(region, element) {
  const match = region.match(new RegExp(`<${element} Value="([^"]*)"`, 'u'));
  return match ? match[1] : undefined;
}

const KIND_BY_ELEMENT = { AudioTrack: 'audio', MidiTrack: 'midi', GroupTrack: 'group' };

/** Extract every Session track of the Set XML in document order. */
export function parseAlsTracks(xml) {
  const tracks = [];
  for (const [, element, id, region] of xml.matchAll(TRACK_ELEMENT)) {
    tracks.push({
      kind: KIND_BY_ELEMENT[element],
      id: Number(id),
      name: firstValue(region, 'EffectiveName') ?? '',
      trackGroupId: Number(firstValue(region, 'TrackGroupId') ?? '-1'),
      unfolded: firstValue(region, 'TrackUnfolded') !== 'false',
      hasPlanBlob: extractPlanBlobBytes(region) !== null,
    });
  }
  return tracks;
}

/** Decode the first Arranger pattr blob in the given XML region, if any. */
export function extractPlanBlobBytes(xml) {
  for (const [, hex] of xml.matchAll(BLOB_ELEMENT)) {
    let dictionary;
    try {
      dictionary = JSON.parse(
        Buffer.from(hex.replace(/\s+/gu, ''), 'hex').toString('utf8').replace(/\0+$/u, ''),
      );
    } catch {
      continue;
    }
    const bytes = dictionary?.['Arranger Plan Blob'];
    if (Array.isArray(bytes)) return bytes.map((value) => Number(value));
  }
  return null;
}

// S3b: no backward compatibility means a model change refuses the committed
// templates' saved plans. Their Blob is rewritten offline from the template's
// source (core/fixtures/*-template.js) in the format Max saved it — the
// dictionary as JSON text, hex, 40 bytes a line, NUL-terminated — and nothing
// else in the Set changes. What this does not prove: that Live loads the
// rewritten Set; a Live pass on a scratch copy does.
const PLAN_BLOB_REGION = /(<MxDBlob[^>]*>\s*<Blob>)(\s*)([\s\S]*?)(\s*<\/Blob>)/gu;

export function replacePlanBlobBytes(xml, bytes) {
  let replaced = 0;
  const next = xml.replace(PLAN_BLOB_REGION, (whole, open, lead, hex, close) => {
    let dictionary;
    try {
      dictionary = JSON.parse(
        Buffer.from(hex.replace(/\s+/gu, ''), 'hex').toString('utf8').replace(/\0+$/u, ''),
      );
    } catch {
      return whole;
    }
    if (!Array.isArray(dictionary?.['Arranger Plan Blob'])) return whole;
    replaced += 1;
    const indent = lead.slice(lead.lastIndexOf('\n') + 1);
    const text = `{\n    "Arranger Plan Blob": [ ${bytes.join(', ')} ]\n}\0`;
    const lines = Buffer.from(text, 'utf8').toString('hex').toUpperCase().match(/.{1,80}/gu);
    return `${open}${lead}${lines.join(`\n${indent}`)}${close}`;
  });
  if (replaced !== 1) throw new Error(`expected one Arranger plan Blob in the Set, found ${replaced}`);
  return next;
}

// S4a (2026-09-14): the committed templates carry no absolute file reference.
// Live stores each reference twice — a relative one and an absolute fallback
// (`Path`) — and the fallbacks named the authoring machine's User Library,
// gitignored harness/out/, and another user's Live 11 Core Library. The
// relative half is what travels: the device is User-Library relative (type 6,
// never a Collect All copy — a per-Set device is the staleness that cost
// eleven days), the groove is Project relative (type 3, template/ being the
// Project), a Core Library preset or sample is Core relative (type 5; type 7
// for the impulse responses a factory kit's reverb loads, 2026-12-11). A
// "last preset" pointer, a file's or a device default's, (the Gen Purpose Kit
// carries its sound designer's), is likewise blanked: A "last preset"
// pointer into a foreign file (type 1) is blanked to the empty reference Live
// writes itself for Drift. Anything else is refused by name, never guessed.
// What this does not prove: that Live resolves an empty Path; S4b opens them.
const FILE_REF_REGION = /<FileRef(?:\s[^>]*)?>([\s\S]*?)<\/FileRef>/gu;
const ARRANGER_DEVICE_RELATIVE = 'Max for Live Devices/Arranger/Arranger.amxd';

function referenceParts(body) {
  return {
    type: firstValue(body, 'RelativePathType'),
    relative: firstValue(body, 'RelativePath') ?? '',
    path: firstValue(body, 'Path') ?? '',
  };
}

function setValue(body, element, value) {
  return body.replace(new RegExp(`(<${element} Value=")[^"]*(")`, 'u'), `$1${value}$2`);
}

function climbs(relative) {
  return relative.startsWith('/') || relative.split('/').includes('..');
}

export function portableFileRefs(xml) {
  return xml.replace(FILE_REF_REGION, (whole, body, offset) => {
    const { type, relative } = referenceParts(body);
    const underPreset = /<(?:FilePresetRef|AbletonDefaultPresetRef)(?:\s[^>]*)?>\s*$/u.test(xml.slice(Math.max(0, offset - 80), offset));
    let next;
    if (type === '0' && relative === '') {
      next = setValue(body, 'Path', '');
    } else if (
      (type === '6' && relative === ARRANGER_DEVICE_RELATIVE)
      || (type === '3' && /^Samples\/[^/]+$/u.test(relative))
      || ((type === '5' || type === '7') && relative !== '' && !climbs(relative))
    ) {
      next = setValue(body, 'Path', '');
    } else if (type === '1' && underPreset) {
      next = setValue(setValue(setValue(body, 'RelativePathType', '0'), 'RelativePath', ''), 'Path', '');
    } else {
      throw new Error(`no portable rule for a FileRef of RelativePathType ${type} at "${relative}"`);
    }
    return whole.replace(body, () => next);
  });
}

export function checkPortableReferences(xml, failures) {
  for (const [, body] of xml.matchAll(FILE_REF_REGION)) {
    const { type, relative, path: absolute } = referenceParts(body);
    if (absolute !== '') {
      failures.push(`a file reference keeps an absolute Path: ${absolute}`);
    } else if (climbs(relative)) {
      failures.push(`a file reference climbs out of its base (type ${type}): ${relative}`);
    }
  }
}

function checkPlanBlob(xml, tracks, expectedPlan, failures) {
  const bytes = extractPlanBlobBytes(xml);
  if (!bytes) {
    failures.push('no Arranger pattr plan blob found in the Set');
    return null;
  }
  const control = tracks.find(({ name }) => name === 'ARR-Control');
  if (control && !control.hasPlanBlob) {
    failures.push('the plan blob is not on the ARR-Control track');
  }
  const decoded = decodePlanBlob(bytes);
  if (!decoded) {
    failures.push('the Arranger plan blob does not decode');
    return null;
  }
  // S2a: compare the blob AS THE RUNTIME LOADS IT — through the same
  // migration every plan passes (core/model/sets.js migratePlan), which
  // upgrades an eight-Source standard rig to the current profile — not the
  // persisted bytes. What this no longer proves: that the committed bytes
  // themselves name the current profile.
  const migration = migratePlan(decoded);
  if (!migration.ok) {
    failures.push(`the Arranger plan blob does not load: ${JSON.stringify(migration.issues)}`);
    return null;
  }
  const plan = resolveActiveSet(migration.plan);
  if (serializePlan(plan) !== serializePlan(expectedPlan)) {
    failures.push(`the plan blob does not load as the expected "${expectedPlan.name}" show `
      + `(found "${plan?.name}")`);
  }
  return plan;
}

function checkRigTracks(tracks, failures) {
  const laneTracks = tracks.filter(({ kind }) => kind !== 'group');
  const namesInOrder = laneTracks.map(({ name }) => name);
  let allPresentOnce = true;
  const provisionedOnFirstBind = [];
  for (const expected of EXPECTED_RIG_TRACK_NAMES) {
    const count = namesInOrder.filter((name) => name === expected).length;
    if (count === 0 && PROVISIONED_ON_FIRST_BIND.includes(expected)) {
      provisionedOnFirstBind.push(expected);
      continue;
    }
    if (count !== 1) {
      failures.push(`rig track ${expected} appears ${count} times (expected once)`);
      allPresentOnce = false;
    }
  }
  const rigInDocumentOrder = namesInOrder
    .filter((name) => EXPECTED_RIG_TRACK_NAMES.includes(name));
  const expectedOrder = EXPECTED_RIG_TRACK_NAMES
    .filter((name) => !provisionedOnFirstBind.includes(name));
  if (
    allPresentOnce
    && rigInDocumentOrder.join(' ') !== expectedOrder.join(' ')
  ) {
    failures.push(`rig tracks are out of order: ${rigInDocumentOrder.join(', ')}`);
  }
  for (const track of laneTracks) {
    if (DEFAULT_TRACK_NAME_PATTERN.test(track.name)) {
      failures.push(`Live default/harness track left in the template: ${track.name}`);
    } else if (!EXPECTED_RIG_TRACK_NAMES.includes(track.name)) {
      failures.push(`unexpected non-rig track in the template: ${track.name}`);
    }
  }
  return provisionedOnFirstBind;
}

function checkGroups(tracks, failures) {
  const groupNames = [];
  for (const expected of TEMPLATE_GROUPS) {
    const groups = tracks.filter(({ kind, name }) => kind === 'group' && name === expected.name);
    if (groups.length !== 1) {
      failures.push(`group "${expected.name}" appears ${groups.length} times (expected once)`);
      continue;
    }
    const [group] = groups;
    groupNames.push(group.name);
    for (const member of expected.members) {
      const track = tracks.find(({ kind, name }) => kind !== 'group' && name === member);
      if (track && track.trackGroupId !== group.id) {
        failures.push(`${member} is not inside the "${expected.name}" group`);
      }
    }
    if (expected.folded && group.unfolded) {
      failures.push(`group "${expected.name}" must be collapsed (folded)`);
    }
  }
  for (const track of tracks.filter(({ kind }) => kind === 'group')) {
    if (!TEMPLATE_GROUPS.some(({ name }) => name === track.name)) {
      failures.push(`unexpected group track: ${track.name}`);
    }
  }
  return groupNames;
}

/** Verify decompressed Set XML. Returns { ok, failures, checks }. */
export function verifyTemplateXml(xml, { expectedPlan = templateStarterShow() } = {}) {
  const failures = [];
  if (!xml.includes('<Ableton ')) {
    return { ok: false, failures: ['the file is not an Ableton Live Set XML document'], checks: {} };
  }
  const tracks = parseAlsTracks(xml);
  const plan = checkPlanBlob(xml, tracks, expectedPlan, failures);
  const provisionedOnFirstBind = checkRigTracks(tracks, failures);
  const groupNames = checkGroups(tracks, failures);
  checkPortableReferences(xml, failures);
  return {
    ok: failures.length === 0,
    failures,
    checks: {
      trackCount: tracks.length,
      rigTrackCount: EXPECTED_RIG_TRACK_NAMES.length,
      provisionedOnFirstBind,
      groupNames,
      plan,
      planName: plan?.name,
    },
  };
}

/** Verify raw .als bytes (gzip-compressed Ableton XML). */
export function verifyTemplateSetBytes(bytes, options = {}) {
  let xml;
  try {
    xml = gunzipSync(bytes).toString('utf8');
  } catch {
    return {
      ok: false,
      failures: ['the file is not a gzip-compressed Ableton Live Set'],
      checks: {},
    };
  }
  return verifyTemplateXml(xml, options);
}

/** Verify the committed template file on disk. */
export async function verifyTemplateFile(file = TEMPLATE_SET, options = {}) {
  let bytes;
  try {
    bytes = await readFile(file);
  } catch (error) {
    if (error?.code === 'ENOENT') {
      return {
        ok: false,
        failures: [
          `template Set is missing (F8c grouping gate not completed yet): ${file}`,
        ],
        checks: {},
      };
    }
    throw error;
  }
  return verifyTemplateSetBytes(bytes, options);
}

// --- F8d demo template -----------------------------------------------------

/** Find the XML region of the named Session track, if present. */
function trackRegionByName(xml, name) {
  for (const [, , , region] of xml.matchAll(TRACK_ELEMENT)) {
    if (firstValue(region, 'EffectiveName') === name) return region;
  }
  return null;
}

function checkDemoInstruments(xml, failures) {
  for (const { role, track, element } of DEMO_INSTRUMENTS) {
    const region = trackRegionByName(xml, track);
    if (!region) continue; // the rig-track check already reports the missing track
    if (!new RegExp(`<${element}[\\s/>]`, 'u').test(region)) {
      failures.push(`the ${role} instrument (${element}) is missing on ${track}`);
    }
  }
}

function checkDemoAssetClip(xml, failures) {
  const region = trackRegionByName(xml, DEMO_ASSET_TRACK);
  if (!region) return; // the rig-track check already reports the missing track
  if (!/<AudioClip[\s>]/u.test(region)) {
    failures.push(`demo asset clip is missing on ${DEMO_ASSET_TRACK}`);
    return;
  }
  const relatives = [...region.matchAll(/<RelativePath Value="([^"]*)"/gu)]
    .map(([, value]) => value);
  const relativeReference = relatives.some((value) => (
    value.length > 0
    && !value.startsWith('/')
    && value.split('/').pop() === DEMO_ASSET_SAMPLE
  ));
  if (!relativeReference) {
    failures.push(`demo asset clip lacks a relative sample reference to ${DEMO_ASSET_SAMPLE}`);
  }
}

/**
 * Verify decompressed Demo Set XML: everything the starter verification
 * demands (grouping inherited, rig order, blob on ARR-Control) but decoding
 * to the demo show, plus the keys, bass and drum instruments on their MIDI
 * Sources and the prepared groove clip with a relative sample reference.
 */
export function verifyDemoTemplateXml(xml) {
  const base = verifyTemplateXml(xml, { expectedPlan: templateDemoShow() });
  const failures = [...base.failures];
  if (xml.includes('<Ableton ')) {
    checkDemoInstruments(xml, failures);
    checkDemoAssetClip(xml, failures);
  }
  return { ok: failures.length === 0, failures, checks: base.checks };
}

/** Verify raw Demo Set bytes (gzip-compressed Ableton XML). */
export function verifyDemoTemplateSetBytes(bytes) {
  let xml;
  try {
    xml = gunzipSync(bytes).toString('utf8');
  } catch {
    return {
      ok: false,
      failures: ['the file is not a gzip-compressed Ableton Live Set'],
      checks: {},
    };
  }
  return verifyDemoTemplateXml(xml);
}

/** Verify the committed demo template file on disk. */
export async function verifyDemoTemplateFile(file = DEMO_TEMPLATE_SET) {
  let bytes;
  try {
    bytes = await readFile(file);
  } catch (error) {
    if (error?.code === 'ENOENT') {
      return {
        ok: false,
        failures: [
          `demo template Set is missing (F8d demo authoring not completed yet): ${file}`,
        ],
        checks: {},
      };
    }
    throw error;
  }
  return verifyDemoTemplateSetBytes(bytes);
}
