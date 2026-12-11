import assert from 'node:assert/strict';
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { gunzipSync, gzipSync } from 'node:zlib';
import { FakeLive } from '../core/adapter/fake-live.js';
import {
  BLUES_FORM,
  DEMO_ASSET_ALIAS,
  DEMO_BASS_SOURCE_ID,
  DEMO_DRUMS_SOURCE_ID,
  DEMO_ASSET_LABEL,
  DEMO_ASSET_SAMPLE,
  DEMO_ASSET_SLOT,
  DEMO_ASSET_TRACK,
  DEMO_INSTRUMENT_NAME,
  DEMO_INSTRUMENTS,
  DEMO_MIDI_SOURCE_ID,
  DEMO_MIDI_SOURCE_TRACK,
  TEMPLATE_DEMO_SHOW_NAME,
  templateDemoShow,
} from '../core/fixtures/demo-template.js';
import { templateStarterShow } from '../core/fixtures/starter-template.js';
import { analyzePlanForEditor } from '../core/model/editor-analysis.js';
import { serializePlan } from '../core/model/normalize.js';
import { validatePlan } from '../core/model/schema.js';
import { preflightRig } from '../core/setup/preflight.js';
import { encodePlanBlob } from '../device/src/plan-blob.mjs';
import { provisionShowPerformance } from '../device/src/show-performance.mjs';
import {
  DEMO_ASSET_SAMPLE_FILE,
  DEMO_TEMPLATE_SET,
  EXPECTED_RIG_TRACK_NAMES,
  TEMPLATE_GROUPS,
  TEMPLATE_SET,
  checkPortableReferences,
  demoAssetWaveBytes,
  extractPlanBlobBytes,
  portableFileRefs,
  replacePlanBlobBytes,
  verifyDemoTemplateFile,
  verifyDemoTemplateSetBytes,
  verifyTemplateFile,
  verifyTemplateSetBytes,
} from '../harness/live/template-lib.mjs';

function planBlobHex(plan) {
  const dictionary = `${JSON.stringify({ 'Arranger Plan Blob': [...encodePlanBlob(plan)] })}\u0000`;
  return Buffer.from(dictionary, 'utf8').toString('hex');
}

function trackXml(kind, id, name, {
  groupId = -1,
  unfolded = true,
  blobHex,
  inner = '',
} = {}) {
  return [
    `<${kind} Id="${id}">`,
    '<Name>',
    `<EffectiveName Value="${name}" />`,
    `<UserName Value="${name}" />`,
    '</Name>',
    '<Color Value="13" />',
    `<TrackGroupId Value="${groupId}" />`,
    `<TrackUnfolded Value="${unfolded}" />`,
    ...(blobHex ? [
      '<DeviceChain><Devices><MxDeviceAudioEffect Id="0"><BlobSlot><Value>',
      '<MxDBlob Id="8"><Blob>',
      blobHex,
      '</Blob><HasData Value="true" /></MxDBlob>',
      '</Value></BlobSlot></MxDeviceAudioEffect></Devices></DeviceChain>',
    ] : []),
    ...(inner ? [inner] : []),
    `</${kind}>`,
  ].join('\n');
}

function trackKind(alias) {
  return alias.endsWith('-MIDI') ? 'MidiTrack' : 'AudioTrack';
}

