import { lstat, readFile, unlink } from 'node:fs/promises';
import http from 'node:http';
import { homedir } from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { WebSocket } from 'ws';
import {
  BRIDGE_BUILD,
  SERVER_BUILD,
  SHELL_BUILD,
} from '../../device/src/builds.js';
import { serializePlan } from '../../core/model/normalize.js';

export { BRIDGE_BUILD, SERVER_BUILD, SHELL_BUILD };
export const RUNTIME_HANDOFF = path.join(homedir(), 'arranger-harness', 'server.json');
export const PROBE_PLAN = {
  schemaVersion: 1,
  name: 'M7 Shell Probe',
  warningBars: 2,
  songs: [{
    id: 'probe',
    name: 'Probe',
    bpm: 120,
    timeSig: { num: 4, den: 4 },
    sources: [],
    assets: [],
    parts: [{ id: 'part', name: 'Part', bars: 1, actions: [] }],
    arrangement: [{ partId: 'part', repeats: 1 }],
    transition: { mode: 'wait' },
  }],
};
export const PLATFORM_PLAN_BYTES = [...Buffer.from(serializePlan(PROBE_PLAN), 'utf8')];

const TOKEN_PATTERN = /^[a-f0-9]{64}$/u;
const POLL_MS = 100;

function delay(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

function validateHandoff(record, metadata, notBeforeUnixMs, {
  serverBuild = SERVER_BUILD,
  shellBuild = SHELL_BUILD,
} = {}) {
  if (!metadata.isFile() || metadata.isSymbolicLink()) {
    throw new Error('runtime handoff is not a private regular file');
  }
  if ((metadata.mode & 0o777) !== 0o600) throw new Error('runtime handoff mode is not 0600');
  if (metadata.mtimeMs < notBeforeUnixMs) throw new Error('runtime handoff is stale');
  if (record?.schemaVersion !== 1) throw new Error('runtime handoff schema is not version 1');
  if (record.build !== serverBuild) throw new Error('runtime server build does not match');
  if (record.shellBuild !== shellBuild) throw new Error('runtime shell build does not match');
  if (record.host !== '127.0.0.1') throw new Error('runtime host is not loopback');
  if (!Number.isInteger(record.port) || record.port < 1 || record.port > 65_535) {
    throw new Error('runtime port is invalid');
  }
  const expectedOrigin = `http://127.0.0.1:${record.port}`;
  if (record.origin !== expectedOrigin) throw new Error('runtime origin does not match');
  if (!TOKEN_PATTERN.test(String(record.token ?? ''))) throw new Error('runtime token is invalid');
  return record;
}

export async function readValidatedHandoff(file, notBeforeUnixMs = 0, expectedBuilds) {
  const [contents, metadata] = await Promise.all([readFile(file, 'utf8'), lstat(file)]);
  return validateHandoff(JSON.parse(contents), metadata, notBeforeUnixMs, expectedBuilds);
}

export async function removeStaleRuntimeHandoff(file = RUNTIME_HANDOFF) {
  try {
    const metadata = await lstat(file);
    if (!metadata.isFile() || metadata.isSymbolicLink()) {
      throw new Error('BLOCKED: runtime handoff target is not a regular file');
    }
    if ((metadata.mode & 0o777) !== 0o600) {
      throw new Error('BLOCKED: runtime handoff target mode is not 0600');
    }
    await unlink(file);
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
  }
}

export async function waitForRuntimeHandoff({
  file = RUNTIME_HANDOFF,
  notBeforeUnixMs = 0,
  timeoutMs = 30_000,
} = {}) {
  const deadline = Date.now() + timeoutMs;
  let lastReason = 'runtime handoff is missing';
  while (Date.now() < deadline) {
    try {
      return await readValidatedHandoff(file, notBeforeUnixMs);
    } catch (error) {
      if (error?.code !== 'ENOENT') lastReason = error.message;
    }
    await delay(POLL_MS);
  }
  throw new Error(`BLOCKED: ${lastReason}`);
}

export function requestRuntime(record, {
  method = 'GET',
  route,
  body,
  authorize = true,
  token = record.token,
  origin = record.origin,
  timeoutMs = 5_000,
} = {}) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
    const headers = {
      accept: 'application/json',
      host: `${record.host}:${record.port}`,
      origin,
    };
    if (authorize) headers.authorization = `Bearer ${token}`;
    if (payload) {
      headers['content-length'] = String(payload.length);
      headers['content-type'] = 'application/json; charset=utf-8';
    }
    const request = http.request({
      host: record.host,
      port: record.port,
      method,
      path: route,
      headers,
      timeout: timeoutMs,
    }, (response) => {
      const chunks = [];
      response.on('data', (chunk) => chunks.push(chunk));
      response.once('end', () => {
        try {
          resolve({
            status: response.statusCode,
            body: JSON.parse(Buffer.concat(chunks).toString('utf8')),
          });
        } catch {
          reject(new Error('runtime returned invalid JSON'));
        }
      });
    });
    request.once('timeout', () => request.destroy(new Error(
      `runtime request timed out: ${method} ${route ?? '/'}`,
    )));
    request.once('error', reject);
    if (payload) request.write(payload);
    request.end();
  });
}

