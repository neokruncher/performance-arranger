import assert from 'node:assert/strict';
import { defaultWarningBars } from './types.js';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_ONE_SHOT_QUANTIZATION,
  DEFAULT_CAPTURE_METRONOME,
  DEFAULT_QUANTIZATION,
  DEFAULT_WARNING_BARS,
  normalizePlan,
  parsePlan,
  serializePlan,
} from './normalize.js';
import { representativeFixedPoolShow } from '../fixtures/representative-12-bars.js';
import { barLengthBeats, validatePlan } from './schema.js';
import { wrapAsLibrary } from './sets.js';

const fixtureDirectory = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  'fixtures',
);

async function loadFixture(relativePath) {
  return parsePlan(await readFile(path.join(fixtureDirectory, relativePath), 'utf8'));
}

function assertStableRoundTrip(plan) {
  const first = serializePlan(normalizePlan(plan));
  const second = serializePlan(normalizePlan(parsePlan(first)));
  assert.equal(second, first);
}

test('valid Show fixtures normalize, validate, and serialize byte-stably', async () => {
  for (const name of ['northern-lights.json', 'show-3-songs.json']) {
    const plan = normalizePlan(await loadFixture(name));
    assert.deepEqual(validatePlan(plan), { ok: true, errors: [] }, name);
    assertStableRoundTrip(plan);
  }
});

test('schema-v2 round-trips both automatic Sources and existing advanced lane pins', () => {
  const automatic = representativeFixedPoolShow();
  assert.deepEqual(validatePlan(automatic), { ok: true, errors: [] });
  assert.equal(automatic.songs[0].sources.every((source) => source.laneIds === undefined), true);
  assertStableRoundTrip(automatic);

  const pinned = structuredClone(automatic);
  const pins = {
    Bass: ['loop-midi-1'],
    Guitar: ['loop-audio-1', 'loop-audio-2'],
    Synth: ['loop-midi-2'],
  };
  for (const source of pinned.songs[0].sources) source.laneIds = pins[source.alias];
  assert.deepEqual(validatePlan(pinned), { ok: true, errors: [] });
  assertStableRoundTrip(pinned);
});

test('schema-v2 round-trips prepared Source labels and discovered Asset references additively', () => {
  const show = representativeFixedPoolShow();
  const preparedSource = show.rig.sourceBank.find(({ id }) => id === 'source-audio-1');
  preparedSource.preparedState = 'Scarlett Guitar · amp preset';
  show.songs[0].sources.push({
    alias: 'Vocal',
    type: 'audio',
    sourceBankId: 'source-audio-1',
    loops: [],
  });
  Object.assign(show.songs[0].assets[0], {
    slot: 0,
    preparedId: 'asset-audio-1:0',
    label: 'Drums Main',
    fileIdentity: 'fixture:/audio/drums-main.wav',
  });

  const restored = normalizePlan(parsePlan(serializePlan(show)));
  assert.deepEqual(validatePlan(restored), { ok: true, errors: [] });
  assert.equal(
    restored.rig.sourceBank.find(({ id }) => id === 'source-audio-1').preparedState,
    'Scarlett Guitar · amp preset',
  );
  assert.deepEqual(
    restored.songs[0].sources.filter(({ sourceBankId }) => sourceBankId === 'source-audio-1')
      .map(({ alias }) => alias),
    ['Guitar', 'Vocal'],
  );
  assert.deepEqual(restored.songs[0].assets[0], show.songs[0].assets[0]);
  assertStableRoundTrip(restored);
});

test('schema-v2 rejects slotless prerecorded Clips before canonical import', () => {
  const show = representativeFixedPoolShow();
  delete show.songs[0].assets[0].slot;
  delete show.songs[0].assets[0].preparedId;
  const validation = validatePlan(show);
  assert.equal(validation.ok, false);
  assert.deepEqual(
    validation.errors.filter(({ path }) => path.includes('.assets[0]')).map(({ code }) => code),
    ['asset.slot_missing', 'asset.prepared_id_missing'],
  );
});

