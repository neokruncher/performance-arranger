import assert from 'node:assert/strict';
import test from 'node:test';
import { createTakeTracer, REWIND_BEATS, summarizeArgs, TRACE_BAR_OFFSET_BEATS } from './take-tracer.mjs';

function stubAdapter(overrides = {}) {
  const calls = [];
  return {
    calls,
    async getLaunchDiagnostics() {
      calls.push(['getLaunchDiagnostics']);
      return {
        isPlaying: true, currentSongTime: 4.3, sessionRecord: false, recordMode: false,
        countInDuration: 1, clipTriggerQuantization: 4, selectedTrack: 'ARR-S1-MIDI',
        deferredHolds: [{ id: 7, track: 'ARR-L3-MIDI', slot: 0, targetBeat: 36 }],
        tracks: [{ name: 'ARR-L1-MIDI', arm: true, playingSlotIndex: -2, firedSlotIndex: -1 }],
      };
    },
    async getSlots(requests) {
      calls.push(['getSlots', requests]);
      return requests.map(({ track }) => ({
        name: track === 'ARR-L2-MIDI' ? 'ARR-L2-MIDI 19' : '',
        hasClip: track === 'ARR-L2-MIDI', isTriggered: track === 'ARR-L1-MIDI',
        isRecording: false, isPlaying: track === 'ARR-L2-MIDI', lengthBeats: 8,
      }));
    },
    async getClipNotes(track, slot) {
      calls.push(['getClipNotes', track, slot]);
      return { track, slot, hasClip: true, count: 8, first: 0, last: 7, notes: [[36, 0, 0.5], [36, 1, 0.5]] };
    },
    async getTrackMeters(tracks) {
      calls.push(['getTrackMeters', tracks]);
      return { songTime: 3.5, tracks: tracks.map((track) => ({ track, input: 0.2, output: 0, muted: false })) };
    },
    ...overrides,
  };
}

function harness(options = {}) {
  const lines = [];
  const adapter = stubAdapter(options.adapter);
  let beat = 0;
  let clock = 1_000;
  const timers = [];
  const tracer = createTakeTracer({
    record: (line) => lines.push(line),
    adapter,
    lanes: () => [{ track: 'ARR-L1-MIDI', slot: 0, laneId: 'loop-midi-1' }, { track: 'ARR-L2-MIDI', slot: 0, laneId: 'loop-midi-2' }],
    sourceTrack: (source) => ({ 'MIDI Source 1': 'ARR-S1-MIDI' })[source] ?? null,
    downstreamTracks: () => ['ARR-Bus', 'Master'],
    barBeats: options.barBeats ?? (() => 4),
    ...(options.laneReads === undefined ? {} : { laneReads: options.laneReads }),
    currentBeat: () => beat,
    now: () => clock,
    setTimer: (fn, ms) => { timers.push({ fn, ms }); return timers.length; },
    clearTimer: (id) => { if (timers[id - 1]) timers[id - 1].cancelled = true; },
  });
  const flush = () => new Promise((resolve) => setImmediate(resolve));
  return {
    lines, adapter, tracer, flush, timers,
    setBeat: (value) => { beat = value; },
    advanceClock: (ms) => { clock += ms; },
    runTimer: async () => { const timer = timers.pop(); if (timer && !timer.cancelled) await timer.fn(); },
  };
}

test('a bar line reads the lanes once, a quarter beat after the line, and a rewind starts over', async () => {
  const { lines, tracer, flush, adapter } = harness();
  for (const beat of [0, 0.1, 0.2]) tracer.tick(beat);
  await flush();
  assert.equal(lines.length, 0, 'nothing before the first offset');
  tracer.tick(TRACE_BAR_OFFSET_BEATS);
  await flush();
  tracer.tick(1.5);
  tracer.tick(4.1);
  await flush();
  tracer.tick(4.3);
  await flush();
  assert.deepEqual(lines.map(({ type, reason, beat }) => [type, reason, beat]), [
    ['laneState', 'bar', 0.25],
    ['laneState', 'bar', 4.3],
  ]);
  const [first] = lines;
  assert.deepEqual(first.slots.map(({ track, hasClip, isTriggered, isPlaying, name }) => [track, hasClip, isTriggered, isPlaying, name]), [
    ['ARR-L1-MIDI', false, true, false, ''],
    ['ARR-L2-MIDI', true, false, true, 'ARR-L2-MIDI 19'],
  ]);
  assert.deepEqual(first.holds, [{ id: 7, track: 'ARR-L3-MIDI', slot: 0, targetBeat: 36 }]);
  assert.equal(first.slots[0].notes, undefined, 'no clip, no note read');
  assert.deepEqual(first.slots[1].notes, { count: 8, first: 0, last: 7, sample: [[36, 0, 0.5], [36, 1, 0.5]] });
  assert.deepEqual(adapter.calls.filter(([method]) => method === 'getClipNotes').map(([, track]) => track), ['ARR-L2-MIDI', 'ARR-L2-MIDI'], 'one note read per bar read, clips only');
  assert.equal(first.set.selectedTrack, 'ARR-S1-MIDI');
  assert.equal(first.set.clipTriggerQuantization, 4);
  assert.deepEqual(first.tracks, [{ track: 'ARR-L1-MIDI', armed: true, playingSlotIndex: -2, firedSlotIndex: -1 }]);
  assert.equal(adapter.calls.filter(([method]) => method === 'getSlots').length, 2);
  // Restart: the beat goes back to 0 and bar 0 reads again.
  tracer.tick(0.3);
  await flush();
  assert.equal(lines.length, 3);
  assert.equal(lines[2].beat, 0.3);
});

