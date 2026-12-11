import assert from 'node:assert/strict';
import test from 'node:test';
import { applyPlanCommand } from './commands.js';
import { bankSourceName, nextLoopName, songSourceName } from './source-name.js';

// T6 (maintainer at the rig, 2026-09-10): one Source, three names — the Bank entry
// `Piano`, the Song Source `Bass` bound to it, its loop `Piano a`, and the
// journal had Bass capturing `Piano a`. A Song Source shows its Bank entry's
// name unless it was renamed on purpose; the alias stays the model's identity.
const piano = { id: 'source-midi-1', type: 'midi', trackAlias: 'ARR-S1-MIDI', preparedState: 'Piano' };

test('a Song Source shows its Bank entry\'s name until it is renamed on purpose', () => {
  assert.equal(songSourceName({ alias: 'Bass', sourceBankId: piano.id }, piano), 'Piano');
  assert.equal(songSourceName({ alias: 'Bass', sourceBankId: piano.id, renamed: true }, piano), 'Bass');
  // A Bank entry with no name of its own (only a route, or nothing) lends none.
  assert.equal(bankSourceName({ ...piano, preparedState: '' }), null);
  assert.equal(songSourceName({ alias: 'Bass' }, { ...piano, preparedState: undefined }), 'Bass');
});

// K7 had a new loop as `<name> Loop <N>`; the maintainer (2026-09-18) wants takes:
// `Take A`, `Take B`, … the first letter nothing in the Song carries.
test('a new loop defaults to the first free Take letter on its lane', () => {
  const song = {
    sources: [{ alias: 'Bass', sourceBankId: piano.id, loops: ['Take A'] }, { alias: 'Keys', loops: ['Take A', 'Take B'] }],
    assets: [{ alias: 'Take B' }],
  };
  assert.equal(nextLoopName(song, song.sources[0], piano), 'Take C');
  // Another lane's takes do not count: Keys starts its own alphabet.
  assert.equal(nextLoopName({ ...song, assets: [] }, song.sources[1], null), 'Take C');
  assert.equal(nextLoopName({ ...song, assets: [] }, { alias: 'Drums', loops: [] }, null), 'Take A');
  assert.equal(nextLoopName({ sources: [{ alias: 'Keys', loops: [] }], assets: [] }, { alias: 'Keys', loops: [] }, null), 'Take A');
  const crowded = { sources: [{ alias: 'X', loops: Array.from({ length: 26 }, (_, i) => `Take ${String.fromCharCode(65 + i)}`) }], assets: [] };
  assert.equal(nextLoopName(crowded, crowded.sources[0], null), 'Take AA');
});

function plan() {
  return {
    schemaVersion: 2,
    name: 'Names',
    rig: { id: 'standard-4a6m', sourceBank: [piano], loopLanes: [], assetLanes: [] },
    songs: [{
      id: 'song', name: 'Song', bpm: 120, timeSig: { num: 4, den: 4 },
      sources: [{ alias: 'Bass', type: 'midi', sourceBankId: piano.id, loops: ['Piano a'] }],
      assets: [], parts: [{ id: 'part', name: 'Part', bars: 4, actions: [] }],
      arrangement: [{ partId: 'part', repeats: 1 }], transition: { mode: 'wait' },
    }],
  };
}

test('renaming marks the Source renamed, renaming it back to the Bank name follows again, and a Bank rename follows through', () => {
  let current = plan();
  const source = () => current.songs[0].sources[0];
  const bank = () => current.rig.sourceBank[0];
  current = applyPlanCommand(current, { type: 'renameSource', songId: 'song', source: 'Bass', alias: 'Low End' });
  assert.equal(source().renamed, true);
  assert.equal(songSourceName(source(), bank()), 'Low End');
  current = applyPlanCommand(current, { type: 'renameSource', songId: 'song', source: 'Low End', alias: 'Piano' });
  assert.equal(source().renamed, undefined, 'the Bank name is following, not a rename');
  current = applyPlanCommand(current, {
    type: 'updateSourceBank', sourceBankId: piano.id, patch: { preparedState: 'Rhodes' },
  });
  assert.equal(songSourceName(source(), bank()), 'Rhodes', 'a Source that never diverged follows the Bank');
});