// S3b: a Play is any whole number of bars inside its Part (the spec's 1, 2,
// 4, 8 and "until Part end"), not only whole capture cycles.
test('a Play block may be any whole bar count inside its Part', () => {
  const show = representativeFixedPoolShow();
  show.songs[0].parts.find(({ id }) => id === 'return').actions.push({
    id: 'partial-play', type: 'playLoop', bar: 1, durationBars: 3,
    source: 'Guitar', loop: 'Guitar B', quantization: 'bar', warningBars: 0,
  });
  assert.deepEqual(validatePlan(show).errors.filter(({ code }) => code !== 'loop.play_before_record'), []);
});

test('a Monitor block ends inside its Part; crossing into the next is refused', () => {
  const crossing = representativeFixedPoolShow();
  const part = crossing.songs[0].parts.find(({ id }) => id === 'open-space');
  const monitor = part.actions.find(({ id }) => id === 'guitar-monitor');
  monitor.bar = 4;
  monitor.durationBars = 2;
  assert.ok(validatePlan(crossing).errors.some(({ code, path }) => (
    code === 'action.out_of_bounds' && path === '$.songs[0].parts[1].actions[3]'
  )));
});

test('persisted finite Monitor On intervals reject past-Song ends and expanded conflicts', () => {
  const pastEnd = representativeFixedPoolShow();
  pastEnd.songs[0].parts.find(({ id }) => id === 'return').actions.push({
    id: 'past-end-monitor', type: 'monitorOn', bar: 4, durationBars: 2, source: 'Guitar',
  });
  assert.ok(validatePlan(pastEnd).errors.some(({ code, details }) => (
    code === 'monitor.interval_out_of_bounds' && details.actionId === 'past-end-monitor'
  )));

  const repeated = representativeFixedPoolShow();
  const song = repeated.songs[0];
  song.parts = [{
    id: 'pulse', name: 'Pulse', bars: 2,
    actions: [{
      id: 'long-monitor', type: 'monitorOn', bar: 1, durationBars: 3, source: 'Guitar',
      quantization: 'bar', warningBars: 0,
    }],
  }];
  song.arrangement = [{ partId: 'pulse', repeats: 2 }];
  const conflict = validatePlan(repeated).errors.find(({ code }) => code === 'monitor.interval_conflict');
  assert.deepEqual(conflict.details, {
    source: 'Guitar', intervalActionId: 'long-monitor', intervalOccurrence: 1,
    intervalStartBar: 1, intervalEndBar: 4,
    conflictingActionId: 'long-monitor', conflictingOccurrence: 2, conflictingBar: 3,
  });
});

// S3b: `durationMode` left the model; it is an unknown property everywhere.
test('durationMode is not part of the plan schema on any action', async () => {
  const legacy = normalizePlan(await loadFixture('northern-lights.json'));
  legacy.songs[0].parts[1].actions[0].durationMode = 'section';
  const fixed = representativeFixedPoolShow();
  fixed.songs[0].parts.find(({ id }) => id === 'return').actions
    .find(({ id }) => id === 'guitar-a-return').durationMode = 'section';
  for (const plan of [legacy, fixed, wrapAsLibrary(representativeFixedPoolShow())]) {
    if (plan.sets) plan.songs[0].parts[2].actions[1].durationMode = 'max';
    assert.ok(validatePlan(plan).errors.some(({ path, code }) => (
      path.endsWith('.durationMode') && code === 'schema.unknown_property'
    )));
  }
});

test('Northern Lights fixture preserves the seven-Part, two-Source, one-asset example', async () => {
  const show = normalizePlan(await loadFixture('northern-lights.json'));
  assert.equal(show.songs.length, 1);
  assert.equal(show.songs[0].name, 'Northern Lights');
  assert.equal(show.songs[0].parts.length, 7);
  assert.equal(show.songs[0].sources.length, 2);
  assert.equal(show.songs[0].assets.length, 1);
  assert.deepEqual(show.songs[0].arrangement.map((entry) => entry.repeats), Array(7).fill(1));
});