/** A minimal grouped .als mirroring the Live 12 markup the verifier reads. */
function syntheticTemplate({
  plan = templateStarterShow(),
  loopGroupUnfolded = false,
  extraTracks = [],
  includeBlob = true,
  gzip = true,
  trackInner = {},
  omitTracks = [],
} = {}) {
  const groupIdByMember = new Map();
  const groupTracks = new Map();
  for (const [groupIndex, group] of TEMPLATE_GROUPS.entries()) {
    const id = 100 + groupIndex;
    for (const member of group.members) groupIdByMember.set(member, id);
    groupTracks.set(group.members[0], trackXml('GroupTrack', id, group.name, {
      unfolded: group.folded ? loopGroupUnfolded : true,
    }));
  }
  let nextId = 1;
  const blocks = [];
  for (const alias of EXPECTED_RIG_TRACK_NAMES) {
    if (groupTracks.has(alias)) blocks.push(groupTracks.get(alias));
    if (omitTracks.includes(alias)) continue;
    blocks.push(trackXml(trackKind(alias), nextId += 1, alias, {
      groupId: groupIdByMember.get(alias) ?? -1,
      ...(alias === 'ARR-Control' && includeBlob ? { blobHex: planBlobHex(plan) } : {}),
      ...(trackInner[alias] ? { inner: trackInner[alias] } : {}),
    }));
  }
  blocks.push(...extraTracks);
  const xml = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<Ableton MajorVersion="5" MinorVersion="12.0_12203" SchemaChangeCount="9">',
    '<LiveSet>',
    '<Tracks>',
    ...blocks,
    '</Tracks>',
    '</LiveSet>',
    '</Ableton>',
  ].join('\n');
  const bytes = Buffer.from(xml, 'utf8');
  return gzip ? gzipSync(bytes) : bytes;
}

test('starter template show validates, compiles, and preflights green on FakeLive with the standard rig', async () => {
  const show = templateStarterShow();
  const validation = validatePlan(show);
  assert.equal(validation.ok, true, JSON.stringify(validation.errors));
  assert.deepEqual(analyzePlanForEditor(show).issues, []);

  const fake = new FakeLive();
  const phases = [];
  const engine = await provisionShowPerformance({
    adapter: fake,
    show,
    printEnabled: true,
    onSetupMetric: (metric) => {
      if (metric.status === 'completed') phases.push(metric.phase);
    },
  });
  assert.deepEqual(phases, ['migration', 'compile', 'unfoldGroups', 'provision', 'bind', 'songPreflight', 'total']);
  assert.equal((await fake.findTracks()).length, EXPECTED_RIG_TRACK_NAMES.length);
  assert.equal(engine.fixedSetup.plan.kind, 'fixed-rig');
  await engine.dispose?.();
});

test('starter template show captures audio only and demands no MIDI instrument', () => {
  const show = templateStarterShow();
  assert.equal(show.songs.length, 1);
  const [song] = show.songs;
  assert.equal(song.sources.every(({ type }) => type === 'audio'), true);
  assert.ok(song.parts.length >= 2, 'starter show needs a couple of parts');
  const records = song.parts.flatMap(({ actions }) => actions.filter(({ type }) => type === 'recordLoop'));
  assert.equal(records.length >= 1, true, 'starter show needs a capture window');
  assert.equal(song.transition.mode, 'wait', 'starter show ends on a hold');
  for (const entry of show.rig.sourceBank.filter(({ type }) => type === 'midi')) {
    assert.equal(entry.captureInputRouting ?? undefined, undefined,
      `MIDI bank entry ${entry.id} must stay unprepared in the blank template`);
  }
});

test('verify reports a missing template file with the grouping-gate reason', async () => {
  const result = await verifyTemplateFile('/nonexistent/Starter.als');
  assert.equal(result.ok, false);
  assert.equal(result.failures.length, 1);
  assert.match(result.failures[0], /F8c grouping gate/u);
});

test('verify accepts a synthetic grouped template Set whose blob decodes to the starter show', () => {
  const result = verifyTemplateSetBytes(syntheticTemplate());
  assert.deepEqual(result.failures, []);
  assert.equal(result.ok, true);
  assert.equal(result.checks.planName, templateStarterShow().name);
  assert.deepEqual(result.checks.groupNames, TEMPLATE_GROUPS.map(({ name }) => name));
});