// K7 worked examples (maintainer, 2026-09-15, chips option A): a loop still named as
// a default for the Source's old shown name — `<old> <Letter>` or
// `<old> Loop <N>` — follows the new name as `<new> Loop <N>`, and the actions
// that play or record it follow; a loop the performer typed keeps its name.
function guitarPlan() {
  const audio = { id: 'source-audio-1', type: 'audio', trackAlias: 'ARR-S1-Audio' };
  return {
    schemaVersion: 2,
    name: 'Chips',
    rig: { id: 'standard-4a6m', sourceBank: [audio], loopLanes: [], assetLanes: [] },
    songs: [{
      id: 'song', name: 'Song', bpm: 120, timeSig: { num: 4, den: 4 },
      sources: [{
        alias: 'Audio Source 1', type: 'audio', sourceBankId: audio.id,
        loops: ['Audio Source 1 A', 'Audio Source 1 B', 'Big Riff'],
      }],
      assets: [],
      parts: [{
        id: 'part', name: 'Part', bars: 4,
        actions: [
          { id: 'rec', type: 'recordLoop', bar: 1, durationBars: 1, source: 'Audio Source 1', loop: 'Audio Source 1 A' },
          { id: 'riff', type: 'recordLoop', bar: 3, durationBars: 1, source: 'Audio Source 1', loop: 'Big Riff' },
        ],
      }],
      arrangement: [{ partId: 'part', repeats: 1 }], transition: { mode: 'wait' },
    }],
  };
}

test('naming the Bank entry renames its following Source\'s default loops and their actions, not typed ones', () => {
  let current = guitarPlan();
  current = applyPlanCommand(current, {
    type: 'updateSourceBank', sourceBankId: 'source-audio-1', patch: { preparedState: 'Guitar' },
  });
  const [source] = current.songs[0].sources;
  assert.deepEqual(source.loops, ['Guitar Loop 1', 'Guitar Loop 2', 'Big Riff']);
  assert.deepEqual(current.songs[0].parts[0].actions.map(({ loop }) => loop), ['Guitar Loop 1', 'Big Riff']);
  assert.equal(nextLoopName(current.songs[0], source, current.rig.sourceBank[0]), 'Take A');

  current = applyPlanCommand(current, { type: 'renameSource', songId: 'song', source: 'Audio Source 1', alias: 'Lead' });
  assert.deepEqual(current.songs[0].sources[0].loops, ['Lead Loop 1', 'Lead Loop 2', 'Big Riff']);
  assert.deepEqual(current.songs[0].parts[0].actions.map(({ loop }) => loop), ['Lead Loop 1', 'Big Riff']);
});

test('a renamed Source ignores its Bank entry\'s name, and a default name already taken is left alone', () => {
  let current = guitarPlan();
  current.songs[0].sources[0].renamed = true;
  current = applyPlanCommand(current, {
    type: 'updateSourceBank', sourceBankId: 'source-audio-1', patch: { preparedState: 'Guitar' },
  });
  assert.deepEqual(current.songs[0].sources[0].loops, ['Audio Source 1 A', 'Audio Source 1 B', 'Big Riff']);

  const taken = guitarPlan();
  taken.songs[0].assets.push({ alias: 'Guitar Loop 1', kind: 'clip', quantization: 'bar' });
  const renamed = applyPlanCommand(taken, {
    type: 'updateSourceBank', sourceBankId: 'source-audio-1', patch: { preparedState: 'Guitar' },
  });
  assert.deepEqual(renamed.songs[0].sources[0].loops, ['Audio Source 1 A', 'Guitar Loop 2', 'Big Riff']);
});

// KR walk (maintainer, 2026-09-15): the Guitar lane still showed `REC Audio Source 1
// A`. The loop was named before K7 after the Source's generic name, the Source
// was named Guitar before K7's rename-follow existed, and no later rename could
// match it. Normalizing a plan settles a default named after a name the Source
// no longer shows.
test('normalizing a plan renames a loop still named after a name its Source no longer shows', async () => {
  const { normalizePlan } = await import('./normalize.js');
  const guitar = { id: 'source-audio-1', type: 'audio', trackAlias: 'ARR-S1-Audio', preparedState: 'Guitar' };
  const record = { id: 'rec', type: 'recordLoop', bar: 1, durationBars: 1, source: 'Audio Source 1', loop: 'Audio Source 1 A' };
  const played = { id: 'play', type: 'playLoop', bar: 2, durationBars: 3, source: 'Audio Source 1', loop: 'Audio Source 1 A' };
  const typed = { id: 'take', type: 'playLoop', bar: 2, durationBars: 3, source: 'Audio Source 1', loop: 'Take A' };
  const normalized = normalizePlan({
    schemaVersion: 2,
    name: 'Stale',
    rig: { id: 'standard-4a6m', sourceBank: [guitar], loopLanes: [], assetLanes: [] },
    songs: [{
      id: 'song', name: 'Song', bpm: 120, timeSig: { num: 4, den: 4 },
      sources: [{ alias: 'Audio Source 1', type: 'audio', sourceBankId: guitar.id, loops: ['Audio Source 1 A', 'Take A'] }],
      assets: [], parts: [{ id: 'part', name: 'Part', bars: 4, actions: [record, played, typed] }],
      arrangement: [{ partId: 'part', repeats: 1 }], transition: { mode: 'wait' },
    }],
  });
  const [song] = normalized.songs;
  assert.deepEqual(song.sources[0].loops, ['Guitar Loop 1', 'Take A']);
  assert.deepEqual(song.parts[0].actions.map(({ loop }) => loop), ['Guitar Loop 1', 'Guitar Loop 1', 'Take A']);
  // Once settled it stays put, and a default under the name it shows is left alone.
  assert.deepEqual(normalizePlan(normalized), normalized);
  const current = structuredClone(normalized);
  current.songs[0].sources[0].loops = ['Guitar A'];
  current.songs[0].parts[0].actions = [];
  assert.deepEqual(normalizePlan(current).songs[0].sources[0].loops, ['Guitar A']);
});