test('normalization supplies only the pinned warning and quantization defaults', async () => {
  const show = normalizePlan(await loadFixture('northern-lights.json'));
  const song = show.songs[0];
  assert.equal(show.warningBars, DEFAULT_WARNING_BARS);
  assert.equal(song.captureMetronome, DEFAULT_CAPTURE_METRONOME);
  assert.equal(song.assets[0].quantization, DEFAULT_QUANTIZATION);
  assert.equal(song.parts[0].actions[0].quantization, DEFAULT_QUANTIZATION);
  // Maintainer, 2026-09-18: an action's default is its type's (1 for a recording, else 0), not the plan's.
  assert.equal(song.parts[0].actions[0].warningBars, defaultWarningBars(song.parts[0].actions[0].type));

  const threeSongs = normalizePlan(await loadFixture('show-3-songs.json'));
  assert.equal(threeSongs.songs[0].assets[0].quantization, DEFAULT_ONE_SHOT_QUANTIZATION);
  assert.equal(
    threeSongs.songs[0].parts[0].actions[0].quantization,
    DEFAULT_ONE_SHOT_QUANTIZATION,
  );
});

test('seven invalid fixtures fail with exactly their declared error codes', async () => {
  const invalidDirectory = path.join(fixtureDirectory, 'invalid');
  const names = (await readdir(invalidDirectory)).filter((name) => name.endsWith('.json')).sort();
  assert.equal(names.length, 7);
  for (const name of names) {
    const fixture = parsePlan(await readFile(path.join(invalidDirectory, name), 'utf8'));
    const plan = normalizePlan(fixture.plan);
    const result = validatePlan(plan);
    assert.equal(result.ok, false, name);
    assert.deepEqual(result.errors.map((error) => error.code), fixture.expectedErrorCodes, name);
    assertStableRoundTrip(plan);
  }
});

test('fixed 4/4, 7/8, and 5/4 signatures use quarter-note beat lengths', async () => {
  const show = normalizePlan(await loadFixture('show-3-songs.json'));
  assert.deepEqual(show.songs.map((song) => barLengthBeats(song.timeSig)), [4, 3.5, 5]);
  assert.deepEqual(validatePlan(show), { ok: true, errors: [] });
});

test('V1 rejects tempo and meter changes inside a Song', async () => {
  const show = normalizePlan(await loadFixture('northern-lights.json'));
  show.songs[0].parts[0].tempo = 90;
  show.songs[0].parts[0].actions[0].timeSig = { num: 3, den: 4 };
  const codes = validatePlan(show).errors.map((error) => error.code);
  assert.deepEqual(codes, ['song.tempo_change_unsupported', 'song.meter_change_unsupported']);
});

test('integer bar positions and autoAfterPart references are enforced', async () => {
  const show = normalizePlan(await loadFixture('northern-lights.json'));
  show.songs[0].parts[0].actions[0].bar = 1.5;
  show.songs[0].transition.partId = 'missing';
  assert.deepEqual(
    validatePlan(show).errors.map((error) => error.code),
    ['action.bar', 'transition.part_missing'],
  );
});

test('malformed collection shapes return errors instead of throwing', () => {
  const result = validatePlan(normalizePlan({
    schemaVersion: 1,
    name: 'Malformed',
    warningBars: 2,
    songs: [{
      id: 'song',
      name: 'Song',
      bpm: 120,
      timeSig: { num: 4, den: 4 },
      sources: {},
      assets: {},
      parts: {},
      arrangement: {},
      transition: { mode: 'wait' },
    }],
  }));
  assert.deepEqual(
    result.errors.map((error) => error.path),
    ['$.songs[0].sources', '$.songs[0].assets', '$.songs[0].parts', '$.songs[0].arrangement'],
  );
});

test('unknown persisted properties, including Live identities, are rejected', async () => {
  const show = normalizePlan(await loadFixture('northern-lights.json'));
  show.songs[0].sources[0].liveId = 1234;
  assert.deepEqual(
    validatePlan(show).errors.map(({ path, code }) => ({ path, code })),
    [{ path: '$.songs[0].sources[0].liveId', code: 'schema.unknown_property' }],
  );
});

