import { createHash, randomBytes } from 'node:crypto';
import { lstat, mkdir, open, readFile, rename, unlink } from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';
import { serializeError } from '../../core/adapter/adapter.js';
import { loadHudAssets } from '../../hud/assets.mjs';
import { SERVER_BUILD } from './builds.js';

const TOKEN_PATTERN = /^[a-f0-9]{64}$/u;

// How long a shutdown lets an already-issued response finish writing before it
// takes the remaining sockets down itself. Loopback, so this is generous; the
// point is that it is finite.
const SHUTDOWN_FLUSH_MS = 250;

/**
 * The file this process is running, and its hash. In a bundled runtime that is
 * the one bundle esbuild emitted, which is the same bytes the frozen device
 * embeds — so a match proves the embedded payload won, and a mismatch names
 * the file that beat it.
 */
async function moduleProvenance() {
  try {
    const module = fileURLToPath(import.meta.url);
    const bytes = await readFile(module);
    return { module, sha256: createHash('sha256').update(bytes).digest('hex') };
  } catch (error) {
    return { module: null, sha256: null, error: String(error?.message ?? error) };
  }
}
const CONTROL_NAMES = new Set([
  // S2e: the monitor rail's selection; the body carries `midi` and `audio`.
  'monitor',
  // Maintainer, 2026-09-25/30: a lane's mute; the body carries `source` and `muted`.
  'laneMute',
  'hold',
  'continue',
  'skip',
  'cancel',
  'rerecord',
  'panic',
  'asset',
  'param',
]);

export function createSessionToken() {
  return randomBytes(32).toString('hex');
}

export async function writeSessionHandoff(file, record) {
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const temporary = `${file}.tmp-${process.pid}`;
  const handle = await open(temporary, 'w', 0o600);
  try {
    await handle.writeFile(`${JSON.stringify(record)}\n`, 'utf8');
  } finally {
    await handle.close();
  }
  await rename(temporary, file);
}

export async function removeSessionHandoff(file) {
  try {
    const metadata = await lstat(file);
    if (!metadata.isFile() || metadata.isSymbolicLink() || (metadata.mode & 0o777) !== 0o600) {
      throw new Error('BLOCKED: refusing to remove an unsafe runtime handoff');
    }
    await unlink(file);
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
  }
}

// F7c: session succession. A device reload replaces the node process and
// mints a fresh token, so the runtime reads the previous handoff (written by
// writeSessionHandoff, mode 0600) BEFORE overwriting it and hands the old
// token to startLoopbackServer as predecessorToken. Missing, unsafe, or
// malformed handoffs mean no predecessor. The token never reaches logs.
export async function readPredecessorSessionToken(file) {
  try {
    const metadata = await lstat(file);
    if (!metadata.isFile() || metadata.isSymbolicLink() || (metadata.mode & 0o777) !== 0o600) {
      return null;
    }
    const record = JSON.parse(await readFile(file, 'utf8'));
    const token = record?.token;
    return typeof token === 'string' && TOKEN_PATTERN.test(token) ? token : null;
  } catch {
    return null;
  }
}

export function writeJson(response, statusCode, body) {
  const payload = `${JSON.stringify(body)}\n`;
  response.writeHead(statusCode, {
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(payload),
    'content-type': 'application/json; charset=utf-8',
  });
  response.end(payload);
}

export function writeText(response, statusCode, body, headers = {}) {
  const payload = Buffer.from(String(body), 'utf8');
  response.writeHead(statusCode, {
    'cache-control': 'no-store',
    'content-length': payload.length,
    'content-type': 'application/json; charset=utf-8',
    ...headers,
  });
  response.end(payload);
}

function writeStatic(response, requestMethod, asset, connectOrigin) {
  response.writeHead(200, {
    'cache-control': 'no-store',
    'content-length': asset.body.length,
    'content-security-policy': `default-src 'self'; base-uri 'none'; connect-src 'self' ${connectOrigin}; form-action 'none'; frame-ancestors 'none'; object-src 'none'`,
    'content-type': asset.contentType,
    'permissions-policy': 'camera=(), geolocation=(), microphone=()',
    'x-content-type-options': 'nosniff',
    'x-frame-options': 'DENY',
  });
  response.end(requestMethod === 'HEAD' ? undefined : asset.body);
}