function proveWebSocket(record) {
  return new Promise((resolve, reject) => {
    const websocket = new WebSocket(
      `ws://${record.host}:${record.port}/events`,
      ['arranger-v1', `auth.${record.token}`],
      { handshakeTimeout: 5_000, origin: record.origin },
    );
    const timeout = setTimeout(() => {
      websocket.terminate();
      reject(new Error('runtime WebSocket timed out'));
    }, 5_000);
    websocket.once('error', (error) => {
      clearTimeout(timeout);
      reject(new Error(`runtime WebSocket failed: ${error.message}`));
    });
    websocket.once('message', (data) => {
      try {
        const message = JSON.parse(data.toString('utf8'));
        if (websocket.protocol !== 'arranger-v1' || message.build !== SERVER_BUILD) {
          throw new Error('runtime WebSocket build or protocol does not match');
        }
        websocket.once('close', () => {
          clearTimeout(timeout);
          resolve(message.build);
        });
        websocket.close(1000, 'probe complete');
      } catch (error) {
        clearTimeout(timeout);
        websocket.terminate();
        reject(error);
      }
    });
  });
}

// 2026-10-01 (the maintainer: backups run almost continually, and a Set opened under
// one must still work): a runtime boot under a saturated disk took longer
// than the 30 s the gates and probes allow, and the boot check — not the
// rig — failed them. Every caller's budget is raised to this floor; a
// healthy runtime answers in seconds either way, so the floor costs nothing.
export const RUNTIME_BOOT_BUDGET_MS = 120_000;

export async function waitForHealthyRuntime(record, timeoutMs = 10_000) {
  const deadline = Date.now() + Math.max(timeoutMs, RUNTIME_BOOT_BUDGET_MS);
  let response;
  while (Date.now() < deadline) {
    response = await requestRuntime(record, { route: '/state' });
    if (response.body?.state?.bridge?.status === 'ready') break;
    if (response.body?.state?.bridge?.status === 'error') {
      throw new Error('runtime bridge reported an error');
    }
    await delay(POLL_MS);
  }
  if (response?.status !== 200 || response.body?.ok !== true || response.body?.build !== SERVER_BUILD) {
    throw new Error('runtime state proof failed');
  }
  const state = response.body.state;
  if (state?.shellBuild !== SHELL_BUILD) throw new Error('runtime state shell build does not match');
  if (state?.serverBuild !== SERVER_BUILD) throw new Error('runtime state server build does not match');
  if (state?.bridge?.status !== 'ready') throw new Error('runtime bridge is not ready');
  if (!Array.isArray(state.bridge.values) || state.bridge.values[0] !== BRIDGE_BUILD) {
    throw new Error('runtime bridge build does not match');
  }
  return state;
}

