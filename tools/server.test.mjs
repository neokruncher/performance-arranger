import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, stat } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { WebSocket } from 'ws';
import { PlanHistory } from '../core/model/commands.js';
import { normalizePlan } from '../core/model/normalize.js';
import { createStarterShow } from '../core/model/starter.js';
import { SERVER_BUILD } from '../device/src/builds.js';
import { createHarnessRequestHandler } from '../device/src/harness-command-route.mjs';
import {
  createSessionToken,
  startLoopbackServer,
  writeSessionHandoff,
} from '../device/src/server.mjs';

function request(server, {
  authorization = `Bearer ${server.token}`,
  body,
  cookie,
  method = 'GET',
  origin = server.origin,
  requestPath = '/state',
} = {}) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
    const headers = {
      authorization,
      host: `127.0.0.1:${server.port}`,
      origin,
    };
    if (cookie) headers.cookie = cookie;
    if (payload) {
      headers['content-length'] = String(payload.length);
      headers['content-type'] = 'application/json; charset=utf-8';
    }
    const call = http.request({
      host: server.host,
      port: server.port,
      path: requestPath,
      method,
      headers,
    }, (response) => {
      let responseBody = '';
      response.setEncoding('utf8');
      response.on('data', (chunk) => { responseBody += chunk; });
      response.on('end', () => resolve({
        status: response.statusCode,
        body: JSON.parse(responseBody),
        setCookie: response.headers['set-cookie'],
      }));
    });
    call.once('error', reject);
    if (payload) call.write(payload);
    call.end();
  });
}

function connect(server, protocols, options = {}) {
  return new Promise((resolve, reject) => {
    const websocket = new WebSocket(
      `ws://127.0.0.1:${server.port}/events`,
      protocols,
      { origin: server.origin, ...options },
    );
    websocket.once('message', (data) => resolve({
      websocket,
      message: JSON.parse(String(data)),
    }));
    websocket.once('error', reject);
  });
}

test('production HTTP and WebSocket APIs require token, Host, and Origin', async (context) => {
  const logs = [];
  let plan = null;
  const controls = [];
  const server = await startLoopbackServer({
    port: 0,
    logger: (message) => logs.push(message),
    getState: () => ({ state: 'Idle' }),
    getPlan: () => plan,
    onPlanSet: async (next) => { plan = next; return next; },
    onControl: async (control) => { controls.push(control); return { queued: control }; },
  });
  context.after(() => server.close());

  const initial = await request(server);
  assert.equal(initial.status, 200);
  assert.deepEqual(initial.body, { ok: true, build: SERVER_BUILD, state: { state: 'Idle' } });
  assert.equal((await request(server, { authorization: '' })).status, 401);
  assert.equal((await request(server, {
    authorization: `Bearer ${createSessionToken()}`,
  })).status, 401);
  assert.equal((await request(server, { origin: 'http://evil.invalid' })).status, 403);
  const nextPlan = { schemaVersion: 1, name: 'API plan' };
  assert.equal((await request(server, {
    method: 'PUT',
    requestPath: '/plan',
    body: nextPlan,
  })).status, 200);
  assert.deepEqual((await request(server, { requestPath: '/plan' })).body.plan, nextPlan);
  assert.equal((await request(server, {
    method: 'POST',
    requestPath: '/control',
    body: { control: 'hold' },
  })).status, 202);
  assert.equal((await request(server, {
    method: 'POST',
    requestPath: '/control',
    body: { control: 'asset', alias: 'Hit' },
  })).status, 202);
  assert.equal((await request(server, {
    method: 'POST',
    requestPath: '/control',
    body: { control: 'param', alias: 'Filter', value: 0.5 },
  })).status, 202);
  assert.deepEqual(controls, ['hold', 'asset', 'param']);

  const { websocket, message } = await connect(server, ['arranger-v1', `auth.${server.token}`]);
  assert.deepEqual(message, { type: 'ready', build: SERVER_BUILD });
  websocket.close();
  await assert.rejects(connect(server, ['arranger-v1', `auth.${createSessionToken()}`]));
  assert.doesNotMatch(logs.join('\n'), new RegExp(server.token, 'u'));
});

