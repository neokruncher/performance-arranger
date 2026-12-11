import assert from 'node:assert/strict';
import net from 'node:net';
import test from 'node:test';
import { startLoopbackServer } from './server.mjs';

// V1d: `close()` must be bounded by us, not by the peer.
//
// Node's `server.close()` resolves only once every connection has ended, and
// it does not count a socket that has never carried a request as idle — so
// `closeIdleConnections()` does not reach one either. Chromium opens exactly
// such a socket when it preconnects to a new origin, and on 2026-09-06 that
// held the editor suite's `afterEach` open until the 20 s test timeout: three
// separate specs "flaked" (`editor.spec.js:944`, `:973`, `:1008`), all three
// of them the tests that restart the fake server on a fresh port mid-test and
// so give Chromium a new origin to preconnect to.
async function acceptedSilentSocket(server) {
  const socket = net.connect(server.port, '127.0.0.1');
  await new Promise((resolve, reject) => {
    socket.once('connect', resolve);
    socket.once('error', reject);
  });
  // The socket must be accepted by the server before close() is called;
  // one still in the accept backlog is not yet a connection it waits on.
  await new Promise((resolve) => { setTimeout(resolve, 100); });
  return socket;
}

test('close() completes while a connected client holds a socket open without ever sending a request', async () => {
  const server = await startLoopbackServer({ port: 0, logger: () => {} });
  const socket = await acceptedSilentSocket(server);
  try {
    const startedAt = Date.now();
    const outcome = await Promise.race([
      server.close().then(() => 'closed'),
      new Promise((resolve) => { setTimeout(() => resolve('timed out'), 3_000); }),
    ]);
    assert.equal(outcome, 'closed', 'close() waited on a silent peer socket instead of taking it down');
    assert.ok(Date.now() - startedAt < 3_000);
  } finally {
    socket.destroy();
  }
});

test('close() still lets a request that is already in flight finish its response', async () => {
  let release;
  const held = new Promise((resolve) => { release = resolve; });
  const server = await startLoopbackServer({
    port: 0,
    logger: () => {},
    extraRequest: async (request, response, { writeJson }) => {
      if (request.url !== '/slow-probe') return false;
      await held;
      writeJson(response, 200, { finished: true });
      return true;
    },
  });
  try {
    const response = fetch(`${server.origin}/slow-probe`, {
      headers: { Origin: server.origin, Authorization: `Bearer ${server.token}` },
    });
    // Let the request reach the handler, then shut down underneath it.
    await new Promise((resolve) => { setTimeout(resolve, 100); });
    const closing = server.close();
    release();
    const body = await (await response).json();
    assert.deepEqual(body, { finished: true });
    await closing;
  } finally {
    release();
  }
});
