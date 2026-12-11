import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { mkdtemp, readFile, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { runRuntime } from '../device/src/runtime-main.mjs';
import { readValidatedHandoff } from '../harness/live/shell-runtime.mjs';

function createMaxDouble() {
  const handlers = new Map();
  const messages = [];
  return {
    handlers,
    messages,
    Max: {
      addHandler(name, handler) {
        handlers.set(name, handler);
      },
      post() {},
      async outlet(...values) {
        messages.push(values);
      },
    },
  };
}

async function waitFor(predicate, timeoutMs = 1_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.ok(await predicate(), 'condition did not settle before timeout');
}

test('the runtime journals every published HUD frame and never the session token', async (context) => {
  const directory = await mkdtemp(path.join(tmpdir(), 'arranger-runtime-journal-'));
  const journalDirectory = path.join(directory, 'hud-journal');
  const handoffFile = path.join(directory, 'server.json');
  const { handlers, Max } = createMaxDouble();
  const runtime = await runRuntime({
    Max,
    handoffFile,
    serverPort: 0,
    starterFallbackMs: 60_000,
    installSignalHandlers: false,
    journalDirectory,
  });
  context.after(() => runtime.stop());
  const record = await readValidatedHandoff(handoffFile);

  // bridge_ready publishes a session frame through the runtime's seam.
  handlers.get('bridge_ready')('build-check');

  let journalFile;
  await waitFor(async () => {
    const files = (await readdir(journalDirectory).catch(() => []))
      .filter((name) => name.endsWith('.jsonl'));
    journalFile = files[0] && path.join(journalDirectory, files[0]);
    if (!journalFile) return false;
    const content = await readFile(journalFile, 'utf8');
    return content.includes('"bridge"');
  });

  const lines = (await readFile(journalFile, 'utf8')).trim().split('\n').map(JSON.parse);
  const bridgeLine = lines.find(({ type }) => type === 'bridge');
  assert.ok(bridgeLine, 'bridge frame was journaled');
  assert.equal(typeof bridgeLine.wallMs, 'number');
  assert.deepEqual(bridgeLine.payload.status, 'ready');
  const raw = await readFile(journalFile, 'utf8');
  assert.equal(raw.includes(record.token), false, 'session token must never reach the journal');
});

// CY5 review round 1 (IMPORTANT 1): shutdown()'s early journal.flush() only
// covers events published before it. Everything published after — during
// the shutdown_bridge outlet, and through stop()'s own session teardown —
// used to sit only in the async queue, racing stop_node_script and process
// death. shutdown() now flushes again and disposes after stop() runs, and
// stop() flushes itself so it is also safe to call standalone (as most
// callers, including tests, do).
test('shutdown() lands a HUD frame published after the early flush, before it resolves', async (context) => {
  const directory = await mkdtemp(path.join(tmpdir(), 'arranger-runtime-shutdown-journal-'));
  const journalDirectory = path.join(directory, 'hud-journal');
  const handoffFile = path.join(directory, 'server.json');
  const handlers = new Map();
  const Max = {
    addHandler(name, handler) {
      handlers.set(name, handler);
    },
    post() {},
    async outlet(...values) {
      // shutdown() fires this AFTER its early journal.flush() call and
      // BEFORE stop() tears the session down — the exact window the review
      // flagged as racing process exit.
      if (values[0] === 'shutdown_bridge') {
        handlers.get('bridge_ready')('build-late');
      }
    },
  };
  const runtime = await runRuntime({
    Max,
    handoffFile,
    serverPort: 0,
    starterFallbackMs: 60_000,
    installSignalHandlers: false,
    journalDirectory,
  });
  context.after(() => runtime.stop());

  await runtime.shutdown();

  // Synchronous reads, immediately after shutdown() resolves: nothing here
  // gives a stray setImmediate a free extra turn to paper over a missing
  // flush before this checks.
  const files = readdirSync(journalDirectory).filter((name) => name.endsWith('.jsonl'));
  assert.ok(files.length > 0, 'expected the session journal to exist after shutdown()');
  const content = files.map((name) => readFileSync(path.join(journalDirectory, name), 'utf8')).join('');
  assert.ok(
    content.includes('build-late'),
    'a HUD frame published after the early flush must still be on disk once shutdown() resolves',
  );
});