test('HUD bootstrap is loopback static content and keeps its token in the fragment', async (context) => {
  const logs = [];
  const server = await startLoopbackServer({ port: 0, logger: (message) => logs.push(message) });
  context.after(() => server.close());

  assert.equal(server.bootstrapUrl, `${server.origin}/#token=${server.token}`);
  const response = await fetch(server.bootstrapUrl);
  const html = await response.text();
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type'), /^text\/html/u);
  assert.match(response.headers.get('content-security-policy'), /frame-ancestors 'none'/u);
  assert.match(html, /Performance Arranger/u);
  assert.doesNotMatch(html, new RegExp(server.token, 'u'));

  const script = await fetch(`${server.origin}/hud.js`);
  assert.equal(script.status, 200);
  assert.match(script.headers.get('content-type'), /^text\/javascript/u);
  assert.doesNotMatch(await script.text(), new RegExp(server.token, 'u'));
  assert.doesNotMatch(logs.join('\n'), new RegExp(server.token, 'u'));
});

test('authenticated editor routes apply undoable core commands and refuse unproven performance', async (context) => {
  const plan = normalizePlan({
    schemaVersion: 1,
    name: 'Editor test',
    songs: [{
      id: 'song',
      name: 'Song',
      bpm: 120,
      timeSig: { num: 4, den: 4 },
      sources: [],
      assets: [],
      parts: [{ id: 'intro', name: 'Intro', bars: 4, actions: [] }],
      arrangement: ['intro'],
      transition: { mode: 'wait' },
    }],
  });
  const history = new PlanHistory(plan);
  const performanceActions = [];
  const refreshActions = [];
  const server = await startLoopbackServer({
    port: 0,
    getPlan: () => history.snapshot(),
    getEditorState: () => history.state({ status: 'not_run' }),
    onPlanNew: async () => {
      history.replace(createStarterShow());
      return history.state({ status: 'not_run' });
    },
    onEditorCommand: async (command) => {
      history.execute(command);
      return history.state({ status: 'not_run' });
    },
    onEditorUndo: async () => {
      history.undo();
      return history.state({ status: 'not_run' });
    },
    onEditorRedo: async () => {
      history.redo();
      return history.state({ status: 'not_run' });
    },
    onPlanExport: () => history.state().serialized,
    onBankRefresh: async () => {
      refreshActions.push('banks');
      return { sources: { generation: 1 }, assets: { generation: 2 }, issues: [] };
    },
    onAssetRefresh: async () => {
      refreshActions.push('assets');
      return { descriptors: [{ laneId: 'asset-audio-1', slot: 0 }] };
    },
    onPreflight: async () => ({ status: 'passed', mutableSlots: [] }),
    onResetSong: async (songId) => ({ songId, deleted: [], mutableSlots: [] }),
    onPerformanceStart: async () => {
      const error = new Error('preflight required');
      error.code = 'preflight_required';
      throw error;
    },
    onPerformanceStop: async () => {
      performanceActions.push('stop');
      return { stopped: true };
    },
    onPerformanceRestart: async () => {
      performanceActions.push('restart');
      return { restarted: true };
    },
    // V2 (maintainer, 2026-09-07): Restart Song is a different control from Restart.
    // Restart wipes every take in the Setlist and starts from its top; this
    // clears only the current Song's takes and waits at that Song's bar 1. The
    // two must reach different handlers, which is what performanceActions
    // proves below.
    onPerformanceRestartSong: async () => {
      performanceActions.push('restart-song');
      return { restartedSong: true, songId: 'song', waitingForStart: true };
    },
    onPerformanceToggle: async () => {
      performanceActions.push('toggle');
      return { paused: true };
    },
    onPerformanceReset: async () => {
      performanceActions.push('reset');
      return { reset: true, ready: true };
    },
    onPerformanceNextSong: async () => {
      performanceActions.push('next-song');
      return { songId: 'song-2', waitingForStart: true };
    },
    onPerformancePreviousSong: async () => {
      performanceActions.push('previous-song');
      return { songId: 'song', waitingForStart: true };
    },
    onPerformanceSelectSong: async (index) => {
      if (index > 1) {
        const error = new Error(`Song ${index + 1} is not in the Set`);
        error.code = 'song_selection.range';
        throw error;
      }
      performanceActions.push(`select-song:${index}`);
      return { songId: index === 0 ? 'song' : 'song-2', waitingForStart: true };
    },
  });
  context.after(() => server.close());

  assert.equal((await request(server, { method: 'POST', requestPath: '/editor/state' })).status, 200);
  const edited = await request(server, {
    method: 'POST',
    requestPath: '/editor/command',
    body: { command: { type: 'renamePart', songId: 'song', partId: 'intro', name: 'Opening' } },
  });
  assert.equal(edited.status, 200);
  assert.equal(edited.body.editor.plan.songs[0].parts[0].name, 'Opening');
  const undone = await request(server, { method: 'POST', requestPath: '/editor/undo' });
  assert.equal(undone.body.editor.plan.songs[0].parts[0].name, 'Intro');
  const redone = await request(server, { method: 'POST', requestPath: '/editor/redo' });
  assert.equal(redone.body.editor.plan.songs[0].parts[0].name, 'Opening');
  const preflight = await request(server, { method: 'POST', requestPath: '/preflight' });
  assert.deepEqual(preflight.body.result, { status: 'passed', mutableSlots: [] });
  const assets = await request(server, {
    method: 'POST', requestPath: '/editor/assets/refresh',
  });
  assert.deepEqual(assets.body.inventory, {
    descriptors: [{ laneId: 'asset-audio-1', slot: 0 }],
  });
  const banks = await request(server, {
    method: 'POST', requestPath: '/editor/banks/refresh',
  });
  assert.deepEqual(banks.body.refresh, {
    sources: { generation: 1 }, assets: { generation: 2 }, issues: [],
  });
  assert.deepEqual(refreshActions, ['assets', 'banks']);
  const reset = await request(server, {
    method: 'POST', requestPath: '/reset-song', body: { songId: 'song' },
  });
  assert.deepEqual(reset.body.result, { songId: 'song', deleted: [], mutableSlots: [] });
  assert.equal((await request(server, { method: 'POST', requestPath: '/performance' })).status, 409);
  assert.equal((await request(server, {
    method: 'POST', requestPath: '/performance/stop',
  })).status, 202);
  assert.equal((await request(server, {
    method: 'POST', requestPath: '/performance/restart',
  })).status, 202);
  for (const route of ['toggle', 'reset', 'next-song', 'previous-song', 'restart-song']) {
    assert.equal((await request(server, {
      method: 'POST', requestPath: `/performance/${route}`,
    })).status, 202);
  }
  // F12h: select-song takes an index; a bad index or one outside the set
  // is 422, never a 409 refusal.
  const selected = await request(server, {
    method: 'POST', requestPath: '/performance/select-song', body: { index: 1 },
  });
  assert.equal(selected.status, 202);
  assert.equal(selected.body.result.songId, 'song-2');
  assert.equal((await request(server, {
    method: 'POST', requestPath: '/performance/select-song', body: { index: 7 },
  })).status, 422);
  assert.equal((await request(server, {
    method: 'POST', requestPath: '/performance/select-song', body: { index: -1 },
  })).status, 422);
  assert.equal((await request(server, {
    method: 'POST', requestPath: '/performance/select-song', body: {},
  })).status, 422);
  assert.deepEqual(performanceActions, [
    'stop', 'restart', 'toggle', 'reset', 'next-song', 'previous-song', 'restart-song',
    'select-song:1',
  ]);
  assert.equal((await request(server, {
    method: 'POST', requestPath: '/editor/state', authorization: '',
  })).status, 401);
  const starter = await request(server, { method: 'POST', requestPath: '/editor/new' });
  assert.equal(starter.status, 200);
  assert.equal(starter.body.editor.plan.name, 'Untitled Set');
  assert.equal(starter.body.editor.plan.rig.id, 'standard-4a6m');
});