export async function inspectRuntime({
  handoffFile = RUNTIME_HANDOFF,
  notBeforeUnixMs = 0,
  timeoutMs = 10_000,
} = {}) {
  const record = await waitForRuntimeHandoff({
    file: handoffFile,
    notBeforeUnixMs,
    timeoutMs,
  });
  const state = await waitForHealthyRuntime(record, timeoutMs);
  return {
    authorized: true,
    handoffMode: '0600',
    serverBuild: SERVER_BUILD,
    shellBuild: SHELL_BUILD,
    bridgeBuild: state.bridge.values[0],
    port: record.port,
  };
}

export async function runShellRuntimeProbe({
  handoffFile = RUNTIME_HANDOFF,
  notBeforeUnixMs = 0,
  timeoutMs = 30_000,
} = {}) {
  const record = await waitForRuntimeHandoff({
    file: handoffFile,
    notBeforeUnixMs,
    timeoutMs,
  });
  const missingAuthorization = await requestRuntime(record, {
    route: '/state',
    authorize: false,
  });
  if (missingAuthorization.status !== 401) {
    throw new Error('runtime accepted a missing authorization token');
  }
  const wrongAuthorization = await requestRuntime(record, {
    route: '/state',
    token: '0'.repeat(64),
  });
  if (wrongAuthorization.status !== 401) {
    throw new Error('runtime accepted the wrong authorization token');
  }
  const wrongOrigin = await requestRuntime(record, {
    route: '/state',
    origin: 'http://127.0.0.1:1',
  });
  if (wrongOrigin.status !== 403) throw new Error('runtime accepted the wrong origin');

  await waitForHealthyRuntime(record);
  const websocketBuild = await proveWebSocket(record);
  const planSet = await requestRuntime(record, {
    method: 'PUT',
    route: '/plan',
    body: PROBE_PLAN,
  });
  if (planSet.status !== 200 || planSet.body?.ok !== true) {
    throw new Error('runtime plan write failed');
  }
  const planRead = await requestRuntime(record, { route: '/plan' });
  if (planRead.status !== 200 || planRead.body?.plan?.name !== PROBE_PLAN.name) {
    throw new Error('runtime plan read failed');
  }
  const idleControl = await requestRuntime(record, {
    method: 'POST',
    route: '/control',
    body: { control: 'hold' },
  });
  if (idleControl.status !== 422 || idleControl.body?.error !== 'control.not_running') {
    throw new Error(`runtime idle control contract failed: ${JSON.stringify({
      status: idleControl.status,
      body: idleControl.body,
    })}`);
  }
  const productionCommand = await requestRuntime(record, {
    method: 'POST',
    route: '/cmd',
    body: { operation: 'ping' },
  });
  if (productionCommand.status !== 404) {
    throw new Error('production runtime exposed the harness command route');
  }

  return {
    ok: true,
    serverBuild: SERVER_BUILD,
    shellBuild: SHELL_BUILD,
    bridgeBuild: BRIDGE_BUILD,
    websocketBuild,
    planBytes: PLATFORM_PLAN_BYTES.length,
    handoffMode: '0600',
    rejectedMissingAuthorization: true,
    rejectedWrongAuthorization: true,
    rejectedWrongOrigin: true,
    rejectedIdleControl: true,
    productionCommandAbsent: true,
  };
}