test('capture metronome modes and explicit re-record capability are validated', async () => {
  const show = normalizePlan(await loadFixture('northern-lights.json'));
  show.songs[0].captureMetronome = 'forever';
  show.songs[0].sources[0].rerecord = 'yes';
  assert.deepEqual(
    validatePlan(show).errors.map(({ path, code }) => ({ path, code })),
    [
      { path: '$.songs[0].captureMetronome', code: 'song.capture_metronome' },
      { path: '$.songs[0].sources[0].rerecord', code: 'source.rerecord' },
    ],
  );
});

test('legacy Source input fields normalize into explicit capture metadata without ambiguity', () => {
  const legacy = representativeFixedPoolShow();
  const source = legacy.rig.sourceBank.find(({ id }) => id === 'source-audio-1');
  source.inputRouting = 'Ext. In';
  source.inputSubRouting = '1';
  const normalized = normalizePlan(legacy);
  const prepared = normalized.rig.sourceBank.find(({ id }) => id === 'source-audio-1');
  assert.equal(prepared.captureInputRouting, 'Ext. In');
  assert.equal(prepared.captureInputSubRouting, '1');
  assert.deepEqual(validatePlan(normalized), { ok: true, errors: [] });

  prepared.captureInputRouting = 'All Ins';
  assert.equal(
    validatePlan(normalized).errors.some(({ code }) => code === 'rig.capture_route_conflict'),
    true,
  );
  // 2026-09-20: a channel with no input is benign and no longer an error. It
  // cannot reach Live (provisioningRoutes does not carry a sub-routing, and
  // the input gate refuses without a route), and making it a plan error meant
  // clearing a Source's input stopped the whole Set validating.
  delete prepared.inputRouting;
  delete prepared.captureInputRouting;
  assert.ok(prepared.captureInputSubRouting, 'the channel is kept for when an input is chosen again');
  assert.deepEqual(
    validatePlan(normalized).errors.filter(({ code }) => code.startsWith('rig.capture')),
    [],
    'a channel with no input holds nothing up',
  );
});

// S2c: a sound per Song is the chain name the Rack shows, chosen on a MIDI
// Source; the Song is the unit of sound change, so it lives on the Song's
// Source entry, never on a Part.
test('a Song Source sound is an optional chain name and only a MIDI Source has one', () => {
  const show = representativeFixedPoolShow();
  show.songs[0].sources[0].sound = 'Keys';
  assert.deepEqual(validatePlan(show).errors, []);
  assert.equal(normalizePlan(show).songs[0].sources[0].sound, 'Keys');
  assertStableRoundTrip(show);

  show.songs[0].sources[0].sound = '';
  show.songs[0].sources[1].sound = 'Keys';
  show.songs[0].sources[2].sound = 7;
  assert.deepEqual(
    validatePlan(show).errors.map(({ path, code }) => ({ path, code })),
    [
      { path: '$.songs[0].sources[0].sound', code: 'source.sound' },
      { path: '$.songs[0].sources[1].sound', code: 'source.sound_type' },
      { path: '$.songs[0].sources[2].sound', code: 'source.sound' },
    ],
  );
});

// S2d: a key is `Root Scale` as Live's control bar shows it, optional on a
// Song and on a Part (a Part's overrides the Song's for that Part). The
// root is one of the twelve pitch classes as Live names them and the scale
// one of Live 12's names; a Song or Part with no key leaves the Set alone.
test('a Song key and a Part key are optional Root Scale pairs Live names', () => {
  const show = representativeFixedPoolShow();
  show.songs[0].key = { root: 'A', scale: 'Minor Pentatonic' };
  show.songs[0].parts[0].key = { root: 'D', scale: 'Dorian' };
  assert.deepEqual(validatePlan(show).errors, []);
  const normalized = normalizePlan(show);
  assert.deepEqual(normalized.songs[0].key, { root: 'A', scale: 'Minor Pentatonic' });
  assert.deepEqual(normalized.songs[0].parts[0].key, { root: 'D', scale: 'Dorian' });
  assertStableRoundTrip(show);

  show.songs[0].key = { root: 'Db', scale: 'Minor Pentatonic' };
  show.songs[0].parts[0].key = { root: 'D', scale: 'Blues' };
  show.songs[0].parts[1].key = 'D Dorian';
  show.songs[0].parts[2].key = { root: 'D', scale: 'Dorian', mode: true };
  assert.deepEqual(
    validatePlan(show).errors.map(({ path, code }) => ({ path, code })),
    [
      { path: '$.songs[0].key.root', code: 'song.key_root' },
      { path: '$.songs[0].parts[0].key.scale', code: 'part.key_scale' },
      { path: '$.songs[0].parts[1].key', code: 'part.key' },
      { path: '$.songs[0].parts[2].key.mode', code: 'part.key_field' },
    ],
  );
});