test('the harness command handler is opt-in and absent from production', async (context) => {
  const production = await startLoopbackServer({ port: 0 });
  context.after(() => production.close());
  assert.equal((await request(production, {
    method: 'POST',
    requestPath: '/cmd',
    body: { operation: 'ping' },
  })).status, 404);

  const harness = await startLoopbackServer({
    port: 0,
    extraRequest: createHarnessRequestHandler({
      onCommand: async ({ operation }) => ({ operation }),
    }),
  });
  context.after(() => harness.close());
  const command = await request(harness, {
    method: 'POST',
    requestPath: '/cmd',
    body: { operation: 'ping' },
  });
  assert.equal(command.status, 200);
  assert.deepEqual(command.body, { ok: true, result: { operation: 'ping' } });
});

test('a second server cannot take the selected port', async (context) => {
  const first = await startLoopbackServer({ port: 0 });
  context.after(() => first.close());
  await assert.rejects(startLoopbackServer({ port: first.port }), { code: 'EADDRINUSE' });
});

test('authenticated shutdown responds before invoking the runtime callback', async (context) => {
  let shutdowns = 0;
  const server = await startLoopbackServer({
    port: 0,
    onShutdown: async () => { shutdowns += 1; },
  });
  context.after(() => server.close());
  const stopping = await request(server, {
    method: 'POST',
    requestPath: '/shutdown',
  });
  assert.equal(stopping.status, 202);
  assert.deepEqual(stopping.body, { ok: true, stopping: true });
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(shutdowns, 1);
});

