import {
  appendFileSync,
  mkdirSync,
  readdirSync,
  renameSync,
  rmSync,
  unlinkSync,
} from 'node:fs';
import { appendFile } from 'node:fs/promises';
import path from 'node:path';

/**
 * Bounded HUD event journal (C-series "when things are off" tooling).
 *
 * The runtime appends every published HUD frame as one JSONL line —
 * `{ wallMs, type, beat, payload }` — under a per-session file. The journal
 * must never interfere with a live show:
 * - every filesystem touch is wrapped; the first failure emits ONE warning
 *   through `warn` and silently disables journaling for the session;
 * - a session file rotates at `rotateBytes` into numbered `.part-NNN`
 *   segments that are kept for the whole session (the maintainer's rig walk,
 *   2026-09-19: the roll used to replace the previous roll, so a session
 *   held four minutes and the run under discussion was gone by the time it
 *   was read);
 * - startup deletes all but the newest `keepSessions` sessions, every
 *   segment of each.
 *
 * CY5 (2026-09-22, "the journal never blocks the tick thread"): on the maintainer's
 * rig, 65.7 MiB in 65 minutes was one synchronous `appendFileSync` per line
 * (74,854 of them), on the same thread that drives the 33 Hz transport tick.
 * `record()` now only ever pushes onto an in-memory queue and schedules one
 * drain per macrotask; the drain — rotation included — writes with
 * `fs.promises.appendFile`. `appendFileSync` survives only inside
 * `dispose()`, a last, synchronous, best-effort flush for process exit. A
 * queue that grows past `JOURNAL_MAX_QUEUE_BYTES` (a burst outrunning the
 * drain) drops its oldest lines rather than growing without bound, and says
 * so with one `journalDropped` line. A session's on-disk footprint is capped
 * the same way: past `JOURNAL_MAX_SEGMENTS`, the oldest segment is unlinked
 * on rotation and the drop is journaled once as `journalTrimmed`.
 *
 * Offline analysis: `node tools/stream-diff.mjs <journal.jsonl>`.
 */

export const JOURNAL_ROTATE_BYTES = 1024 * 1024;
export const JOURNAL_KEEP_SESSIONS = 3;
// CY5: 64 segments at the default 1 MiB rotate size caps one session's
// on-disk footprint at 64 MiB, however long the session runs.
export const JOURNAL_MAX_SEGMENTS = 64;
// CY5: the in-memory queue between the tick thread and the async drain is
// itself unbounded unless it is capped — a burst that outpaces the drain
// must lose its oldest lines rather than grow the process's memory.
export const JOURNAL_MAX_QUEUE_BYTES = 4 * 1024 * 1024;

export function journalSessionId(date = new Date()) {
  return date.toISOString().replaceAll(':', '-');
}

const SESSION_FILE_PATTERN = /^(?<session>.+?)(?:\.rolled|\.part-\d+)?\.jsonl$/u;

export function journalSegmentName(sessionId, index) {
  return `${sessionId}.part-${String(index).padStart(3, '0')}.jsonl`;
}