export async function provePersistedPlan({
  handoffFile = RUNTIME_HANDOFF,
  notBeforeUnixMs = 0,
  timeoutMs = 30_000,
} = {}) {
  const record = await waitForRuntimeHandoff({
    file: handoffFile,
    notBeforeUnixMs,
    timeoutMs,
  });
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const state = await waitForHealthyRuntime(record);
    if (
      Array.isArray(state.planBlob)
      && Buffer.from(state.planBlob).equals(Buffer.from(PLATFORM_PLAN_BYTES))
    ) {
      return {
        ok: true,
        serverBuild: SERVER_BUILD,
        shellBuild: SHELL_BUILD,
        bridgeBuild: BRIDGE_BUILD,
        persistedPlanBytes: PLATFORM_PLAN_BYTES.length,
      };
    }
    await delay(POLL_MS);
  }
  throw new Error('persisted plan bytes did not restore byte-identically');
}

async function waitForServerClosure(record, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      await requestRuntime(record, { route: '/health' });
    } catch (error) {
      if (['ECONNREFUSED', 'ECONNRESET', 'EPIPE'].includes(error?.code)) {
        return { stopped: true };
      }
      throw error;
    }
    await delay(POLL_MS);
  }
  throw new Error('runtime server remained reachable after device shutdown');
}

export async function waitForRuntimeShutdown({
  handoffFile = RUNTIME_HANDOFF,
  timeoutMs = 10_000,
} = {}) {
  const record = await readValidatedHandoff(handoffFile);
  return waitForServerClosure(record, timeoutMs);
}

export async function shutdownShellRuntime({
  handoffFile = RUNTIME_HANDOFF,
  timeoutMs = 10_000,
  expectedServerBuild = SERVER_BUILD,
  expectedShellBuild = SHELL_BUILD,
  expectedBridgeBuild = BRIDGE_BUILD,
} = {}) {
  const record = await readValidatedHandoff(handoffFile, 0, {
    serverBuild: expectedServerBuild,
    shellBuild: expectedShellBuild,
  });
  const response = await requestRuntime(record, {
    method: 'POST',
    route: '/shutdown',
  });
  if (response.status !== 202 || response.body?.ok !== true || response.body?.stopping !== true) {
    throw new Error('runtime rejected authenticated shutdown');
  }
  await waitForServerClosure(record, timeoutMs);
  await delay(500);
  await removeStaleRuntimeHandoff(handoffFile);
  return {
    stopped: true,
    serverBuild: expectedServerBuild,
    shellBuild: expectedShellBuild,
    bridgeBuild: expectedBridgeBuild,
  };
}

export async function shutdownLegacyM0ARuntime({
  handoffFile = RUNTIME_HANDOFF,
  timeoutMs = 10_000,
} = {}) {
  const [contents, metadata] = await Promise.all([
    readFile(handoffFile, 'utf8'),
    lstat(handoffFile),
  ]);
  const record = JSON.parse(contents);
  if (
    !metadata.isFile()
    || metadata.isSymbolicLink()
    || (metadata.mode & 0o777) !== 0o600
    || record?.build !== 'm0a-server-2'
    || record?.shellBuild !== 'm0a-shell-8'
    || record?.host !== '127.0.0.1'
    || !TOKEN_PATTERN.test(String(record?.token ?? ''))
    || record?.origin !== `http://127.0.0.1:${record?.port}`
  ) {
    throw new Error('BLOCKED: legacy runtime handoff did not match the frozen M0A shell');
  }
  const response = await requestRuntime(record, {
    method: 'POST',
    route: '/m0a/shutdown',
  });
  if (response.status !== 202 || response.body?.stopping !== true) {
    throw new Error('legacy runtime rejected authenticated shutdown');
  }
  await waitForServerClosure(record, timeoutMs);
  await delay(500);
  await removeStaleRuntimeHandoff(handoffFile);
  return { stopped: true, serverBuild: record.build, shellBuild: record.shellBuild };
}

if (process.argv[1] === new URL(import.meta.url).pathname) {
  try {
    const notBeforeUnixMs = Number(process.argv[2] ?? 0);
    const result = await runShellRuntimeProbe({ notBeforeUnixMs });
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 2;
  }
}