// S2a: the committed templates predate the ten-Source profile. Their blob
// holds the eight-Source `standard-8x8` rig and their tracks lack
// ARR-S5-MIDI / ARR-S6-MIDI; the load path upgrades the rig and provisioning
// creates the two tracks on first bind, so the verifier proves the template
// AS LOADED, not the bytes.
function eightSourceStarter() {
  const show = templateStarterShow();
  show.rig.id = 'standard-8x8';
  show.rig.sourceBank = show.rig.sourceBank
    .filter(({ id }) => !['source-midi-5', 'source-midi-6'].includes(id));
  return show;
}

test('verify accepts an eight-Source template: the blob loads as the ten-Source starter and S5/S6 may be absent', () => {
  const result = verifyTemplateSetBytes(syntheticTemplate({
    plan: eightSourceStarter(),
    omitTracks: ['ARR-S5-MIDI', 'ARR-S6-MIDI'],
  }));
  assert.deepEqual(result.failures, []);
  assert.equal(result.ok, true);
  assert.equal(serializePlan(result.checks.plan), serializePlan(templateStarterShow()));
  assert.deepEqual(result.checks.provisionedOnFirstBind, ['ARR-S5-MIDI', 'ARR-S6-MIDI']);
});

test('verify still requires every pre-S2a rig track even when the blob is eight-Source', () => {
  const result = verifyTemplateSetBytes(syntheticTemplate({
    plan: eightSourceStarter(),
    omitTracks: ['ARR-S4-MIDI', 'ARR-S5-MIDI', 'ARR-S6-MIDI'],
  }));
  assert.equal(result.ok, false);
  assert.match(result.failures.join('\n'), /ARR-S4-MIDI appears 0 times/u);
});

test('verify rejects bytes that are not a gzip Ableton Set', () => {
  const result = verifyTemplateSetBytes(Buffer.from('not a live set', 'utf8'));
  assert.equal(result.ok, false);
  assert.match(result.failures.join('\n'), /gzip/iu);
});

test('verify rejects a missing plan blob', () => {
  const result = verifyTemplateSetBytes(syntheticTemplate({ includeBlob: false }));
  assert.equal(result.ok, false);
  assert.match(result.failures.join('\n'), /plan blob/iu);
});

test('verify rejects a blob holding some other plan', () => {
  const other = templateStarterShow();
  other.name = 'Not The Starter';
  const result = verifyTemplateSetBytes(syntheticTemplate({ plan: other }));
  assert.equal(result.ok, false);
  assert.match(result.failures.join('\n'), /starter show/iu);
});

test('verify rejects leftover Live default or harness tracks', () => {
  for (const name of ['1 Audio', '2 MIDI', '3-Audio']) {
    const result = verifyTemplateSetBytes(syntheticTemplate({
      extraTracks: [trackXml(name.includes('MIDI') ? 'MidiTrack' : 'AudioTrack', 900, name)],
    }));
    assert.equal(result.ok, false, `expected failure for ${name}`);
    assert.match(result.failures.join('\n'), /default|unexpected/iu);
  }
});

test('verify rejects an unfolded Loop Lanes group', () => {
  const result = verifyTemplateSetBytes(syntheticTemplate({ loopGroupUnfolded: true }));
  assert.equal(result.ok, false);
  assert.match(result.failures.join('\n'), /folded/iu);
});

test('verify rejects a missing rig track', () => {
  const xml = gunzipSync(syntheticTemplate()).toString('utf8')
    .replace(/Value="ARR-Bus"/gu, 'Value="ARR-Missing"');
  const result = verifyTemplateSetBytes(gzipSync(Buffer.from(xml, 'utf8')));
  assert.equal(result.ok, false);
  assert.match(result.failures.join('\n'), /ARR-Bus/u);
});

// --- F8d demo template -----------------------------------------------------

function songActions(song) {
  return song.parts.flatMap(({ actions }) => actions);
}

function instrumentXml(element) {
  return [
    '<DeviceChain><Devices>',
    `<${element} Id="0"><On><Manual Value="true" /></On></${element}>`,
    '</Devices></DeviceChain>',
  ].join('\n');
}

