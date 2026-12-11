import assert from 'node:assert/strict';
import test from 'node:test';
import { FakeLive } from '../adapter/fake-live.js';
import { compileSong } from '../compile/compile.js';
import { normalizePlan } from '../model/normalize.js';
import { PRINT_HISTORY, SHOW_PRINT_TRACK, ShowPrintController } from './print.js';

function compiledSong() {
  const show = normalizePlan({
    schemaVersion: 1,
    name: 'Print',
    songs: [{
      id: 'print',
      name: 'Print Song',
      bpm: 120,
      timeSig: { num: 7, den: 8 },
      sources: [],
      assets: [],
      parts: [{ id: 'part', name: 'Part', bars: 4, actions: [] }],
      arrangement: ['part'],
      transition: { mode: 'auto' },
    }],
  });
  return compileSong(show.songs[0]);
}

test('ARR-Print provisions Resampling and reserves one exact whole-song recording', async () => {
  const fake = new FakeLive({ sigNum: 7, sigDen: 8 });
  const findTracks = fake.findTracks.bind(fake);
  fake.findTracks = async () => (await findTracks()).map(({ name, type, index }) => ({
    name,
    type,
    index,
  }));
  const print = new ShowPrintController({
    adapter: fake,
    clock: () => new Date('2026-08-23T20:00:00.000Z'),
  });
  const reservation = await print.reserve(compiledSong());
  assert.deepEqual({
    track: reservation.track,
    slot: reservation.slot,
    take: reservation.take,
    name: reservation.name,
    lengthBeats: reservation.lengthBeats,
  }, {
    track: SHOW_PRINT_TRACK,
    slot: 0,
    take: 1,
    name: 'Print Song take 1 2026-08-23T20:00:00.000Z',
    lengthBeats: 14,
  });
  const track = await fake.inspectTrack(SHOW_PRINT_TRACK);
  assert.equal(track.inputRouting, 'Resampling');
  await fake.play();
  await fake.advanceBeats(3.5);
  assert.equal((await fake.getSlot(SHOW_PRINT_TRACK, 0)).isRecording, true);
  await fake.advanceBeats(14);
  const completed = await fake.getSlot(SHOW_PRINT_TRACK, 0);
  assert.equal(completed.isRecording, false);
  assert.equal(completed.lengthBeats, 14);
  assert.equal(completed.name, reservation.name);
});

test('reserve records into the next free slot and never fires an occupied take', async () => {
  const fake = new FakeLive({ tempo: 120 });
  await fake.createResamplingTrack(SHOW_PRINT_TRACK);
  // A previous run's takes occupy slots 0 and 1.
  fake.slot(SHOW_PRINT_TRACK, 0).hasClip = true;
  fake.slot(SHOW_PRINT_TRACK, 0).hasStopButton = false;
  fake.slot(SHOW_PRINT_TRACK, 1).hasClip = true;
  fake.slot(SHOW_PRINT_TRACK, 1).hasStopButton = false;
  const print = new ShowPrintController({
    adapter: fake,
    clock: () => new Date('2026-08-31T20:00:00Z'),
    track: SHOW_PRINT_TRACK,
    prepared: true,
  });
  const compiled = compiledSong();
  const reservation = await print.reserve(compiled);
  assert.equal(reservation.slot, 2, 'must skip both occupied takes');
  assert.equal(fake.slot(SHOW_PRINT_TRACK, 0).isPlaying, false, 'old take must not be fired');
  assert.equal(fake.slot(SHOW_PRINT_TRACK, 1).isPlaying, false, 'old take must not be fired');
  // A second engine instance (fresh controller) still lands on a free slot.
  const second = new ShowPrintController({
    adapter: fake,
    clock: () => new Date('2026-08-31T20:10:00Z'),
    track: SHOW_PRINT_TRACK,
    prepared: true,
  });
  await fake.stop();
  const next = await second.reserve(compiled);
  assert.notEqual(next.slot, 0);
  assert.notEqual(next.slot, 1);
});

test('provision mutes ARR-Print so a printed take is never heard on the master bus', async () => {
  // Live-smoke F8R (maintainer, 2026-09-01): Live's fixed-length record flips the
  // finished ARR-Print clip into looping PLAYBACK, so an unmuted print
  // track replays the whole song — lead-in silence, ring-out and all —
  // over the master bus at the end of the show.
  const fake = new FakeLive({ tempo: 120 });
  await fake.createResamplingTrack(SHOW_PRINT_TRACK);
  await fake.configureTrack(SHOW_PRINT_TRACK, { muted: false });
  const print = new ShowPrintController({
    adapter: fake,
    clock: () => new Date('2026-09-01T20:00:00Z'),
    track: SHOW_PRINT_TRACK,
    prepared: true,
  });

  const track = await print.provision();

  assert.equal(track.muted, true, 'a prepared ARR-Print track must be muted at show start');
  assert.equal((await fake.inspectTrack(SHOW_PRINT_TRACK)).muted, true);
});