// S3b: the action table. A block is where something sounds and nowhere else.
function s3bShow(actions, { bars = 4 } = {}) {
  const show = representativeFixedPoolShow();
  const song = show.songs[0];
  song.parts = [{ id: 'only', name: 'Only', bars, actions }];
  song.arrangement = [{ partId: 'only', repeats: 1 }];
  return show;
}

function s3bAction(fields) {
  return { quantization: 'bar', warningBars: 0, ...fields };
}

function codesFor(show, actionId) {
  const index = show.songs[0].parts[0].actions.findIndex(({ id }) => id === actionId);
  return validatePlan(show).errors
    .filter(({ path }) => path.includes(`.actions[${index}]`))
    .map(({ code }) => code);
}

test('S3b: each retired action type is refused by name, with the reason in words', () => {
  const retired = {
    stopLoop: { source: 'Guitar', loop: 'Guitar A' },
    stopSourceLoops: { source: 'Guitar' },
    stopAsset: { asset: 'Drums' },
    monitorOff: { source: 'Guitar' },
    deviceOnOff: { target: 'Guitar/Device', enabled: true },
  };
  for (const [type, fields] of Object.entries(retired)) {
    const show = s3bShow([s3bAction({ id: `old-${type}`, type, bar: 1, ...fields })]);
    const issue = validatePlan(show).errors.find(({ code }) => code === 'action.retired');
    assert.ok(issue, type);
    assert.equal(issue.path, '$.songs[0].parts[0].actions[0].type', type);
    assert.match(issue.message, new RegExp(`^${type} was retired in Series 3: `), type);
  }
});

test('S3b: a point with a length is refused', () => {
  const show = s3bShow([s3bAction({ id: 'cue', type: 'cue', bar: 1, durationBars: 2, text: 'Go' })]);
  assert.deepEqual(codesFor(show, 'cue'), ['action.point_has_duration']);
});

test('S3b: every block needs a length and ends inside its Part', () => {
  const blocks = {
    recordLoop: { source: 'Guitar', loop: 'Guitar A', durationBars: 2 },
    playLoop: { source: 'Guitar', loop: 'Guitar A', durationBars: 2 },
    monitorOn: { source: 'Guitar', durationBars: 2 },
    launchClip: { asset: 'Drums', durationBars: 2 },
    rampParam: { target: 'Song Volume', from: 1, to: 0, row: 0, durationBars: 2 },
  };
  for (const [type, fields] of Object.entries(blocks)) {
    const record = type === 'playLoop'
      ? [s3bAction({ id: 'rec', type: 'recordLoop', bar: 1, durationBars: 2, source: 'Guitar', loop: 'Guitar A' })]
      : [];
    const past = s3bShow([...record, s3bAction({ id: 'block', type, bar: 4, ...fields })]);
    assert.ok(codesFor(past, 'block').includes('action.out_of_bounds'), `${type} past its Part`);
    const { durationBars: _duration, ...open } = fields;
    const unsized = s3bShow([...record, s3bAction({ id: 'block', type, bar: 3, ...open })]);
    assert.ok(codesFor(unsized, 'block').some((code) => (
      ['action.duration', 'record.duration', 'ramp.duration'].includes(code)
    )), `${type} with no length`);
  }
});

test('S3b: REC records 1, 2 or 4 bars and carries no finish mode', () => {
  const three = s3bShow([s3bAction({
    id: 'rec', type: 'recordLoop', bar: 1, durationBars: 3, source: 'Guitar', loop: 'Guitar A',
  })]);
  assert.deepEqual(codesFor(three, 'rec'), ['record.length']);
  const finish = s3bShow([s3bAction({
    id: 'rec', type: 'recordLoop', bar: 1, durationBars: 1, source: 'Guitar', loop: 'Guitar A',
    onFinish: 'play',
  })]);
  assert.deepEqual(codesFor(finish, 'rec'), ['schema.unknown_property']);
});