function demoAssetClipXml(relativePath = `Samples/${DEMO_ASSET_SAMPLE}`) {
  return [
    '<ClipSlotList><ClipSlot Id="0"><ClipSlot><Value>',
    '<AudioClip Id="0" Time="0">',
    `<Name Value="${DEMO_ASSET_LABEL}" />`,
    '<SampleRef><FileRef>',
    '<RelativePathType Value="3" />',
    `<RelativePath Value="${relativePath}" />`,
    '<Path Value="" />',
    '</FileRef></SampleRef>',
    '</AudioClip>',
    '</Value></ClipSlot></ClipSlot></ClipSlotList>',
  ].join('\n');
}

/** A synthetic demo .als: the grouped starter markup plus the three instruments and the clip. */
function syntheticDemoTemplate({
  plan = templateDemoShow(),
  without = null,
  assetClip = true,
  relativePath,
  ...rest
} = {}) {
  return syntheticTemplate({
    plan,
    trackInner: {
      ...Object.fromEntries(DEMO_INSTRUMENTS
        .filter(({ role }) => role !== without)
        .map(({ track, element }) => [track, instrumentXml(element)])),
      ...(assetClip ? { [DEMO_ASSET_TRACK]: demoAssetClipXml(relativePath) } : {}),
    },
    ...rest,
  });
}

test('demo template show validates, compiles, and preflights green on FakeLive with a Drift-equipped fake rig', async () => {
  const show = templateDemoShow();
  const validation = validatePlan(show);
  assert.equal(validation.ok, true, JSON.stringify(validation.errors));
  assert.deepEqual(analyzePlanForEditor(show).issues, []);

  const fake = new FakeLive();
  // The authored Demo Set carries the prepared groove clip and the Drift
  // instrument before any preflight runs; seed the fake rig identically.
  await fake.createAssetSlot(DEMO_ASSET_ALIAS, {
    track: DEMO_ASSET_TRACK,
    slot: DEMO_ASSET_SLOT,
    filePath: `/fixtures/${DEMO_ASSET_SAMPLE}`,
    lengthBeats: 32,
  });
  await fake.createMidiTrack(DEMO_MIDI_SOURCE_TRACK);
  fake.defineDevice(DEMO_MIDI_SOURCE_TRACK, {
    name: DEMO_INSTRUMENT_NAME,
    className: DEMO_INSTRUMENT_NAME,
  });

  const phases = [];
  const engine = await provisionShowPerformance({
    adapter: fake,
    show,
    printEnabled: true,
    onSetupMetric: (metric) => {
      if (metric.status === 'completed') phases.push(metric.phase);
    },
  });
  assert.deepEqual(phases, ['migration', 'compile', 'unfoldGroups', 'provision', 'bind', 'songPreflight', 'total']);
  assert.equal((await fake.findTracks()).length, EXPECTED_RIG_TRACK_NAMES.length);
  const rigCheck = await preflightRig(fake, engine.fixedSetup, {
    requiredDevices: [{ trackId: DEMO_MIDI_SOURCE_ID, name: DEMO_INSTRUMENT_NAME }],
  });
  assert.deepEqual(rigCheck.issues, []);
  assert.equal(rigCheck.ok, true);
  await engine.dispose?.();
});

