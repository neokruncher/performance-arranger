import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { waveFile } from '../harness/live/wave-file.mjs';

function sha256(options) {
  return createHash('sha256').update(waveFile(options)).digest('hex');
}

test('shared wave fixtures retain every pre-consolidation byte contract', () => {
  assert.deepEqual([
    sha256({ frequency: 220, seconds: 0.25 }),
    sha256({ frequency: 180, seconds: 2 }),
    sha256({ frequency: 220, amplitude: 0.35, sampleScale: 24_000, fade: true }),
    sha256({ frequency: 110, seconds: 2, amplitude: 0.3, sampleScale: 24_000, fade: true }),
    sha256({ frequency: 82.41, seconds: 2, amplitude: 0.18, sampleScale: 24_000 }),
    sha256(),
  ], [
    'c3f8a3e7809705cfbe3627cf94ffb742c63323a1ecdd00329e72a67fc8e44d41',
    '8c3fd6ddfcbdd917b6672c11362cb0e4a1bd7ceaabe49cd3777fd09ced5294d8',
    'fe42b3f975989cc4329a2ca59e69a539bdb7b8de2d6e637a8cebbe4aae0021a6',
    'e4518017cab6650c751defd77eafc9355136efdb1edba4c1117c7630aed797d3',
    'd6f4fb1d084fc96feb8166e81a5f5c07685787e17b2a4aed783ca4e4903aa824',
    '304ff244f12dba677401e8ed0dc00ace05248cfe84402269b2445d4f70c48901',
  ]);
});
