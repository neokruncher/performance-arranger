import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { mkdtemp, readFile, readdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { AdapterError, serializeError } from '../../core/adapter/adapter.js';
import { JOURNAL_MAX_QUEUE_BYTES, createHudJournal } from './hud-journal.mjs';

async function journalDirectory(label) {
  return mkdtemp(path.join(tmpdir(), `arranger-hud-journal-${label}-`));
}

test('records each published HUD event as one JSONL line with type, beat, wallMs, and payload', async () => {
  const directory = await journalDirectory('lines');
  const journal = createHudJournal({ directory, sessionId: 'session-a' });
  journal.record({ type: 'state', beat: 4, state: 'Running', partId: 'record' });
  journal.record({ type: 'captureComplete', beat: 16, actionId: 'take-a', onFinish: 'play' });
  await journal.flush();
  const lines = (await readFile(journal.filePath, 'utf8')).trim().split('\n').map(JSON.parse);
  assert.equal(lines.length, 2);
  assert.equal(lines[0].type, 'state');
  assert.equal(lines[0].beat, 4);
  assert.equal(typeof lines[0].wallMs, 'number');
  assert.deepEqual(lines[0].payload, { state: 'Running', partId: 'record' });
  assert.deepEqual(lines[1].payload, { actionId: 'take-a', onFinish: 'play' });
});

test('never writes token-like fields even if one leaks into an event', async () => {
  const directory = await journalDirectory('token');
  const journal = createHudJournal({ directory, sessionId: 'session-b' });
  journal.record({ type: 'hudState', beat: 0, state: {}, token: 'tok-secret', sessionToken: 'tok-secret-2' });
  await journal.flush();
  const content = await readFile(journal.filePath, 'utf8');
  assert.equal(content.includes('tok-secret'), false);
});

test('records complete serialized nested causes and rollback failures without circular values', async () => {
  const directory = await journalDirectory('structured-error');
  const journal = createHudJournal({ directory, sessionId: 'session-errors' });
  const cause = new AdapterError('transition.readback', 'Bus mute read-back failed', {
    track: 'ARR-Bus', expected: true, actual: false,
  });
  const rollback = new AdapterError('monitor.readback', 'Monitor rollback failed', {
    track: 'ARR-S1-Audio',
  });
  const error = new AdapterError('transition.failed', 'Initial song transition failed', {
    cause,
    rollbackErrors: [rollback],
  });
  error.details.circular = error.details;

  journal.record({
    type: 'error',
    beat: 0,
    ...serializeError(error),
    recoveryAction: 'reset',
  });
  await journal.flush();

  const [line] = (await readFile(journal.filePath, 'utf8')).trim().split('\n').map(JSON.parse);
  assert.equal(journal.disabled, false);
  assert.equal(line.payload.code, 'transition.failed');
  assert.deepEqual(line.payload.details.cause, {
    code: 'transition.readback',
    message: 'Bus mute read-back failed',
    details: { track: 'ARR-Bus', expected: true, actual: false },
  });
  assert.deepEqual(line.payload.rollbackErrors, [{
    code: 'monitor.readback',
    message: 'Monitor rollback failed',
    details: { track: 'ARR-S1-Audio' },
  }]);
  assert.equal(line.payload.details.circular, '[Circular]');
  assert.equal(line.payload.recoveryAction, 'reset');
});

test('rotates the session file at the byte cap into numbered segments that are all kept', async () => {
  const directory = await journalDirectory('rotate');
  const journal = createHudJournal({ directory, sessionId: 'session-c', rotateBytes: 400 });
  for (let index = 0; index < 20; index += 1) {
    journal.record({ type: 'position', beat: index, partBar: index, filler: 'x'.repeat(60) });
  }
  await journal.flush();
  const files = (await readdir(directory)).sort();
  // The maintainer's rig walk (2026-09-19): every segment survives; nothing is replaced.
  assert.equal(journal.segments, files.length - 1);
  assert.ok(journal.segments >= 3, `expected several segments, got ${files.length}`);
  assert.deepEqual(files, [
    'session-c.jsonl',
    ...Array.from({ length: journal.segments }, (_, index) => `session-c.part-${String(index + 1).padStart(3, '0')}.jsonl`),
  ]);
  // Whole lines only, in order across the segments, and the newest in the main file.
  const beats = [];
  for (const name of [...files.slice(1), files[0]]) {
    for (const line of (await readFile(path.join(directory, name), 'utf8')).trim().split('\n')) beats.push(JSON.parse(line).beat);
  }
  assert.deepEqual(beats, Array.from({ length: 20 }, (_, index) => index));
});

test('startup keeps only the last sessions and deletes older journal files', async () => {
  const directory = await journalDirectory('cleanup');
  for (const stale of ['2026-01-01T00-00-00Z', '2026-01-02T00-00-00Z', '2026-01-03T00-00-00Z']) {
    await writeFile(path.join(directory, `${stale}.jsonl`), '{}\n');
    await writeFile(path.join(directory, `${stale}.rolled.jsonl`), '{}\n');
    await writeFile(path.join(directory, `${stale}.part-001.jsonl`), '{}\n');
  }
  const journal = createHudJournal({
    directory, sessionId: '2026-01-04T00-00-00Z', keepSessions: 3,
  });
  journal.record({ type: 'state', beat: 0, state: 'Idle' });
  await journal.flush();
  const files = (await readdir(directory)).sort();
  assert.deepEqual(files, [
    '2026-01-02T00-00-00Z.jsonl',
    '2026-01-02T00-00-00Z.part-001.jsonl',
    '2026-01-02T00-00-00Z.rolled.jsonl',
    '2026-01-03T00-00-00Z.jsonl',
    '2026-01-03T00-00-00Z.part-001.jsonl',
    '2026-01-03T00-00-00Z.rolled.jsonl',
    '2026-01-04T00-00-00Z.jsonl',
  ]);
});

test('fs failures warn once, disable journaling, and never throw into the caller', async () => {
  const parent = await journalDirectory('broken');
  const blocking = path.join(parent, 'not-a-directory');
  await writeFile(blocking, 'occupied');
  const warnings = [];
  const journal = createHudJournal({
    directory: path.join(blocking, 'journal'),
    sessionId: 'session-d',
    warn: (message) => warnings.push(message),
  });
  journal.record({ type: 'state', beat: 0, state: 'Idle' });
  journal.record({ type: 'state', beat: 1, state: 'Running' });
  assert.equal(journal.disabled, true);
  assert.equal(warnings.length, 1);
});

// CY5 (2026-09-22, "the journal never blocks the tick thread"): 65.7 MiB in
// 65 minutes, one synchronous appendFileSync per line, on the same thread
// that handles the 33 Hz transport tick. record() now only ever queues; the
// drain (rotation included) runs off a macrotask with fs.promises.appendFile,
// and appendFileSync survives only inside dispose().

test('record() queues in memory and returns before any write; flush() lands every queued line, in order', async () => {
  const directory = await journalDirectory('async-queue');
  const journal = createHudJournal({ directory, sessionId: 'session-async', rotateBytes: 200 });
  for (let index = 0; index < 30; index += 1) {
    journal.record({ type: 'position', beat: index, filler: 'x'.repeat(40) });
  }
  // Nothing has touched the filesystem yet — checked synchronously, with no
  // intervening await, so a scheduled setImmediate drain gets no chance to
  // run before this looks. (An earlier version of this check used the async
  // readdir() here; that races the drain's setImmediate against readdir()'s
  // own threadpool completion and is flaky under load — review round 1.)
  assert.deepEqual(readdirSync(directory), []);

  await journal.flush();

  const files = (await readdir(directory)).sort();
  assert.ok(files.length > 1, 'expected the small rotate size to force at least one segment');
  const beats = [];
  for (const name of [...files.slice(1), files[0]]) {
    for (const line of (await readFile(path.join(directory, name), 'utf8')).trim().split('\n')) {
      if (line) beats.push(JSON.parse(line).beat);
    }
  }
  assert.deepEqual(beats, Array.from({ length: 30 }, (_, index) => index));
});

test('100 records across a 1 KiB rotate size produce the expected segment files', async () => {
  const directory = await journalDirectory('hundred');
  const journal = createHudJournal({ directory, sessionId: 'session-hundred', rotateBytes: 1024 });
  for (let index = 0; index < 100; index += 1) {
    journal.record({ type: 'position', beat: index, partBar: index });
  }
  await journal.flush();
  const files = (await readdir(directory)).sort();
  assert.equal(journal.segments, files.length - 1);
  assert.ok(journal.segments > 0, 'expected at least one rotation across 100 records at a 1 KiB cap');
  // Segment names are part-001, part-002, ... in sequence, not just the
  // right count of them.
  assert.deepEqual(files, [
    'session-hundred.jsonl',
    ...Array.from({ length: journal.segments }, (_, index) => `session-hundred.part-${String(index + 1).padStart(3, '0')}.jsonl`),
  ]);
  const beats = [];
  for (const name of [...files.slice(1), files[0]]) {
    for (const line of (await readFile(path.join(directory, name), 'utf8')).trim().split('\n')) {
      if (line) beats.push(JSON.parse(line).beat);
    }
  }
  assert.deepEqual(beats, Array.from({ length: 100 }, (_, index) => index));
});

test('the 65th segment removes the first and writes one journalTrimmed line; later trims past the cap stay silent', async () => {
  const directory = await journalDirectory('trim');
  const journal = createHudJournal({ directory, sessionId: 'session-trim', rotateBytes: 1 });
  // rotateBytes: 1 forces a rotation on every record after the first, so 68
  // records produce exactly 67 segments — three past JOURNAL_MAX_SEGMENTS
  // (64), i.e. three separate cap crossings (segments 65, 66, and 67).
  // Controller ruling (review round 1, minor 7): journalTrimmed is written
  // once per session, the first crossing only; the later two still unlink
  // their oldest segment (part-002, part-003) but say nothing about it.
  for (let index = 0; index < 68; index += 1) {
    journal.record({ type: 'position', beat: index });
  }
  await journal.flush();

  assert.equal(journal.segments, 67);
  const files = (await readdir(directory)).sort();
  assert.equal(files.includes('session-trim.part-001.jsonl'), false);
  assert.equal(files.includes('session-trim.part-002.jsonl'), false);
  assert.equal(files.includes('session-trim.part-003.jsonl'), false);
  assert.equal(files.includes('session-trim.part-004.jsonl'), true);
  assert.equal(files.length, 65, 'expected 64 kept segments plus the still-open main file');

  const entries = [];
  for (const name of files) {
    for (const line of (await readFile(path.join(directory, name), 'utf8')).trim().split('\n')) {
      if (line) entries.push(JSON.parse(line));
    }
  }
  const trimmed = entries.filter((entry) => entry.type === 'journalTrimmed');
  assert.equal(trimmed.length, 1);
  assert.equal(trimmed[0].payload.removed, 'session-trim.part-001.jsonl');
});

test('dispose() without flush() still lands the queued lines, synchronously', async () => {
  const directory = await journalDirectory('dispose');
  const journal = createHudJournal({ directory, sessionId: 'session-dispose' });
  journal.record({ type: 'state', beat: 0, state: 'Idle' });
  journal.record({ type: 'state', beat: 1, state: 'Running' });
  journal.dispose();
  // dispose() is synchronous: the lines are already on disk with no await.
  const lines = readFileSync(journal.filePath, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line));
  assert.deepEqual(lines.map((entry) => entry.beat), [0, 1]);
});