test('demo show teaches one audio loop, then a vamp and a blues for a four-piece band', () => {
  const show = templateDemoShow();
  assert.equal(show.name, TEMPLATE_DEMO_SHOW_NAME);
  assert.deepEqual(show.songs.map(({ name }) => name), ['First Loop', 'Two-Five Vamp', 'Twelve-Bar Blues']);
  const [first, vamp, blues] = show.songs;
  for (const song of show.songs) {
    assert.deepEqual(song.timeSig, { num: 4, den: 4 });
    assert.ok(song.bpm <= 120, `demo tempos stay modest (found ${song.bpm})`);
    const cues = songActions(song).filter(({ type }) => type === 'cue');
    assert.ok(cues.length >= 1 && cues.every(({ text }) => text.length > 0),
      `song ${song.id} needs teaching cues`);
  }

  // Song 1: audio-only — one capture on Ext. In, one asset fire, wait hold.
  assert.equal(first.sources.every(({ type }) => type === 'audio'), true);
  const firstCaptures = songActions(first).filter(({ type }) => type === 'recordLoop');
  assert.equal(firstCaptures.length, 1);
  const firstBank = first.sources.find(({ alias }) => alias === firstCaptures[0].source);
  const audioEntry = show.rig.sourceBank.find(({ id }) => id === firstBank.sourceBankId);
  assert.equal(audioEntry.captureInputRouting, 'Ext. In');
  assert.equal(songActions(first).filter(({ type }) => type === 'launchClip').length, 1);
  assert.equal(first.transition.mode, 'wait');

  // Songs 2 and 3 (maintainer, 2026-12-11): drums, bass and keys on MIDI, guitar on audio.
  const bankOf = (song, alias) => song.sources.find((source) => source.alias === alias).sourceBankId;
  for (const song of [vamp, blues]) {
    assert.equal(bankOf(song, 'Drums'), DEMO_DRUMS_SOURCE_ID);
    assert.equal(bankOf(song, 'Bass'), DEMO_BASS_SOURCE_ID);
    assert.equal(bankOf(song, 'Keys'), DEMO_MIDI_SOURCE_ID);
    assert.equal(bankOf(song, 'Guitar'), 'source-audio-1');
    for (const id of [DEMO_DRUMS_SOURCE_ID, DEMO_BASS_SOURCE_ID, DEMO_MIDI_SOURCE_ID]) {
      assert.equal(show.rig.sourceBank.find((entry) => entry.id === id).captureInputRouting, 'All Ins');
    }
    // His rule: at least one clear bar between one recording and the next,
    // so there is time to pick up the other instrument.
    const takes = expandedCaptures(song);
    for (let index = 1; index < takes.length; index += 1) {
      const gap = takes[index].start - takes[index - 1].end;
      assert.ok(gap >= 1, `${song.name}: ${takes[index].loop} starts ${gap} bar(s) after ${takes[index - 1].loop}`);
    }
  }
  assert.equal(vamp.transition.mode, 'wait');
  assert.equal(songActions(vamp).filter(({ type }) => type === 'monitorOn').length, 1, 'the vamp ends on a live guitar solo');

  // The blues: bass and keys are one take each, transposed through the form;
  // the guitar, being audio, records one bar on each chord.
  const transposed = (source) => new Set(songActions(blues)
    .filter((action) => action.type === 'playLoop' && action.source === source)
    .map(({ transpose }) => transpose?.amount ?? 0));
  assert.deepEqual([...transposed('Bass')].sort((a, b) => a - b), [0, 5, 7]);
  assert.deepEqual([...transposed('Keys')].sort((a, b) => a - b), [0, 5, 7]);
  assert.deepEqual([...transposed('Guitar')], [0]);
  assert.deepEqual(
    songActions(blues).filter(({ type, source }) => type === 'recordLoop' && source === 'Guitar').map(({ loop }) => loop),
    ['Guitar A', 'Guitar D', 'Guitar E'],
  );
  assert.deepEqual(BLUES_FORM.reduce((bars, [, length]) => bars + length, 0), 12);
  assert.equal(songActions(blues).some(({ type, source }) => type === 'monitorOn' && source === 'Guitar Solo'), true);
  assert.equal(blues.transition.mode, 'auto', 'the demo show ends finitely on its own');
});

