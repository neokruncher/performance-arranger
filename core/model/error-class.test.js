import assert from 'node:assert/strict';
import test from 'node:test';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import {
  PERFORMER_CODES,
  errorClass,
  internalFaultText,
  isInternalFault,
  performerText,
} from './error-class.js';

test('an unknown code is internal, so a bug never reads as the performer\'s fault', () => {
  assert.equal(errorClass('something.invented.today'), 'internal');
  assert.equal(errorClass(undefined), 'internal');
  assert.equal(errorClass(null), 'internal');
  assert.equal(isInternalFault('transition.sound_readback'), true);
});

// The 54 read-back codes are the reason Part B exists: they fire during a Song
// transition and describe our internals to someone on stage.
test('every read-back code is internal, whatever family it belongs to', () => {
  for (const code of [
    'transition.sound_readback', 'transition.variation_readback', 'transition.key_readback',
    'monitor.mute_readback', 'monitor.input_gate_readback', 'monitor.thru_readback',
    'panic.stop_readback', 'panic.arm_readback', 'engine.arm_readback',
    'scheduler.launch_readback', 'transport.play_readback', 'variant.readback',
    'hygiene.delete_readback', 'provision.readback', 'rack.mute_readback',
    'rack.selector_readback', 'rack.variation_readback', 'reset.readback',
  ]) {
    assert.equal(errorClass(code), 'internal', code);
  }
});

test('a performer code keeps its own words, and they are the ones already written', () => {
  assert.equal(errorClass('slot.capture_occupied'), 'performer');
  assert.equal(
    performerText({ code: 'slot.capture_occupied', message: 'Recorded takes present — Reset, then Start' }),
    'Recorded takes present — Reset, then Start',
  );
  assert.equal(
    performerText({
      code: 'control.monitor_unprepared',
      message: 'Monitor needs a prepared Set — press Start or Preflight once first',
    }),
    'Monitor needs a prepared Set — press Start or Preflight once first',
  );
});

// The maintainer's ruling: plainest, no blame. Name neither Live nor us — on stage the
// only thing that matters is what stopped.
test('an internal fault names what stopped, and blames nobody', () => {
  assert.equal(
    performerText({ code: 'transition.sound_readback', message: 'Rack chain read-back did not match' }),
    'Something went wrong — the sound change didn\'t take.',
  );
  assert.equal(
    internalFaultText('transition.variation_readback'),
    'Something went wrong — the kit change didn\'t take.',
  );
  assert.equal(
    internalFaultText('transition.key_readback'),
    'Something went wrong — the key change didn\'t take.',
  );
  assert.equal(
    internalFaultText('scheduler.launch_readback'),
    'Something went wrong — the clip launch didn\'t take.',
  );
  // A code in no family still says something a performer can read.
  assert.equal(internalFaultText('weird.new.code'), 'Something went wrong — the change didn\'t take.');
  for (const code of ['transition.sound_readback', 'weird.new.code', 'adapter.timeout']) {
    assert.doesNotMatch(internalFaultText(code), /read.?back|Live refused|our fault/iu, code);
  }
});

// A dead bridge is the one case worth naming outright: no recovery control on
// screen can fix it, so "the change didn't take" would be misleading.
test('a bridge that is gone is named, not described as a change that did not take', () => {
  assert.equal(internalFaultText('bridge.gone'), 'The Arranger device stopped responding.');
  assert.equal(internalFaultText('adapter.outlet'), 'The Arranger device stopped responding.');
  assert.match(internalFaultText('adapter.timeout'), /did not answer in time/u);
});

// The allowlist is the whole mechanism, so a stale entry silently sends a
// performer message through the internal path — or worse, keeps one alive for
// a code that no longer exists.
test('every performer code still exists somewhere in core/ or device/src/', () => {
  const files = execFileSync('git', ['ls-files', 'core', 'device/src'], { encoding: 'utf8' })
    .trim().split('\n')
    .filter((file) => /\.(js|mjs)$/u.test(file) && !/\.test\./u.test(file));
  const source = files.map((file) => readFileSync(file, 'utf8')).join('\n');
  const missing = [...PERFORMER_CODES].filter((code) => !source.includes(`'${code}'`));
  assert.deepEqual(missing, [], 'these performer codes are no longer raised anywhere');
});
