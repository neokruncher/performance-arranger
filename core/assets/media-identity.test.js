import assert from 'node:assert/strict';
import test from 'node:test';
import { mediaFileName, sameAssetMedia } from './media-identity.js';

test('the same file in another folder is the same media; another file is not', () => {
  const laptop = '/Users/performer/Music/Ableton/Loop Loft Loops/HipHopVol2_WAV/Loops/LupeLoop_86bpm/Lupe_RideGrv01_86bpm.wav';
  const studio = '/Volumes/Samples A/Samples/Loop Loft Loops/HipHopVol2_WAV/Loops/LupeLoop_86bpm/Lupe_RideGrv01_86bpm.wav';
  const other = '/Volumes/Samples B/Samples/Loop Loft Loops/HipHopVol2_WAV/Loops/FeelTight_110bpm/FeelTight_Linear06Fill_110bpm.wav';
  assert.equal(sameAssetMedia(laptop, laptop), true);
  assert.equal(sameAssetMedia(laptop, studio), true);
  assert.equal(sameAssetMedia(laptop, other), false);
  assert.equal(sameAssetMedia(laptop, ''), false, 'an unread slot is not the same media');
  assert.equal(sameAssetMedia(laptop, null), false);
  assert.equal(sameAssetMedia('fixture:drums-main', 'fixture:drums-main'), true);
  assert.equal(sameAssetMedia('fixture:drums-main', 'fixture:drums-intro'), false);
  assert.equal(mediaFileName('C:\\Samples\\kick.wav'), 'kick.wav');
});