/** Every REC of a Song on the Song's own bar line, in order (a REC runs on its Part's first occurrence only). */
function expandedCaptures(song) {
  const takes = [];
  const seen = new Set();
  let offset = 0;
  for (const entry of song.arrangement) {
    const { partId, repeats = 1 } = typeof entry === 'string' ? { partId: entry } : entry;
    const part = song.parts.find(({ id }) => id === partId);
    for (let pass = 0; pass < repeats; pass += 1) {
      if (!seen.has(partId)) {
        for (const action of part.actions.filter(({ type }) => type === 'recordLoop')) {
          takes.push({ loop: action.loop, start: offset + action.bar, end: offset + action.bar + action.durationBars });
        }
        seen.add(partId);
      }
      offset += part.bars;
    }
  }
  return takes.sort((a, b) => a.start - b.start);
}

test('demo asset sample is committed under template/Samples and matches its deterministic generator', async () => {
  const bytes = await readFile(DEMO_ASSET_SAMPLE_FILE);
  assert.equal(Buffer.compare(bytes, demoAssetWaveBytes()), 0);
});

test('verify-demo accepts a synthetic Set with the demo blob, its instruments, and a relative asset clip', () => {
  const result = verifyDemoTemplateSetBytes(syntheticDemoTemplate());
  assert.deepEqual(result.failures, []);
  assert.equal(result.ok, true);
  assert.equal(result.checks.planName, TEMPLATE_DEMO_SHOW_NAME);
});

test('verify-demo rejects a Set without the drum kit on the Drums source', () => {
  const result = verifyDemoTemplateSetBytes(syntheticDemoTemplate({ without: 'Drums' }));
  assert.equal(result.ok, false);
  assert.match(result.failures.join('\n'), /Drums instrument \(DrumGroupDevice\)/u);
});

test('verify-demo rejects a Set without the demo asset clip', () => {
  const result = verifyDemoTemplateSetBytes(syntheticDemoTemplate({ assetClip: false }));
  assert.equal(result.ok, false);
  assert.match(result.failures.join('\n'), /asset clip/iu);
});

test('verify-demo rejects an absolute-only sample reference', () => {
  const result = verifyDemoTemplateSetBytes(syntheticDemoTemplate({
    relativePath: `/authoring-machine/project/Samples/${DEMO_ASSET_SAMPLE}`,
  }));
  assert.equal(result.ok, false);
  assert.match(result.failures.join('\n'), /relative/iu);
});

test('verify-demo rejects a blob holding the starter show instead of the demo show', () => {
  const result = verifyDemoTemplateSetBytes(syntheticDemoTemplate({
    plan: templateStarterShow(),
  }));
  assert.equal(result.ok, false);
  assert.match(result.failures.join('\n'), /Demo Show/u);
});

test('verify-demo reports a missing demo template file with the F8d gate reason', async () => {
  const result = await verifyDemoTemplateFile('/nonexistent/Demo.als');
  assert.equal(result.ok, false);
  assert.equal(result.failures.length, 1);
  assert.match(result.failures[0], /F8d/u);
});

// S3b: a model change rewrites the committed templates' plan Blob offline
// (`author-template.mjs reblob`); only the Blob may change.
test('replacePlanBlobBytes rewrites only the Arranger plan Blob, in the saved format', async () => {
  const xml = gunzipSync(await readFile(TEMPLATE_SET)).toString('utf8');
  const bytes = encodePlanBlob(templateStarterShow());
  const next = replacePlanBlobBytes(xml, bytes);
  assert.deepEqual(extractPlanBlobBytes(next), bytes);
  const outside = (text) => text.replace(/<MxDBlob[^>]*>[\s\S]*?<\/MxDBlob>/gu, '<MxDBlob/>');
  assert.equal(outside(next), outside(xml));
  assert.equal(replacePlanBlobBytes(next, bytes), next);
  assert.throws(() => replacePlanBlobBytes('<Ableton/>', bytes), /one Arranger plan Blob/u);
});