test('a Source renamed on purpose settles loops named after its generic Bank name', async () => {
  const { normalizePlan } = await import('./normalize.js');
  const entry = { id: 'source-midi-2', type: 'midi', trackAlias: 'ARR-S2-MIDI' };
  const normalized = normalizePlan({
    schemaVersion: 2,
    name: 'Stale',
    rig: { id: 'standard-4a6m', sourceBank: [entry], loopLanes: [], assetLanes: [] },
    songs: [{
      id: 'song', name: 'Song', bpm: 120, timeSig: { num: 4, den: 4 },
      sources: [{ alias: 'Drums', renamed: true, type: 'midi', sourceBankId: entry.id, loops: ['MIDI Source 2 B'] }],
      assets: [], parts: [{ id: 'part', name: 'Part', bars: 4, actions: [] }],
      arrangement: [{ partId: 'part', repeats: 1 }], transition: { mode: 'wait' },
    }],
  });
  assert.deepEqual(normalized.songs[0].sources[0].loops, ['Drums Loop 2']);
});

// KR walk (maintainer, 2026-09-15): a Source named only by the device on its track —
// the card shows `Selector Kit Warm` — suggested `MIDI Source 2 Loop 2`, and
// its old default loops never followed. The device Live reports is now part of
// the model (`deviceName` on the Bank entry, written by the bank read), so the
// one shown name the card uses is the one loops take their default from.
test('a Source named by its device lends that name to new loops and settles stale ones', async () => {
  const { normalizePlan } = await import('./normalize.js');
  const entry = {
    id: 'source-midi-2', type: 'midi', trackAlias: 'ARR-S2-MIDI', deviceName: 'Selector Kit Warm',
  };
  const normalized = normalizePlan({
    schemaVersion: 2,
    name: 'Device names',
    rig: { id: 'standard-4a6m', sourceBank: [entry], loopLanes: [], assetLanes: [] },
    songs: [{
      id: 'song', name: 'Song', bpm: 120, timeSig: { num: 4, den: 4 },
      sources: [{ alias: 'MIDI Source 2', type: 'midi', sourceBankId: entry.id, loops: ['MIDI Source 2 A'] }],
      assets: [], parts: [{ id: 'part', name: 'Part', bars: 4, actions: [] }],
      arrangement: [{ partId: 'part', repeats: 1 }], transition: { mode: 'wait' },
    }],
  });
  const [song] = normalized.songs;
  assert.equal(songSourceName(song.sources[0], entry), 'Selector Kit Warm');
  assert.deepEqual(song.sources[0].loops, ['Selector Kit Warm Loop 1']);
  assert.equal(nextLoopName(song, song.sources[0], entry), 'Take A');

  // A name typed for the entry still wins over the device Live happens to hold.
  assert.equal(songSourceName(song.sources[0], { ...entry, preparedState: 'Drums' }), 'Drums');
});

test('a device name arriving from a bank read carries the default loops with it', () => {
  const entry = { id: 'source-midi-1', type: 'midi', trackAlias: 'ARR-S1-MIDI' };
  const current = applyPlanCommand({
    schemaVersion: 2,
    name: 'Device names',
    rig: { id: 'standard-4a6m', sourceBank: [entry], loopLanes: [], assetLanes: [] },
    songs: [{
      id: 'song', name: 'Song', bpm: 120, timeSig: { num: 4, den: 4 },
      sources: [{ alias: 'MIDI Source 1', type: 'midi', sourceBankId: entry.id, loops: ['MIDI Source 1 Loop 1'] }],
      assets: [], parts: [{ id: 'part', name: 'Part', bars: 4, actions: [] }],
      arrangement: [{ partId: 'part', repeats: 1 }], transition: { mode: 'wait' },
    }],
  }, { type: 'updateSourceBank', sourceBankId: entry.id, patch: { deviceName: 'Selector Kit' } });
  assert.deepEqual(current.songs[0].sources[0].loops, ['Selector Kit Loop 1']);
});
