import { planRigFromProfile } from './migrate.js';
import { normalizePlan } from './normalize.js';
import { STANDARD_RIG_PROFILE } from '../setup/rig-profile.js';
import { DEFAULT_CAPTURE_METRONOME } from './types.js';

export const STARTER_SHOW_NAME = 'Untitled Set';
export const STARTER_SONG_NAME = 'Song 1';
export const STARTER_PART_NAME = 'Part 1';

export function createStarterSong({
  id = 'song-1',
  name = STARTER_SONG_NAME,
} = {}) {
  const partId = `${id}-part-1`;
  return {
    id,
    name,
    bpm: 120,
    timeSig: { num: 4, den: 4 },
    captureMetronome: DEFAULT_CAPTURE_METRONOME,
    sources: [],
    assets: [],
    parts: [{ id: partId, name: STARTER_PART_NAME, bars: 4, actions: [] }],
    arrangement: [{ partId, repeats: 1 }],
    transition: { mode: 'wait' },
  };
}

export function createStarterShow({
  name = STARTER_SHOW_NAME,
} = {}) {
  return normalizePlan({
    schemaVersion: 2,
    name,
    rig: planRigFromProfile(STANDARD_RIG_PROFILE),
    songs: [createStarterSong()],
  });
}