function parseProtocols(header) {
  return String(header ?? '')
    .split(',')
    .map((value) => value.trim())
    .filter(Boolean);
}

export async function readJsonBody(request, maxBytes = 4 * 1024 * 1024) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > maxBytes) throw new Error('request_too_large');
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

function statusForBodyError(error) {
  return error?.message === 'request_too_large' ? 413 : 400;
}

function httpError(error, {
  defaultCode,
  defaultMessage,
  defaultDetails,
} = {}) {
  const serialized = serializeError(error, { defaultCode, defaultMessage });
  const { code, ...evidence } = serialized;
  return {
    error: code,
    ...evidence,
    ...(serialized.details === undefined && defaultDetails !== undefined
      ? { details: defaultDetails }
      : {}),
  };
}

export async function startLoopbackServer({
  token = createSessionToken(),
  predecessorToken = null,
  successionWindowMs = 60_000,
  port = 0,
  logger = () => {},
  getState = () => ({}),
  getPlan = () => null,
  onPlanSet = async (plan) => plan,
  getEditorState,
  onPlanNew,
  onEditorCommand,
  onEditorUndo,
  onEditorRedo,
  onPlanExport,
  onBankRefresh,
  onAssetRefresh,
  onPreflight,
  onResetSong,
  onRevealTrack,
  onRigClear,
  onPerformanceStart,
  onPerformanceToggle,
  onPerformanceReset,
  onPerformanceNextSong,
  onPerformancePreviousSong,
  onPerformanceRestartSong,
  onPerformanceListen,
  onPerformanceSelectSong,
  onPerformanceStop,
  onPerformanceRestart,
  onControl = async (control) => ({ control }),
  onShutdown = async () => {},
  extraRequest,
} = {}) {
  if (!TOKEN_PATTERN.test(token)) throw new TypeError('token must be a 256-bit lowercase hex value');
  if (predecessorToken !== null && !TOKEN_PATTERN.test(predecessorToken)) {
    throw new TypeError('predecessorToken must be a 256-bit lowercase hex value');
  }

  const hudAssets = await loadHudAssets();
  let expectedHost;
  let expectedOrigin;
  const webSockets = new Set();
  const websocketServer = new WebSocketServer({
    noServer: true,
    handleProtocols(protocols) {
      return protocols.has('arranger-v1') ? 'arranger-v1' : false;
    },
  });

  const requestHasExpectedHost = (request) => request.headers.host === expectedHost;
  const requestCameFromLoopback = (request) => (
    request.socket.remoteAddress === '127.0.0.1'
    || request.socket.remoteAddress === '::ffff:127.0.0.1'
  );
  const requestIsLocal = (request) => (
    requestHasExpectedHost(request)
    && request.headers.origin === expectedOrigin
  );
  // C11 F3: the session survives a page reload via an HttpOnly cookie set on
  // the first authorized request. The token still never appears in page
  // storage, page URLs, or logs.
  const SESSION_COOKIE = 'arranger_session';
  const requestCookieToken = (request) => {
    const header = request.headers.cookie;
    if (typeof header !== 'string') return null;
    for (const part of header.split(';')) {
      const [name, ...rest] = part.trim().split('=');
      if (name === SESSION_COOKIE) return rest.join('=');
    }
    return null;
  };
  // F7c: succession trades a short predecessor-token overlap for reload
  // survival across a runtime restart. The predecessor is accepted as a
  // cookie ONLY (one-time bearer links stay strict), stays loopback- and
  // Host/Origin-checked like the live token, and the overlap closes on the
  // first set-cookie rotation or when the window expires.
  // Monotonic clock: a wall-clock (NTP/manual) jump must never stretch or
  // shrink how long the predecessor credential stays alive.
  const successionStartedAtMs = performance.now();
  const requestHasPredecessorCookie = (request) => (
    predecessorToken !== null
    && performance.now() - successionStartedAtMs < successionWindowMs
    && requestCookieToken(request) === predecessorToken
  );
  const requestIsAuthorized = (request) => (
    request.headers.authorization === `Bearer ${token}`
    || requestCookieToken(request) === token
    || requestHasPredecessorCookie(request)
  );

  const publish = (event) => {
    const payload = JSON.stringify(event);
    for (const websocket of webSockets) {
      if (websocket.readyState === 1) websocket.send(payload);
    }
  };

  const handleRequest = async (request, response) => {
    const staticAsset = ['GET', 'HEAD'].includes(request.method)
      ? hudAssets.get(request.url)
      : undefined;
    if (staticAsset) {
      if (!requestHasExpectedHost(request) || !requestCameFromLoopback(request)) {
        logger('rejected static request: host/peer');
        writeJson(response, 403, { error: 'forbidden' });
        return;
      }
      writeStatic(
        response,
        request.method,
        staticAsset,
        expectedOrigin.replace(/^http:/u, 'ws:'),
      );
      return;
    }
    if (!requestIsLocal(request)) {
      logger('rejected HTTP request: host/origin');
      writeJson(response, 403, { error: 'forbidden' });
      return;
    }
    if (!requestIsAuthorized(request)) {
      logger('rejected HTTP request: authorization');
      writeJson(response, 401, { error: 'unauthorized' });
      return;
    }
    if (requestCookieToken(request) !== token) {
      response.setHeader(
        'set-cookie',
        `${SESSION_COOKIE}=${token}; HttpOnly; SameSite=Strict; Path=/`,
      );
    }
    if (request.method === 'GET' && request.url === '/health') {
      writeJson(response, 200, { ok: true, build: SERVER_BUILD });
      return;
    }
    // P3: which bytes are actually running?
    //
    // SERVER_BUILD is a name someone bumps by hand, so it cannot tell the
    // embedded payload from a stale file of the same build that Max happened
    // to find first — which is precisely the 2026-08-26 regression that
    // survived a week of green gates. This answers with a hash of the module
    // file this process is executing, which release:refresh compares against
    // the payload embedded in the container it just staged.
    if (request.method === 'GET' && request.url === '/provenance') {
      writeJson(response, 200, { ok: true, build: SERVER_BUILD, ...await moduleProvenance() });
      return;
    }
    if (['GET', 'POST'].includes(request.method) && request.url === '/state') {
      writeJson(response, 200, { ok: true, build: SERVER_BUILD, state: await getState() });
      return;
    }
    if (request.method === 'GET' && request.url === '/plan') {
      writeJson(response, 200, { ok: true, plan: await getPlan() });
      return;
    }
    if (request.method === 'PUT' && request.url === '/plan') {
      try {
        const accepted = await onPlanSet(await readJsonBody(request));
        publish({ type: 'plan', plan: accepted });
        writeJson(response, 200, { ok: true, plan: accepted });
      } catch (error) {
        writeJson(response, statusForBodyError(error), httpError(error, {
          defaultCode: 'invalid_plan',
          defaultMessage: 'Plan import failed',
          defaultDetails: [],
        }));
      }
      return;
    }
    if (request.method === 'POST' && request.url === '/editor/state' && getEditorState) {
      writeJson(response, 200, { ok: true, editor: await getEditorState() });
      return;
    }
    if (request.method === 'POST' && request.url === '/editor/new' && onPlanNew) {
      try {
        const editor = await onPlanNew();
        publish({ type: 'editor', editor });
        writeJson(response, 200, { ok: true, editor });
      } catch (error) {
        writeJson(response, 409, httpError(error, {
          defaultCode: 'new_show_failed',
          defaultMessage: 'New Set creation failed',
          defaultDetails: {},
        }));
      }
      return;
    }
    if (request.method === 'POST' && request.url === '/editor/command' && onEditorCommand) {
      try {
        const body = await readJsonBody(request);
        const editor = await onEditorCommand(body?.command ?? body);
        publish({ type: 'editor', editor });
        writeJson(response, 200, { ok: true, editor });
      } catch (error) {
        writeJson(response, statusForBodyError(error), httpError(error, {
          defaultCode: 'invalid_command',
          defaultMessage: 'Editor command failed',
          defaultDetails: {},
        }));
      }
      return;
    }
    if (request.method === 'POST' && request.url === '/editor/undo' && onEditorUndo) {
      try {
        const editor = await onEditorUndo();
        publish({ type: 'editor', editor });
        writeJson(response, 200, { ok: true, editor });
      } catch (error) {
        writeJson(response, 400, httpError(error, {
          defaultCode: 'undo_failed',
          defaultMessage: 'Undo failed',
        }));
      }
      return;
    }
    if (request.method === 'POST' && request.url === '/editor/redo' && onEditorRedo) {
      try {
        const editor = await onEditorRedo();
        publish({ type: 'editor', editor });
        writeJson(response, 200, { ok: true, editor });
      } catch (error) {
        writeJson(response, 400, httpError(error, {
          defaultCode: 'redo_failed',
          defaultMessage: 'Redo failed',
        }));
      }
      return;
    }
    if (request.method === 'POST' && request.url === '/editor/export' && onPlanExport) {
      const exported = await onPlanExport();
      writeText(response, 200, exported, {
        'content-disposition': 'attachment; filename="arranger-show.json"',
      });
      return;
    }
    if (
      request.method === 'POST'
      && ['/editor/banks/refresh', '/editor/assets/refresh'].includes(request.url)
      && (onBankRefresh || onAssetRefresh)
    ) {
      try {
        const refreshOperation = request.url === '/editor/assets/refresh'
          ? onAssetRefresh ?? onBankRefresh
          : onBankRefresh ?? onAssetRefresh;
        // CY2 (2026-09-22): the editor's timer says `timer`; a performer's
        // button, or no body at all, is `performer`. A deferred refresh read
        // nothing new, so there is nothing to publish.
        const body = await readJsonBody(request).catch(() => ({}));
        const reason = body?.reason === 'timer' ? 'timer' : 'performer';
        const refresh = await refreshOperation({ reason });
        const deferred = refresh?.deferred === true;
        const inventory = refresh?.assets ?? refresh;
        if (!deferred) publish({ type: 'bankInventory', refresh });
        writeJson(response, 200, { ok: true, refresh, inventory, deferred });
      } catch (error) {
        writeJson(response, 409, httpError(error, {
          defaultCode: 'bank_refresh_failed',
          defaultMessage: 'Prepared bank refresh failed',
          defaultDetails: {},
        }));
      }
      return;
    }
    if (request.method === 'POST' && request.url === '/preflight' && onPreflight) {
      try {
        const result = await onPreflight();
        publish({ type: 'preflight', ...result });
        writeJson(response, 200, { ok: true, result });
      } catch (error) {
        // An active or in-flight Show refuses preflight as a conflict; only
        // genuine preflight findings report as unprocessable.
        const busy = ['preflight.performance_active', 'performance.busy'].includes(error?.code);
        writeJson(response, busy ? 409 : 422, httpError(error, {
          defaultCode: 'preflight_failed',
          defaultMessage: 'Preflight failed',
          defaultDetails: {},
        }));
      }
      return;
    }
    if (request.method === 'POST' && request.url === '/rig/clear' && onRigClear) {
      try {
        const result = await onRigClear();
        writeJson(response, 200, { ok: true, result });
      } catch (error) {
        writeJson(response, 422, httpError(error, {
          defaultCode: 'rig_clear_failed',
          defaultMessage: 'Clear rig failed',
          defaultDetails: {},
        }));
      }
      return;
    }
    // A7: a finding's "Show it in Live" - select the track the problem is on.
    if (request.method === 'POST' && request.url === '/editor/reveal-track' && onRevealTrack) {
      try {
        const body = await readJsonBody(request);
        const result = await onRevealTrack(body?.track);
        writeJson(response, 200, { ok: true, result });
      } catch (error) {
        writeJson(response, error?.code ? 422 : statusForBodyError(error), httpError(error, {
          defaultCode: 'reveal_failed',
          defaultMessage: 'Showing the track in Live failed',
          defaultDetails: {},
        }));
      }
      return;
    }
    if (request.method === 'POST' && request.url === '/reset-song' && onResetSong) {
      try {
        const body = await readJsonBody(request);
        const result = await onResetSong(body?.songId);
        publish({ type: 'songReset', ...result });
        writeJson(response, 200, { ok: true, result });
      } catch (error) {
        writeJson(response, error?.code ? 422 : statusForBodyError(error), httpError(error, {
          defaultCode: 'reset_failed',
          defaultMessage: 'Reset Song failed',
          defaultDetails: {},
        }));
      }
      return;
    }
    if (request.method === 'POST' && request.url === '/performance' && onPerformanceStart) {
      try {
        const result = await onPerformanceStart();
        writeJson(response, 202, { ok: true, result });
      } catch (error) {
        writeJson(response, 409, httpError(error, {
          defaultCode: 'performance_refused',
          defaultMessage: 'Performance Mode is unavailable',
          defaultDetails: {},
        }));
      }
      return;
    }
    if (
      request.method === 'POST'
      && [
        '/performance/toggle',
        '/performance/reset',
        '/performance/next-song',
        '/performance/previous-song',
        '/performance/restart-song',
        '/performance/listen',
      ].includes(request.url)
    ) {
      const operations = {
        '/performance/toggle': { name: 'Pause / Resume', operation: onPerformanceToggle },
        '/performance/reset': { name: 'Reset', operation: onPerformanceReset },
        '/performance/next-song': { name: 'Next Song', operation: onPerformanceNextSong },
        '/performance/previous-song': { name: 'Previous Song', operation: onPerformancePreviousSong },
        // V2 (maintainer, 2026-09-07): deliberately NOT the same as
        // '/performance/restart'. That one resets the whole Setlist and starts
        // it from the top; this clears only the current Song's takes and waits
        // at that Song's bar 1. Both names stay literally accurate, and nothing
        // that already worked gets renamed.
        '/performance/restart-song': { name: 'Restart Song', operation: onPerformanceRestartSong },
        // E4 (maintainer at the rig, 2026-09-15): a toggle. The same press plays the
        // whole-song take back from the top and stops it again.
        '/performance/listen': { name: 'Hear take', operation: onPerformanceListen },
      };
      const selected = operations[request.url];
      if (!selected.operation) {
        writeJson(response, 404, { error: 'not_found' });
        return;
      }
      try {
        const result = await selected.operation();
        publish({ type: 'performanceControl', control: request.url.split('/').at(-1), ...result });
        writeJson(response, 202, { ok: true, result });
      } catch (error) {
        writeJson(response, 409, httpError(error, {
          defaultCode: 'performance_control_failed',
          defaultMessage: `${selected.name} is unavailable`,
          defaultDetails: {},
        }));
      }
      return;
    }
    // F12h: jump to any song of the active set by index. The runtime stops a
    // running performance first (the HUD guards that with the 500 ms hold).
    if (request.method === 'POST' && request.url === '/performance/select-song' && onPerformanceSelectSong) {
      let body;
      try {
        body = await readJsonBody(request);
      } catch (error) {
        writeJson(response, statusForBodyError(error), httpError(error, {
          defaultCode: 'invalid_body',
          defaultMessage: 'Song selection needs a JSON body',
        }));
        return;
      }
      const index = body?.index;
      if (!Number.isInteger(index) || index < 0) {
        writeJson(response, 422, {
          error: 'song_selection.index',
          message: 'Song selection needs a non-negative integer index',
        });
        return;
      }
      try {
        const result = await onPerformanceSelectSong(index);
        publish({ type: 'performanceControl', control: 'select-song', ...result });
        writeJson(response, 202, { ok: true, result });
      } catch (error) {
        writeJson(response, error?.code === 'song_selection.range' ? 422 : 409, httpError(error, {
          defaultCode: 'performance_control_failed',
          defaultMessage: 'Song selection is unavailable',
          defaultDetails: {},
        }));
      }
      return;
    }
    if (
      request.method === 'POST'
      && ['/performance/stop', '/performance/restart'].includes(request.url)
    ) {
      const restart = request.url.endsWith('/restart');
      const operation = restart ? onPerformanceRestart : onPerformanceStop;
      if (!operation) {
        writeJson(response, 404, { error: 'not_found' });
        return;
      }
      try {
        const result = await operation();
        publish({ type: restart ? 'performanceRestart' : 'performanceStop', ...result });
        writeJson(response, 202, { ok: true, result });
      } catch (error) {
        writeJson(response, 409, httpError(error, {
          defaultCode: `performance_${restart ? 'restart' : 'stop'}_failed`,
          defaultMessage: `Performance ${restart ? 'restart' : 'stop'} failed`,
          defaultDetails: {},
        }));
      }
      return;
    }
    if (request.method === 'POST' && request.url === '/control') {
      try {
        const body = await readJsonBody(request);
        if (!CONTROL_NAMES.has(body?.control)) {
          writeJson(response, 400, { error: 'invalid_control' });
          return;
        }
        const result = await onControl(body.control, body);
        publish({
          type: 'control',
          control: body.control,
          ...(body.control === 'asset' ? { alias: body.alias } : {}),
          ...(body.control === 'param' ? { alias: body.alias, value: body.value } : {}),
          ...(body.control === 'monitor' ? { midi: body.midi ?? null, audio: body.audio ?? [] } : {}),
          ...(body.control === 'laneMute' ? { source: body.source, muted: body.muted } : {}),
        });
        writeJson(response, 202, { ok: true, accepted: body.control, result });
      } catch (error) {
        writeJson(response, error?.code ? 422 : statusForBodyError(error), httpError(error, {
          defaultCode: 'invalid_json',
          defaultMessage: 'Control request failed',
          defaultDetails: {},
        }));
      }
      return;
    }
    if (request.method === 'POST' && request.url === '/shutdown') {
      writeJson(response, 202, { ok: true, stopping: true });
      response.once('finish', () => {
        setTimeout(() => {
          void Promise.resolve()
            .then(onShutdown)
            .catch(() => logger('runtime shutdown callback failed'));
        }, 50);
      });
      return;
    }
    if (extraRequest && await extraRequest(request, response, { readJsonBody, writeJson })) return;
    writeJson(response, 404, { error: 'not_found' });
  };

  const server = http.createServer((request, response) => {
    void handleRequest(request, response).catch(() => {
      if (!response.headersSent) writeJson(response, 500, { error: 'internal_error' });
      else response.destroy();
    });
  });

  server.on('upgrade', (request, socket, head) => {
    const protocols = parseProtocols(request.headers['sec-websocket-protocol']);
    const upgradeAuthorized = protocols.includes('arranger-v1')
      && (
        protocols.includes(`auth.${token}`)
        || requestCookieToken(request) === token
        || requestHasPredecessorCookie(request)
      );
    if (request.url !== '/events' || !requestIsLocal(request) || !upgradeAuthorized) {
      logger('rejected WebSocket upgrade');
      socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    websocketServer.handleUpgrade(request, socket, head, (websocket) => {
      websocketServer.emit('connection', websocket, request);
    });
  });

  websocketServer.on('connection', (websocket) => {
    webSockets.add(websocket);
    websocket.once('close', () => webSockets.delete(websocket));
    websocket.send(JSON.stringify({ type: 'ready', build: SERVER_BUILD }));
  });

  await new Promise((resolve, reject) => {
    const onError = (error) => {
      server.off('listening', onListening);
      reject(error);
    };
    const onListening = () => {
      server.off('error', onError);
      resolve();
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen({ host: '127.0.0.1', port, exclusive: true });
  });

  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('unexpected loopback address');
  expectedHost = `127.0.0.1:${address.port}`;
  expectedOrigin = `http://${expectedHost}`;
  logger(`loopback server listening on ${expectedHost}`);

  let closed = false;
  return {
    // Test/diagnostic helper: sever every live /events socket without
    // touching the HTTP server, so clients exercise reconnect.
    dropEventSockets() {
      for (const websocket of webSockets) websocket.terminate();
      webSockets.clear();
    },
    build: SERVER_BUILD,
    host: '127.0.0.1',
    origin: expectedOrigin,
    bootstrapUrl: `${expectedOrigin}/#token=${token}`,
    editorBootstrapUrl: `${expectedOrigin}/editor/#token=${token}`,
    port: address.port,
    token,
    publish,
    // High-rate transport samples are intentionally outside the durable HUD
    // journal. They drive display time, not semantic performance history.
    publishTransient: publish,
    async close() {
      if (closed) return;
      closed = true;
      for (const websocket of webSockets) websocket.close(1001, 'server shutdown');
      await new Promise((resolve, reject) => {
        websocketServer.close(() => {
          // V1d: shutdown is bounded by us, never by the peer. Node's
          // `server.close()` resolves only once every connection has ended,
          // and a socket that has never carried a request does not count as
          // idle — `closeIdleConnections()` does not reach one. Chromium
          // opens exactly that when it preconnects to a new origin, so a
          // browser could hold this open indefinitely: on 2026-09-06 it
          // stalled the editor suite's `afterEach` past the 20 s test timeout
          // three times, each time on whichever spec had just restarted the
          // fake server on a fresh port. Flush what is genuinely in flight,
          // then take down whatever the peer is still holding.
          server.closeIdleConnections();
          const forceClose = setTimeout(
            () => server.closeAllConnections(),
            SHUTDOWN_FLUSH_MS,
          );
          server.close((error) => {
            clearTimeout(forceClose);
            return error ? reject(error) : resolve();
          });
        });
      });
    },
  };
}