test('an unprepared provision creates ARR-Print muted', async () => {
  const fake = new FakeLive({ tempo: 120 });
  const findTracks = fake.findTracks.bind(fake);
  fake.findTracks = async () => (await findTracks()).map(({ name, type, index }) => ({
    name, type, index,
  }));
  const print = new ShowPrintController({ adapter: fake, clock: () => new Date() });
  const track = await print.provision();
  assert.equal(track.inputRouting, 'Resampling');
  assert.equal(track.muted, true);
});

test('finalize never stops the print track — Live relaunches the finished take itself', async () => {
  // F9R gate (real Live): a stop issued here loses the race against Live's
  // own fixed-length-record relaunch, and the read-back times out on the
  // song-transition path. The take is muted, so it stays inaudible.
  const fake = new FakeLive({ tempo: 120 });
  await fake.createResamplingTrack(SHOW_PRINT_TRACK);
  const print = new ShowPrintController({
    adapter: fake,
    clock: () => new Date('2026-09-01T20:00:00Z'),
    track: SHOW_PRINT_TRACK,
    prepared: true,
  });
  const reservation = await print.reserve(compiledSong());
  await fake.play();
  await fake.advanceBeats(3.5);
  await fake.advanceBeats(14);
  await print.finalize(reservation);
  assert.equal(
    fake.timeline.some(({ kind, track }) => kind === 'trackStoppedNow' && track === SHOW_PRINT_TRACK),
    false,
    'finalize must not stop ARR-Print',
  );
  assert.equal((await fake.getSlot(SHOW_PRINT_TRACK, reservation.slot)).hasClip, true);
});

// E4 (maintainer at the rig, 2026-09-15): "after stop i want it to stop. but IF i
// want to listen again restart the loop from top."
test('stop stops the print track, which finalize still must not do', async () => {
  const fake = new FakeLive({ tempo: 120 });
  await fake.createResamplingTrack(SHOW_PRINT_TRACK);
  const print = new ShowPrintController({
    adapter: fake, clock: () => new Date('2026-09-16T20:00:00Z'), prepared: true,
  });
  const reservation = await print.reserve(compiledSong());
  await fake.play();
  await fake.advanceBeats(3.5);
  await fake.advanceBeats(14);
  await print.finalize(reservation);
  const stops = () => fake.timeline
    .filter(({ kind, track }) => kind === 'trackStoppedNow' && track === SHOW_PRINT_TRACK).length;
  assert.equal(stops(), 0, 'finalize must not stop ARR-Print');
  await print.stop();
  assert.equal(stops(), 1, 'the end of the show stops it');
});

test('listen unmutes and relaunches the take from the top; silence puts it back', async () => {
  const fake = new FakeLive({ tempo: 120 });
  await fake.createResamplingTrack(SHOW_PRINT_TRACK);
  const print = new ShowPrintController({
    adapter: fake, clock: () => new Date('2026-09-16T20:00:00Z'), prepared: true,
  });
  const reservation = await print.reserve(compiledSong());
  await fake.play();
  await fake.advanceBeats(3.5);
  await fake.advanceBeats(14);
  await print.finalize(reservation);
  await print.stop();
  assert.equal((await fake.inspectTrack(SHOW_PRINT_TRACK)).muted, true);

  const listening = await print.listen(reservation);
  assert.equal(listening.slot, reservation.slot);
  assert.equal((await fake.inspectTrack(SHOW_PRINT_TRACK)).muted, false);
  await fake.advanceBeats(4);
  assert.equal((await fake.getSlot(SHOW_PRINT_TRACK, reservation.slot)).isPlaying, true);

  await print.silence(listening);
  assert.equal((await fake.inspectTrack(SHOW_PRINT_TRACK)).muted, true);
  assert.equal((await fake.getSlot(SHOW_PRINT_TRACK, reservation.slot)).isPlaying, false);
});

test('listen refuses when there is no take rather than firing an empty slot', async () => {
  const fake = new FakeLive({ tempo: 120 });
  await fake.createResamplingTrack(SHOW_PRINT_TRACK);
  const print = new ShowPrintController({ adapter: fake, prepared: true });
  await assert.rejects(() => print.listen(null), { code: 'show_print.no_take' });
});