test('committed demo template exists and passes full verification (F8d gate)', async (t) => {
  let bytes;
  try {
    bytes = await readFile(DEMO_TEMPLATE_SET);
  } catch (error) {
    if (error?.code === 'ENOENT') {
      t.skip('F8d demo authoring pending: template/Performance Arranger Demo.als is not saved yet');
      return;
    }
    throw error;
  }
  const result = verifyDemoTemplateSetBytes(bytes);
  assert.deepEqual(result.failures, []);
  assert.equal(result.ok, true);
  assert.equal(
    serializePlan(result.checks.plan),
    serializePlan(templateDemoShow()),
  );
});

test('committed starter template exists and passes full verification (F8c gate)', async (t) => {
  let bytes;
  try {
    bytes = await readFile(TEMPLATE_SET);
  } catch (error) {
    if (error?.code === 'ENOENT') {
      t.skip('F8c grouping gate pending: template/Performance Arranger Starter.als is not saved yet');
      return;
    }
    throw error;
  }
  const result = verifyTemplateSetBytes(bytes);
  assert.deepEqual(result.failures, []);
  assert.equal(result.ok, true);
  assert.equal(
    serializePlan(result.checks.plan),
    serializePlan(templateStarterShow()),
  );
});

// S4a (2026-09-14): V8 pinned the Demo's groove falling back to gitignored
// harness/out/ as a `todo`; both templates also named two home directories.
// The committed templates now carry no absolute reference at all and
// template/ is the Live Project the type-3 groove reference resolves against
// (the maintainer heard it resolve that way at the rig, 2026-09-08). What this does
// not prove: that Live loads an empty-Path reference. S4b opens them.
function fileRefXml({ parent = '', id = '', type, relative, path }) {
  const open = parent ? `<${parent} Id="0">` : '';
  const close = parent ? `</${parent}>` : '';
  return [
    open,
    `<FileRef${id ? ` Id="${id}"` : ''}>`,
    `<RelativePathType Value="${type}" />`,
    `<RelativePath Value="${relative}" />`,
    `<Path Value="${path}" />`,
    '<Type Value="2" />',
    '<OriginalFileSize Value="0" />',
    '</FileRef>',
    close,
  ].join('\n');
}

const DEVICE_RELATIVE = 'Max for Live Devices/Arranger/Arranger.amxd';
const NSH_PRESET = '/Users/performer/Library/Application Support/Ableton/Live 11 Core Library/Devices/Audio Effects/Simple Delay/Dotted Eighth Note.adv';

function referenceSet(refs) {
  return `<Ableton><LiveSet>\n<Before Value="kept" />\n${refs.join('\n<Between />\n')}\n</LiveSet></Ableton>`;
}