// Series CY1 (2026-09-22): plugsync steps back 0.0013 beat every ~0.48 beat
// on one Mac, and a rewind check at 1e-6 read each step as a Restart —
// 6,839 bar reads for 274 bar crossings in one 65-minute Techno set session.
test('beat jitter within a bar does not re-read', async () => {
  const { lines, tracer, flush } = harness();
  assert.equal(REWIND_BEATS, 1);
  for (const beat of [0.25, 1.0, 0.9987, 1.5, 1.4987, 3.9, 3.8987]) {
    tracer.tick(beat);
    await flush();
  }
  assert.equal(lines.filter(({ type }) => type === 'laneState').length, 1, 'three backward steps of 0.0013 are jitter');
  tracer.tick(4.3);
  await flush();
  assert.equal(lines.filter(({ type }) => type === 'laneState').length, 2, 'the next bar reads');
  for (const beat of [4.2488, 4.31]) {
    tracer.tick(beat);
    await flush();
  }
  assert.equal(lines.filter(({ type }) => type === 'laneState').length, 2, 'a step back across the offset is not the bar before');
  tracer.tick(0.3);
  await flush();
  assert.equal(lines.filter(({ type }) => type === 'laneState').length, 3, 'a drop of four beats is a rewind');
});

test('a drop of exactly one beat is a rewind (decision 2: 1.0 or more)', async () => {
  const { lines, tracer, flush } = harness();
  for (const beat of [4.3, 3.3]) {
    tracer.tick(beat);
    await flush();
  }
  assert.deepEqual(lines.map(({ beat }) => beat), [4.3, 3.3]);
});

test('barBeats is not consulted on every tick', async () => {
  let consulted = 0;
  const { lines, tracer, flush } = harness({ barBeats: () => { consulted += 1; return 4; } });
  for (let index = 0; index < 40; index += 1) {
    // Every odd tick steps back 0.0013 from the one before, as plugsync does.
    tracer.tick(0.25 + Math.floor(index / 2) * 0.18 - (index % 2 ? 0.0013 : 0));
    await flush();
  }
  assert.equal(lines.filter(({ type }) => type === 'laneState').length, 1, 'forty jittered ticks inside one bar, one read');
  assert.ok(consulted <= 2, `barBeats consulted ${consulted} times`);
});

// CY1 review (2026-09-22, decision 8): the meter measures production, so
// bridge calls are journaled with the traces off; only the reads are opt-in.
test('with lane reads off, bridge calls are still lines and nothing reads Live', async () => {
  const { lines, tracer, flush, adapter } = harness({ laneReads: false });
  for (const beat of [0.25, 4.3, 8.3]) {
    tracer.tick(beat);
    await flush();
  }
  await tracer.snapshot('before Start', 1);
  tracer.observe({ type: 'panic', beat: 9 });
  tracer.observe({ type: 'captureMonitorOpen', source: 'MIDI Source 1', beat: 9 });
  await flush();
  tracer.adapterCall({ method: 'getClipNotes', args: ['ARR-L1-MIDI', 0], sentBeat: 9, replyBeat: 9.1, ms: 15 });
  assert.deepEqual(lines.map(({ type, method }) => [type, method]), [['adapterCall', 'getClipNotes']]);
  assert.deepEqual(adapter.calls, [], 'no lane read, no meter read');
  assert.equal(tracer.active, false);
});

test('a snapshot names its reason, and a failing read is a line with an error, never a throw', async () => {
  const { lines, tracer } = harness({
    adapter: { async getLaunchDiagnostics() { throw Object.assign(new Error('bridge down'), { code: 'bridge.stopped' }); } },
  });
  await tracer.snapshot('before Stop', 12);
  assert.equal(lines.length, 1);
  assert.equal(lines[0].reason, 'before Stop');
  assert.equal(lines[0].beat, 12);
  assert.deepEqual(lines[0].set, { error: 'bridge down', code: 'bridge.stopped' });
  assert.equal(lines[0].slots.length, 2, 'the slot read still lands');
});