test('a queue over the 4 MiB cap drops its oldest lines and journals one journalDropped line with the count', async () => {
  const directory = await journalDirectory('drop');
  // A large rotateBytes keeps every surviving line in the main file, so this
  // test can assert on the queue-cap behaviour alone, apart from rotation.
  const journal = createHudJournal({ directory, sessionId: 'session-drop', rotateBytes: 8 * 1024 * 1024 });
  const filler = 'x'.repeat(100_000);
  const recordCount = Math.ceil(JOURNAL_MAX_QUEUE_BYTES / filler.length) + 5;
  for (let index = 0; index < recordCount; index += 1) {
    journal.record({ type: 'position', beat: index, filler });
  }
  await journal.flush();

  const entries = (await readFile(journal.filePath, 'utf8')).trim().split('\n').filter(Boolean).map((line) => JSON.parse(line));
  assert.ok(entries.length < recordCount, 'expected the oldest lines to be dropped, not written');

  const dropped = entries.filter((entry) => entry.type === 'journalDropped');
  const beats = entries.filter((entry) => entry.type === 'position').map((entry) => entry.beat);
  assert.equal(dropped.length, 1);
  assert.equal(typeof dropped[0].payload.count, 'number');
  assert.ok(dropped[0].payload.count > 0);
  // The count is exact, not just positive: every record that did not
  // survive was one this journal dropped and accounted for.
  assert.equal(dropped[0].payload.count, recordCount - beats.length);
  // The newest record always survives — the cap drops the oldest, never the
  // tail the tick thread just produced.
  assert.equal(beats[beats.length - 1], recordCount - 1);

  for (let index = 1; index < beats.length; index += 1) {
    assert.ok(beats[index] > beats[index - 1], 'surviving lines must still be the newest ones, in order');
  }
});