export function createHudJournal({
  directory,
  sessionId = journalSessionId(),
  warn = () => {},
  rotateBytes = JOURNAL_ROTATE_BYTES,
  keepSessions = JOURNAL_KEEP_SESSIONS,
} = {}) {
  let disabled = false;
  let disposed = false;
  let bytes = 0; // bytes already written to the current (un-rotated) filePath
  let segments = 0; // total rotations performed this session (never decreases)
  let oldestSegmentIndex = 1; // lowest segment index still on disk
  // Controller ruling (CY5 review, minor 7): journalTrimmed is written ONCE
  // per session, the first time the segment cap is hit — Decision 7 says
  // "the drop is journaled once", not once per crossing. Later trims past
  // the cap still unlink the oldest segment; they just do it silently.
  let trimmedNoticeWritten = false;
  let queue = []; // [{ line, bytes }], oldest first
  let queuedBytes = 0;
  // Accumulates across every drop that happens before the next drain gets a
  // chance to run — a burst that overflows the cap several times over
  // (record() calls back to back, all synchronous) must still land as one
  // honest total, not a notice line that a later drop in the same burst
  // shifts out as just another "oldest" entry.
  let pendingDroppedCount = 0;
  let drainPromise = null;
  const filePath = path.join(directory, `${sessionId}.jsonl`);
  const fail = (error) => {
    if (!disabled) warn(`HUD journal disabled: ${error?.message ?? error}`);
    disabled = true;
  };

  try {
    mkdirSync(directory, { recursive: true });
    const sessions = new Set();
    for (const name of readdirSync(directory)) {
      const session = SESSION_FILE_PATTERN.exec(name)?.groups?.session;
      if (session && session !== sessionId) sessions.add(session);
    }
    const ordered = [...sessions].sort();
    const stale = new Set(ordered.slice(0, Math.max(0, ordered.length - (keepSessions - 1))));
    for (const name of readdirSync(directory)) {
      const session = SESSION_FILE_PATTERN.exec(name)?.groups?.session;
      if (session && stale.has(session)) rmSync(path.join(directory, name), { force: true });
    }
  } catch (error) {
    fail(error);
  }

  // Shared by record() and the synthetic journalDropped/journalTrimmed
  // lines the journal writes about itself.
  const buildLine = (event) => {
    // Defensive: published events never carry credentials, but a journal
    // must not become the place that proves otherwise.
    const { type, beat, token, sessionToken, ...payload } = event;
    const line = `${JSON.stringify({
      wallMs: Date.now(),
      type,
      ...(beat === undefined ? {} : { beat }),
      payload,
    })}\n`;
    return { line, bytes: Buffer.byteLength(line) };
  };

  const pushLine = (built) => {
    queue.push(built);
    queuedBytes += built.bytes;
  };

  // A burst that outpaces the drain must not grow the process's memory
  // without bound: drop the oldest queued lines. The count is tallied here,
  // not written here — see pendingDroppedCount above.
  const enforceQueueLimit = () => {
    if (queuedBytes <= JOURNAL_MAX_QUEUE_BYTES) return;
    while (queuedBytes > JOURNAL_MAX_QUEUE_BYTES && queue.length > 0) {
      const removed = queue.shift();
      queuedBytes -= removed.bytes;
      pendingDroppedCount += 1;
    }
  };

  // Runs inside the drain only: renames the active file into its next
  // segment slot, then drops the oldest kept segment once the cap is
  // exceeded. `appendToActive` lets the trim notice ride into whatever
  // buffer is about to become the new active file's content.
  const rotateSegment = (appendToActive) => {
    segments += 1;
    const segmentPath = path.join(directory, journalSegmentName(sessionId, segments));
    try {
      renameSync(filePath, segmentPath);
    } catch (error) {
      fail(error);
      return;
    }
    bytes = 0;
    const kept = segments - oldestSegmentIndex + 1;
    if (kept > JOURNAL_MAX_SEGMENTS) {
      const staleName = journalSegmentName(sessionId, oldestSegmentIndex);
      try {
        unlinkSync(path.join(directory, staleName));
      } catch (error) {
        // Best-effort: a segment that is already gone is not a new failure.
      }
      oldestSegmentIndex += 1;
      if (!trimmedNoticeWritten) {
        trimmedNoticeWritten = true;
        appendToActive(buildLine({ type: 'journalTrimmed', removed: staleName }));
      }
    }
  };

  // One drain pass: takes whatever is currently queued, batches consecutive
  // lines that fit in the same segment into a single fs.promises.appendFile
  // call, and rotates (synchronously — a rare, fast rename, not a per-line
  // write) between segments.
  const drainOnce = async () => {
    if (queue.length === 0 && pendingDroppedCount === 0) return;
    const batch = queue;
    queue = [];
    queuedBytes = 0;
    // Everything dropped since the last drain lands as one honest total,
    // ahead of whatever survived — never as a line that could itself be
    // among the next batch's casualties.
    if (pendingDroppedCount > 0) {
      const count = pendingDroppedCount;
      pendingDroppedCount = 0;
      batch.unshift(buildLine({ type: 'journalDropped', count }));
    }

    let buffer = '';
    let bufferBytes = 0;
    const flushBuffer = async () => {
      if (bufferBytes === 0) return;
      const toWrite = buffer;
      const toWriteBytes = bufferBytes;
      buffer = '';
      bufferBytes = 0;
      try {
        await appendFile(filePath, toWrite);
        bytes += toWriteBytes;
      } catch (error) {
        fail(error);
      }
    };
    const appendToBuffer = (built) => {
      buffer += built.line;
      bufferBytes += built.bytes;
    };

    for (const item of batch) {
      // dispose() is documented as a call made after flush(), never beside
      // an in-flight drain — but if it happens anyway, stop writing through
      // this async path immediately rather than race dispose()'s own
      // synchronous appendFileSync and risk landing content out of order.
      if (disabled || disposed) break;
      const projected = bytes + bufferBytes;
      if (projected > 0 && projected + item.bytes > rotateBytes) {
        await flushBuffer();
        rotateSegment(appendToBuffer);
      }
      appendToBuffer(item);
    }
    await flushBuffer();
  };

  const ensureDraining = () => {
    if (drainPromise || disabled) return;
    if (queue.length === 0 && pendingDroppedCount === 0) return;
    drainPromise = new Promise((resolve) => {
      setImmediate(async () => {
        try {
          while (queue.length > 0 || pendingDroppedCount > 0) {
            await drainOnce();
          }
        } catch (error) {
          fail(error);
        } finally {
          drainPromise = null;
          resolve();
        }
      });
    });
  };

  const record = (event) => {
    if (disabled || disposed || !event || typeof event !== 'object') return;
    try {
      pushLine(buildLine(event));
      enforceQueueLimit();
      ensureDraining();
    } catch (error) {
      fail(error);
    }
  };

  // Awaits every drain the queue currently needs, including one scheduled
  // by a record() that lands while this is already waiting.
  const flush = async () => {
    ensureDraining();
    while (drainPromise) {
      await drainPromise;
    }
  };

  // Shutdown's last resort: whatever never made it through a macrotask
  // drain lands with one synchronous append, in order, right now. Call this
  // AFTER flush() — dispose() beside a drain that is still in flight can
  // only guarantee its own queue snapshot, not what that drain is mid-write.
  const dispose = () => {
    if (disposed) return;
    disposed = true;
    if (pendingDroppedCount > 0) {
      const count = pendingDroppedCount;
      pendingDroppedCount = 0;
      pushLine(buildLine({ type: 'journalDropped', count }));
    }
    if (!disabled && queue.length > 0) {
      const lines = queue.map((item) => item.line).join('');
      try {
        appendFileSync(filePath, lines);
      } catch (error) {
        fail(error);
      }
    }
    queue = [];
    queuedBytes = 0;
  };

  return {
    record,
    flush,
    dispose,
    filePath,
    get segments() {
      return segments;
    },
    get disabled() {
      return disabled;
    },
  };
}
