// The Song that recorded silence.
//
// 2026-09-05: an audio-only Song ran a clean preflight and captured nothing,
// because its Audio Sources had no input and every instrument was on a MIDI
// Source track the Song never referenced. Both halves of that sentence were
// already on screen, in two different panels.
import assert from 'node:assert/strict';
import test from 'node:test';
import { songSourceTypeMismatch } from './source-mismatch.js';

const SOURCE_BANK = [
  { id: 'source-audio-1', trackAlias: 'ARR-S1-Audio', type: 'audio' },
  { id: 'source-midi-1', trackAlias: 'ARR-S1-MIDI', type: 'midi' },
  { id: 'source-midi-2', trackAlias: 'ARR-S2-MIDI', type: 'midi' },
];

const audioOnlySong = () => ({
  id: 'song-1',
  name: 'Northern Lights',
  sources: [{ alias: 'Guitar', sourceBankId: 'source-audio-1', laneIds: [] }],
});

const observed = (overrides = {}) => SOURCE_BANK.map(({ id, trackAlias, type }) => ({
  id,
  trackAlias,
  type,
  status: 'empty',
  deviceCount: 0,
  ...(overrides[id] ?? {}),
}));

test('an audio-only Song whose only instruments are on MIDI Sources is warned about', () => {
  const finding = songSourceTypeMismatch(audioOnlySong(), {
    sourceBank: SOURCE_BANK,
    observed: observed({ 'source-midi-1': { deviceCount: 1 } }),
  });
  assert.equal(finding?.code, 'source_type_mismatch');
  assert.equal(finding.songId, 'song-1');
  assert.deepEqual(finding.instrumentTracks, ['ARR-S1-MIDI']);
  // The finding has to name the Song, the track, and both ways out; this is
  // the wording the performer reads instead of hunting two panels.
  assert.match(finding.message, /Northern Lights/u);
  assert.match(finding.message, /ARR-S1-MIDI/u);
  assert.match(finding.message, /records silence/u);
  assert.match(finding.message, /add a MIDI Source/u);
  assert.match(finding.message, /in Inputs/u);
});

test('every MIDI track holding an instrument is named', () => {
  const finding = songSourceTypeMismatch(audioOnlySong(), {
    sourceBank: SOURCE_BANK,
    observed: observed({
      'source-midi-1': { deviceCount: 1 },
      'source-midi-2': { deviceCount: 3 },
    }),
  });
  assert.deepEqual(finding.instrumentTracks, ['ARR-S1-MIDI', 'ARR-S2-MIDI']);
});

test('a Song that declares a MIDI Source can reach the instruments', () => {
  const song = audioOnlySong();
  song.sources.push({ alias: 'Keys', sourceBankId: 'source-midi-1', laneIds: [] });
  assert.equal(songSourceTypeMismatch(song, {
    sourceBank: SOURCE_BANK,
    observed: observed({ 'source-midi-1': { deviceCount: 1 } }),
  }), null);
});

test('a deliberate audio-only Song with a working input is left alone', () => {
  // The false positive this rule must never produce: a rig that merely happens
  // to hold a MIDI instrument does not make a working audio Song wrong.
  for (const status of ['ready', 'updated']) {
    assert.equal(songSourceTypeMismatch(audioOnlySong(), {
      sourceBank: SOURCE_BANK,
      observed: observed({
        'source-audio-1': { status, captureInputRouting: 'Ext. In' },
        'source-midi-1': { deviceCount: 1 },
      }),
    }), null, status);
  }
});

test('an audio-only Song on a rig with no instruments anywhere is not a mismatch', () => {
  assert.equal(songSourceTypeMismatch(audioOnlySong(), {
    sourceBank: SOURCE_BANK,
    observed: observed(),
  }), null);
});

test('a Song declaring no Sources, and missing observations, report nothing', () => {
  assert.equal(songSourceTypeMismatch({ id: 'song-1', name: 'Empty', sources: [] }, {
    sourceBank: SOURCE_BANK,
    observed: observed({ 'source-midi-1': { deviceCount: 1 } }),
  }), null);
  // No observations at all means nothing was measured, not that it is broken.
  assert.equal(songSourceTypeMismatch(audioOnlySong(), { sourceBank: SOURCE_BANK }), null);
});