test('S3b: automation sits in row 0 to 3 and a Ramp carries both ends', () => {
  for (const row of [undefined, -1, 4, 1.5]) {
    const show = s3bShow([s3bAction({
      id: 'set', type: 'setParam', bar: 1, target: 'Song Volume', value: 0.5,
      ...(row === undefined ? {} : { row }),
    })]);
    assert.deepEqual(codesFor(show, 'set'), ['automation.row'], `row ${row}`);
  }
  const ramp = s3bShow([s3bAction({
    id: 'ramp', type: 'rampParam', bar: 1, durationBars: 2, target: 'Song Volume', to: 0, row: 3,
  })]);
  assert.deepEqual(codesFor(ramp, 'ramp'), ['ramp.from']);
});

// KR walk (maintainer, 2026-09-15): two Sources on ONE track that name different
// chains or variations validated and compiled, and the transition recalled
// both in order — so the last one won and both Sources played it. One track
// plays one thing per Song. One naming a sound and the other "Current
// selection" stays legal: nothing is written for the second.
test('two Sources on one track cannot name different sounds or variations', () => {
  const show = representativeFixedPoolShow();
  const [bass] = show.songs[0].sources;
  const hats = { alias: 'Hats', type: 'midi', sourceBankId: bass.sourceBankId, loops: ['Hats A'] };
  show.songs[0].sources.push(hats);

  bass.sound = 'Keys';
  assert.deepEqual(validatePlan(show).errors, [], 'one sound, one "Current selection"');

  hats.sound = 'Keys';
  assert.deepEqual(validatePlan(show).errors, [], 'the same sound twice is one sound');

  hats.sound = 'Pad';
  assert.deepEqual(
    validatePlan(show).errors.map(({ path, code, message }) => ({ path, code, message })),
    [{
      path: '$.songs[0].sources[3].sound',
      code: 'source.sound_conflict',
      message: 'ARR-S1-MIDI already plays Keys for Bass on this track',
    }],
  );

  delete bass.sound;
  delete hats.sound;
  bass.variation = 1;
  hats.variation = 1;
  assert.deepEqual(validatePlan(show).errors, [], 'the same variation twice is one variation');
  hats.variation = 2;
  assert.deepEqual(
    validatePlan(show).errors.map(({ path, code, message }) => ({ path, code, message })),
    [{
      path: '$.songs[0].sources[3].variation',
      code: 'source.variation_conflict',
      message: 'ARR-S1-MIDI already plays variation 2 for Bass on this track',
    }],
  );
});

// K4 (Series K, the maintainer 2026-09-15): a Song Source may name a Rack macro
// variation by index — per Song, on any Source (an audio Source's track may
// hold a Rack too). The index is a non-negative integer; labels come from the
// saved Set and are never stored.
test('a Song Source variation is an optional non-negative integer index on any Source', () => {
  const show = representativeFixedPoolShow();
  show.songs[0].sources[0].variation = 0;
  show.songs[0].sources[1].variation = 8;
  assert.deepEqual(validatePlan(show).errors, []);
  assert.equal(normalizePlan(show).songs[0].sources[1].variation, 8);
  assertStableRoundTrip(show);

  show.songs[0].sources[0].variation = -1;
  show.songs[0].sources[1].variation = 1.5;
  show.songs[0].sources[2].variation = '1';
  assert.deepEqual(
    validatePlan(show).errors.map(({ path, code }) => ({ path, code })),
    [
      { path: '$.songs[0].sources[0].variation', code: 'source.variation' },
      { path: '$.songs[0].sources[1].variation', code: 'source.variation' },
      { path: '$.songs[0].sources[2].variation', code: 'source.variation' },
    ],
  );
});

