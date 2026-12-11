import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import process from 'node:process';
import test from 'node:test';
import {
  clearGateInFlight,
  gateInFlight,
  markGateInFlight,
} from '../harness/live/gate-in-flight.mjs';

async function scratch(context) {
  const directory = await mkdtemp(path.join(tmpdir(), `arranger-in-flight-${process.pid}-`));
  context.after(async () => { await rm(directory, { recursive: true, force: true }); });
  return path.join(directory, 'gate-in-flight.json');
}

// H5 (2026-09-08). A doctor read taken during a ten-song run reported the TEST
// container as "a staging run did not restore" and it was relayed as a real
// fault. It was the gate's own doing, transient by design.
test('a running gate is reported while its process is alive', async (context) => {
  const file = await scratch(context);
  await markGateInFlight('test:live', { file, pid: process.pid });
  const record = await gateInFlight({ file });
  assert.equal(record?.gate, 'test:live');
  assert.equal(record?.pid, process.pid);
});

test('a marker left by a dead process is not an excuse', async (context) => {
  // A crashed gate must not leave a permanent "staging is transient" behind,
  // or a real mismatch would hide under it forever.
  const file = await scratch(context);
  await markGateInFlight('test:live', { file, pid: 999_999 });
  assert.equal(await gateInFlight({ file, isAlive: () => false }), null);
});

test('clearing the marker leaves nothing behind', async (context) => {
  const file = await scratch(context);
  await markGateInFlight('test:live:semantics', { file });
  await clearGateInFlight({ file });
  assert.equal(await gateInFlight({ file }), null);
  await assert.rejects(readFile(file), { code: 'ENOENT' });
});

test('no marker means no gate, never an error', async (context) => {
  const file = await scratch(context);
  assert.equal(await gateInFlight({ file }), null);
});