test('portableFileRefs keeps relative references, empties their Path, and blanks foreign preset references', () => {
  const xml = referenceSet([
    fileRefXml({ parent: 'OriginalFileRef', id: '0', type: 6, relative: DEVICE_RELATIVE, path: `/Users/someone/Music/Ableton/User Library/${DEVICE_RELATIVE}` }),
    fileRefXml({ parent: 'MxPatchRef', type: 6, relative: DEVICE_RELATIVE, path: `/Users/someone/Music/Ableton/User Library/${DEVICE_RELATIVE}` }),
    fileRefXml({ parent: 'SampleRef', type: 3, relative: `Samples/${DEMO_ASSET_SAMPLE}`, path: `/Users/someone/project/Samples/${DEMO_ASSET_SAMPLE}` }),
    fileRefXml({ parent: 'OriginalFileRef', id: '0', type: 5, relative: 'Devices/Audio Effects/Simple Delay/Dotted Eighth Note.adv', path: '/Dotted Eighth Note.adv' }),
    fileRefXml({ parent: 'FilePresetRef', type: 1, relative: '../../../../../../../Reverb Default.adv', path: '/Reverb Default.adv' }),
    fileRefXml({ parent: 'FilePresetRef', id: '0', type: 1, relative: `../../../../../..${NSH_PRESET.slice('/Users'.length)}`, path: NSH_PRESET }),
    fileRefXml({ parent: 'AbletonDefaultPresetRef', type: 0, relative: '', path: '' }),
  ]);
  const next = portableFileRefs(xml);
  const refs = [...next.matchAll(/<FileRef[^>]*>([\s\S]*?)<\/FileRef>/gu)].map(([, body]) => ({
    type: body.match(/<RelativePathType Value="([^"]*)"/u)[1],
    relative: body.match(/<RelativePath Value="([^"]*)"/u)[1],
    path: body.match(/<Path Value="([^"]*)"/u)[1],
  }));
  assert.deepEqual(refs, [
    { type: '6', relative: DEVICE_RELATIVE, path: '' },
    { type: '6', relative: DEVICE_RELATIVE, path: '' },
    { type: '3', relative: `Samples/${DEMO_ASSET_SAMPLE}`, path: '' },
    { type: '5', relative: 'Devices/Audio Effects/Simple Delay/Dotted Eighth Note.adv', path: '' },
    { type: '0', relative: '', path: '' },
    { type: '0', relative: '', path: '' },
    { type: '0', relative: '', path: '' },
  ]);
  const outside = (text) => text.replace(/<FileRef[^>]*>[\s\S]*?<\/FileRef>/gu, '<FileRef/>');
  assert.equal(outside(next), outside(xml));
  assert.equal(portableFileRefs(next), next);
  const failures = [];
  checkPortableReferences(next, failures);
  assert.deepEqual(failures, []);
});

test('portableFileRefs refuses a reference it has no rule for, by name', () => {
  for (const ref of [
    fileRefXml({ parent: 'SampleRef', type: 1, relative: '../elsewhere/loop.wav', path: '/Users/someone/elsewhere/loop.wav' }),
    fileRefXml({ parent: 'SampleRef', type: 3, relative: 'Recorded/take.wav', path: '/Users/someone/project/Recorded/take.wav' }),
    fileRefXml({ parent: 'MxPatchRef', type: 6, relative: 'Max for Live Devices/Other/Other.amxd', path: '' }),
  ]) {
    assert.throws(() => portableFileRefs(referenceSet([ref])), /no portable rule for a FileRef/u);
  }
});

test('checkPortableReferences names every absolute or climbing reference', () => {
  const failures = [];
  checkPortableReferences(referenceSet([
    fileRefXml({ parent: 'MxPatchRef', type: 6, relative: DEVICE_RELATIVE, path: `/Users/someone/${DEVICE_RELATIVE}` }),
    fileRefXml({ parent: 'FilePresetRef', type: 1, relative: '../../Reverb Default.adv', path: '' }),
  ]), failures);
  assert.equal(failures.length, 2);
  assert.match(failures[0], /absolute Path/u);
  assert.match(failures[1], /Reverb Default/u);
});

for (const [label, file] of [['Starter', TEMPLATE_SET], ['Demo', DEMO_TEMPLATE_SET]]) {
  test(`committed ${label} template carries no absolute reference and is already portable`, async () => {
    const xml = gunzipSync(await readFile(file)).toString('utf8');
    assert.equal(xml.includes('/Users/'), false, 'a home directory survives in the Set');
    const failures = [];
    checkPortableReferences(xml, failures);
    assert.deepEqual(failures, []);
    assert.equal(portableFileRefs(xml), xml);
  });
}

test('template/ is a Live Project, so the Demo groove resolves inside the committed tree', async () => {
  const marker = await stat(path.join(path.dirname(DEMO_TEMPLATE_SET), 'Ableton Project Info'));
  assert.equal(marker.isDirectory(), true);
  const xml = gunzipSync(await readFile(DEMO_TEMPLATE_SET)).toString('utf8');
  assert.match(xml, new RegExp(`<RelativePathType Value="3" />\\s*<RelativePath Value="Samples/${DEMO_ASSET_SAMPLE}" />\\s*<Path Value="" />`, 'u'));
});