// CY final review (Finding 3), 2026-09-22: runtime-main.mjs's shutdown() now
// races each `journal.flush()` against a 2,000 ms bound
// (`bounded(promise, ms) = Promise.race([promise, timeout])`) so a drain
// that never settles — a saturated disk under continuous new records —
// cannot stall the guarded Live quit; dispose() still runs immediately after
// and lands whatever is left in the in-memory queue synchronously.
// runRuntime() has no seam to inject a fake/hanging journal into shutdown()
// itself (createHudJournal is constructed internally), so this proves the
// bound at the journal level with the real thing: a journal fed continuously
// enough, at a small enough rotateBytes, that its drain (one renameSync plus
// one async appendFile per record) cannot keep up.
test('a bounded flush() does not wait past its timeout while records keep arriving, and dispose() still lands what is queued', async () => {
  const directory = await journalDirectory('bounded-flush');
  const journal = createHudJournal({ directory, sessionId: 'session-bounded', rotateBytes: 1 });

  // The same helper shutdown() uses.
  const bounded = (promise, ms) => Promise.race([promise, new Promise((resolve) => setTimeout(resolve, ms))]);

  let feeding = true;
  let fed = 0;
  const feed = () => {
    if (!feeding) return;
    for (let index = 0; index < 200; index += 1) {
      journal.record({ type: 'churn', beat: fed });
      fed += 1;
    }
    setImmediate(feed);
  };
  feed();

  // Confirm the premise: an UNBOUNDED flush() does not settle while new
  // records keep outpacing the drain.
  const raceLabel = await Promise.race([
    journal.flush().then(() => 'flushed'),
    new Promise((resolve) => setTimeout(() => resolve('still-draining'), 500)),
  ]);
  assert.equal(raceLabel, 'still-draining', 'expected the drain to still be behind after 500 ms of continuous feeding');

  // What shutdown() actually does: race the same unsettled flush() against
  // a bound.
  const startedAt = Date.now();
  await bounded(journal.flush(), 2_000);
  const elapsedMs = Date.now() - startedAt;
  assert.ok(elapsedMs < 2_500, `bounded flush held for ${elapsedMs} ms, past its 2,000 ms timeout`);

  feeding = false;
  // One more macrotask so the in-flight feed() call sees the flag and stops
  // rescheduling itself.
  await new Promise((resolve) => setImmediate(resolve));

  // shutdown()'s last synchronous safety net, called right after the
  // bounded flush gives up.
  journal.dispose();

  const files = readdirSync(directory).filter((name) => name.endsWith('.jsonl'));
  assert.ok(files.length > 0, 'expected the journal to have written at least one segment');
  const entries = files
    .flatMap((name) => readFileSync(path.join(directory, name), 'utf8').trim().split('\n'))
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  const churn = entries.filter((entry) => entry.type === 'churn');
  assert.ok(churn.length > 0, 'dispose() should have landed at least some of what was still queued');
});