test('a gate open starts a meter window on the Source track and its lane, sampled until two bars pass', async () => {
  const { lines, tracer, flush, timers, setBeat, advanceClock, runTimer } = harness();
  tracer.observe({ type: 'actionQueued', kind: 'recordLoop', source: 'MIDI Source 1', track: 'ARR-L1-MIDI', beat: 0.3 });
  tracer.observe({ type: 'captureMonitorOpen', source: 'MIDI Source 1', beat: 3.25 });
  await flush();
  assert.equal(lines.length, 1);
  assert.equal(lines[0].type, 'gateMeter');
  assert.equal(lines[0].source, 'MIDI Source 1');
  assert.equal(lines[0].openedAtBeat, 3.25);
  assert.deepEqual(lines[0].tracks.map(({ track }) => track), ['ARR-S1-MIDI', 'ARR-L1-MIDI', 'ARR-Bus', 'Master']);
  assert.equal(lines[0].songTime, 3.5);
  assert.equal(timers.length, 1, 'the next sample is scheduled');
  assert.equal(timers[0].ms, 100);
  setBeat(6);
  advanceClock(100);
  await runTimer();
  assert.equal(lines.length, 2);
  assert.equal(lines[1].elapsedMs, 100);
  assert.equal(tracer.active, true);
  setBeat(11.5);
  await runTimer();
  assert.equal(lines.length, 3);
  assert.equal(tracer.active, false, 'the window closes at two bars');
});

test('a second gate open replaces the window; a Source with no lane still meters its track', async () => {
  const { lines, tracer, flush, timers } = harness();
  tracer.observe({ type: 'captureMonitorOpen', source: 'MIDI Source 1', beat: 3 });
  await flush();
  tracer.observe({ type: 'captureMonitorOpen', source: 'MIDI Source 1', beat: 19 });
  await flush();
  assert.equal(lines.length, 2);
  assert.deepEqual(lines[1].tracks.map(({ track }) => track), ['ARR-S1-MIDI', 'ARR-Bus', 'Master']);
  assert.equal(timers[0].cancelled, true, 'the first window\'s timer is cleared');
  tracer.observe({ type: 'captureMonitorOpen', source: 'Unknown', beat: 20 });
  await flush();
  assert.equal(lines.length, 2, 'no track, no window');
});

test('adapter calls are one line each with both beats, quiet reads are skipped, args are summarized', () => {
  const { lines, tracer } = harness();
  tracer.adapterCall({
    method: 'armAndFireSlots',
    args: [[{ track: 'ARR-L2-MIDI', slot: 0, options: { recordLengthBeats: 8, targetBeat: 20, deferToBarWindow: true, quantization: 'bar' } }]],
    sentBeat: 4.3, replyBeat: 16.34, ms: 6034.4, ok: true,
  });
  tracer.adapterCall({ method: 'getTransport', args: [], sentBeat: 1, replyBeat: 1, ms: 2 });
  tracer.adapterCall({ method: 'selectTrack', args: ['ARR-S2-MIDI'], sentBeat: 16.34, replyBeat: 16.4, ms: 55, ok: false, error: 'track.select_readback' });
  assert.equal(lines.length, 2);
  assert.deepEqual(lines[0], {
    type: 'adapterCall', beat: 16.34, method: 'armAndFireSlots',
    args: [[{ track: 'ARR-L2-MIDI', slot: 0 }]],
    sentBeat: 4.3, ms: 6034, ok: true,
  });
  assert.deepEqual(lines[1], {
    type: 'adapterCall', beat: 16.4, method: 'selectTrack', args: ['ARR-S2-MIDI'], sentBeat: 16.34, ms: 55, ok: false, error: 'track.select_readback',
  });
});

test('summarizeArgs keeps scalars, picks the named keys of objects, and never recurses past one level of arrays', () => {
  assert.deepEqual(summarizeArgs(['ARR-S1-MIDI', 3, true, null, { enabled: true, captureInputRouting: 'All Ins', idleInputRouting: 'No Input' }]), [
    'ARR-S1-MIDI', 3, true, null, { enabled: true },
  ]);
  assert.deepEqual(summarizeArgs([[{ track: 'a', nested: [[1, 2]] }, [1, 2, 3]]]), [[{ track: 'a' }, [1, 2, 3]]]);
  assert.deepEqual(summarizeArgs([[[[1, 2]]]]), [[['[2]']]]);
});