// E5 (maintainer at the rig, 2026-09-15): seventeen clips on ARR-Print after a
// session of testing, and nothing ever deleted one.
test('the print lane keeps the last N and never grows past its window', async () => {
  const fake = new FakeLive({ tempo: 120 });
  await fake.createResamplingTrack(SHOW_PRINT_TRACK);
  let minute = 0;
  const print = new ShowPrintController({
    adapter: fake,
    clock: () => new Date(Date.UTC(2026, 8, 16, 8, (minute += 1))),
    prepared: true,
  });
  const run = async () => {
    const reservation = await print.reserve(compiledSong());
    await fake.play();
    await fake.advanceBeats(3.5);
    await fake.advanceBeats(14);
    await print.finalize(reservation);
    await print.stop();
    return reservation;
  };
  for (let take = 0; take < PRINT_HISTORY; take += 1) await run();
  const slots = () => Array.from({ length: PRINT_HISTORY + 4 }, (_, slot) => (
    fake.slot(SHOW_PRINT_TRACK, slot)?.hasClip === true
  ));
  assert.deepEqual(slots().filter(Boolean).length, PRINT_HISTORY);

  // The ninth run reuses the oldest slot; the lane never reaches slot N.
  const ninth = await run();
  assert.equal(ninth.slot, 0);
  assert.equal(slots().filter(Boolean).length, PRINT_HISTORY);
  assert.equal(fake.slot(SHOW_PRINT_TRACK, PRINT_HISTORY)?.hasClip ?? false, false);
  assert.equal(fake.slot(SHOW_PRINT_TRACK, 0).name, 'Print Song take 9 2026-09-16T08:09:00.000Z');
  // The eight it kept are the eight newest.
  const kept = Array.from({ length: PRINT_HISTORY }, (_, slot) => fake.slot(SHOW_PRINT_TRACK, slot).name);
  assert.equal(kept.includes('Print Song take 1 2026-09-16T08:01:00.000Z'), false);
  assert.equal(kept.includes('Print Song take 2 2026-09-16T08:02:00.000Z'), true);
});

test('a print nobody can identify is the first one dropped', async () => {
  const fake = new FakeLive({ tempo: 120 });
  await fake.createResamplingTrack(SHOW_PRINT_TRACK);
  let minute = 0;
  const print = new ShowPrintController({
    adapter: fake,
    clock: () => new Date(Date.UTC(2026, 8, 16, 8, (minute += 1))),
    prepared: true,
  });
  for (let take = 0; take < PRINT_HISTORY; take += 1) {
    const reservation = await print.reserve(compiledSong());
    await fake.play();
    await fake.advanceBeats(3.5);
    await fake.advanceBeats(14);
    await print.finalize(reservation);
    await print.stop();
  }
  // A clip whose naming lost its bar-line race, in the middle of the window.
  await fake.setClipName(SHOW_PRINT_TRACK, 5, 'ARR-Print 7');
  const next = await print.reserve(compiledSong());
  assert.equal(next.slot, 5, 'the anonymous print goes before any dated one');
});

test('settleName applies a pending name on a terminal path, and gives up quietly', async () => {
  const fake = new FakeLive({ tempo: 120 });
  await fake.createResamplingTrack(SHOW_PRINT_TRACK);
  const print = new ShowPrintController({
    adapter: fake, clock: () => new Date('2026-09-16T08:00:00Z'), prepared: true,
  });
  // The race, made deterministic: the immediate naming finds no clip because
  // the fire is bar-quantized and Live has not reached the bar line yet.
  const setClipName = fake.setClipName.bind(fake);
  let raceOnce = true;
  fake.setClipName = async (track, slot, name) => {
    if (raceOnce && track === SHOW_PRINT_TRACK) {
      raceOnce = false;
      const error = new Error('clip slot holds no clip');
      error.code = 'clip.missing';
      throw error;
    }
    return setClipName(track, slot, name);
  };
  const reservation = await print.reserve(compiledSong());
  assert.equal(reservation.pendingName, true, 'a lost race defers the name');
  await fake.play();
  await fake.advanceBeats(3.5);
  await fake.advanceBeats(14);
  // Stop, Panic, Restart Song and Restart Set all end here, and none of them
  // finalized before E5.
  const settled = await print.settleName(reservation);
  assert.equal(settled.pendingName, false);
  assert.equal(fake.slot(SHOW_PRINT_TRACK, reservation.slot).name, 'Print Song take 1 2026-09-16T08:00:00.000Z');

  // A clip that never appears costs the terminal path its leash, not a throw.
  const absent = { track: SHOW_PRINT_TRACK, slot: 40, name: 'never', pendingName: true };
  const gaveUp = await print.settleName(absent, { timeoutMs: 20 });
  assert.equal(gaveUp.pendingName, true);
});