// Series TV (maintainer, 2026-09-19): a PLAY of a MIDI loop may carry a transpose —
// semitones, or degrees of the key in force (the Part's, else the Song's).
// −12..12, never 0; on PLAY only; never on an audio Source.
function tvShow({ transpose, type = 'playLoop', source = 'Bass', loop = 'Bass A', songKey, partKey } = {}) {
  const show = representativeFixedPoolShow();
  const song = show.songs[0];
  if (songKey !== undefined) song.key = songKey;
  song.parts = [{
    id: 'only', name: 'Only', bars: 8, ...(partKey ? { key: partKey } : {}),
    actions: [
      s3bAction({ id: 'take', type: 'recordLoop', bar: 1, durationBars: 1, source, loop }),
      s3bAction({ id: 'play', type, bar: 3, durationBars: 2, source, loop, transpose }),
    ],
  }];
  song.arrangement = [{ partId: 'only', repeats: 1 }];
  return show;
}

test('Series TV: a transpose on a MIDI PLAY is semitones or degrees, −12..12, never 0', () => {
  assert.deepEqual(validatePlan(tvShow({ transpose: { unit: 'semitones', amount: 7 } })).errors, []);
  assert.deepEqual(validatePlan(tvShow({ transpose: { unit: 'semitones', amount: -12 } })).errors, []);
  assert.deepEqual(validatePlan(tvShow({
    transpose: { unit: 'degrees', amount: 4 }, songKey: { root: 'A', scale: 'Minor' },
  })).errors, []);
  assert.deepEqual(validatePlan(tvShow({
    transpose: { unit: 'degrees', amount: -2 }, partKey: { root: 'D', scale: 'Dorian' },
  })).errors, []);
  assertStableRoundTrip(tvShow({ transpose: { unit: 'semitones', amount: 7 } }));
  const normalized = normalizePlan(tvShow({ transpose: { unit: 'semitones', amount: 7 } }));
  assert.deepEqual(normalized.songs[0].parts[0].actions[1].transpose, { unit: 'semitones', amount: 7 });

  const faults = (options) => validatePlan(tvShow(options)).errors.map(({ path, code }) => ({ path, code }));
  assert.deepEqual(faults({ transpose: 'up' }), [
    { path: '$.songs[0].parts[0].actions[1].transpose', code: 'transpose.object' },
  ]);
  assert.deepEqual(faults({ transpose: { unit: 'steps', amount: 1 } }), [
    { path: '$.songs[0].parts[0].actions[1].transpose.unit', code: 'transpose.unit' },
  ]);
  for (const amount of [0, 13, -13, 1.5, '7']) {
    assert.deepEqual(faults({ transpose: { unit: 'semitones', amount } }), [
      { path: '$.songs[0].parts[0].actions[1].transpose.amount', code: 'transpose.amount' },
    ], String(amount));
  }
  assert.deepEqual(faults({ transpose: { unit: 'semitones', amount: 7, key: 'C' } }), [
    { path: '$.songs[0].parts[0].actions[1].transpose.key', code: 'transpose.field' },
  ]);
});

test('Series TV: a transpose sits on PLAY only, on a MIDI Source, and degrees need a key in force', () => {
  const faults = (options) => validatePlan(tvShow(options)).errors.map(({ path, code }) => ({ path, code }));
  assert.deepEqual(faults({ transpose: { unit: 'semitones', amount: 7 }, type: 'recordLoop' }), [
    { path: '$.songs[0].parts[0].actions[1].transpose', code: 'transpose.type' },
  ]);
  assert.deepEqual(faults({ transpose: { unit: 'semitones', amount: 7 }, source: 'Guitar', loop: 'Guitar A' }), [
    { path: '$.songs[0].parts[0].actions[1].transpose', code: 'transpose.audio' },
  ]);
  assert.deepEqual(faults({ transpose: { unit: 'degrees', amount: 4 } }), [
    { path: '$.songs[0].parts[0].actions[1].transpose', code: 'transpose.no_key' },
  ]);
  // The editor's view carries the action so the finding lands on the chip.
  const editor = validatePlan(tvShow({ transpose: { unit: 'degrees', amount: 4 } }), { editorContext: true });
  assert.deepEqual(editor.errors.map(({ code, actionId, partId }) => ({ code, actionId, partId })), [
    { code: 'transpose.no_key', actionId: 'play', partId: 'only' },
  ]);
});