test('the succession window accepts the predecessor token as a cookie only and rotates it', async (context) => {
  const predecessorToken = createSessionToken();
  const logs = [];
  const server = await startLoopbackServer({
    port: 0,
    predecessorToken,
    logger: (message) => logs.push(message),
  });
  context.after(() => server.close());

  const accepted = await request(server, {
    authorization: '',
    cookie: `arranger_session=${predecessorToken}`,
  });
  assert.equal(accepted.status, 200);
  assert.ok(accepted.setCookie.some((value) => (
    value.includes(`arranger_session=${server.token}`) && value.includes('HttpOnly')
  )), 'an authorized predecessor-cookie request must be rotated to the new token');

  assert.equal((await request(server, {
    authorization: `Bearer ${predecessorToken}`,
  })).status, 401, 'the predecessor token must never work as a bearer');

  const viaCookie = await connect(server, ['arranger-v1'], {
    headers: { cookie: `arranger_session=${predecessorToken}` },
  });
  assert.deepEqual(viaCookie.message, { type: 'ready', build: SERVER_BUILD });
  viaCookie.websocket.close();
  await assert.rejects(
    connect(server, ['arranger-v1', `auth.${predecessorToken}`]),
    undefined,
    'the predecessor token must never work as an upgrade sub-protocol',
  );
  assert.doesNotMatch(logs.join('\n'), new RegExp(predecessorToken, 'u'));
});

test('the predecessor token dies when the succession window expires', async (context) => {
  const predecessorToken = createSessionToken();
  const server = await startLoopbackServer({
    port: 0,
    predecessorToken,
    successionWindowMs: 50,
  });
  context.after(() => server.close());
  await new Promise((resolve) => setTimeout(resolve, 120));
  assert.equal((await request(server, {
    authorization: '',
    cookie: `arranger_session=${predecessorToken}`,
  })).status, 401);
  await assert.rejects(connect(server, ['arranger-v1'], {
    headers: { cookie: `arranger_session=${predecessorToken}` },
  }));
});

test('without a predecessor a stale session cookie is rejected exactly as before', async (context) => {
  const server = await startLoopbackServer({ port: 0 });
  context.after(() => server.close());
  const rejected = await request(server, {
    authorization: '',
    cookie: `arranger_session=${createSessionToken()}`,
  });
  assert.equal(rejected.status, 401);
  assert.deepEqual(rejected.body, { error: 'unauthorized' });
  assert.equal(rejected.setCookie, undefined);
  await assert.rejects(connect(server, ['arranger-v1'], {
    headers: { cookie: `arranger_session=${createSessionToken()}` },
  }));
});

test('session handoff is outside caller control and mode 0600', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'arranger-handoff-'));
  const file = path.join(directory, 'session.json');
  const token = createSessionToken();
  await writeSessionHandoff(file, { token, port: 1234 });
  assert.equal((await stat(file)).mode & 0o777, 0o600);
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), { token, port: 1234 });
});

// P3: which bytes are actually running?
//
// SERVER_BUILD is a name someone bumps by hand, so it cannot tell the payload
// embedded in the frozen device from a stale file of the same build that Max
// found first — the shape of the 2026-08-26 regression that survived a week of
// green gates. `/provenance` answers with a hash of the module the process is
// executing, and `release:refresh` compares it to the container it just staged.
test('the runtime reports the hash of the module it is executing', async (context) => {
  const server = await startLoopbackServer({
    port: 0,
    logger: () => {},
    getState: () => ({ state: 'Idle' }),
    getPlan: () => null,
    onPlanSet: async (next) => next,
  });
  context.after(() => server.close());

  const response = await request(server, { requestPath: '/provenance' });
  assert.equal(response.status, 200);
  assert.equal(response.body.ok, true);
  assert.equal(response.body.build, SERVER_BUILD);
  assert.match(response.body.sha256, /^[0-9a-f]{64}$/u);
  // Run from source, the module IS device/src/server.mjs; bundled, it is the
  // one file esbuild emitted, which is the bytes the container embeds. Either
  // way the hash must be of the file it names, not a constant.
  assert.equal(
    response.body.sha256,
    createHash('sha256').update(await readFile(response.body.module)).digest('hex'),
  );

  // It is an authenticated route like every other, not a public one.
  assert.equal((await request(server, {
    requestPath: '/provenance', authorization: '',
  })).status, 401);
  assert.equal((await request(server, {
    requestPath: '/provenance', origin: 'http://evil.invalid',
  })).status, 403);
});
