import assert from 'node:assert/strict';
import { mkdtemp, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  BRIDGE_BUILD,
  PLATFORM_PLAN_BYTES,
  PROBE_PLAN,
  provePersistedPlan,
  removeStaleRuntimeHandoff,
  runShellRuntimeProbe,
  SERVER_BUILD,
  SHELL_BUILD,
  shutdownShellRuntime,
} from '../harness/live/shell-runtime.mjs';
import { startLoopbackServer, writeSessionHandoff } from '../device/src/server.mjs';

async function startFakeRuntime(handoffFile, onShutdown) {
  const runtimeState = {
    shellBuild: SHELL_BUILD,
    serverBuild: SERVER_BUILD,
    bridge: { status: 'ready', values: [BRIDGE_BUILD, 'tempo', 120] },
    planBlob: [],
  };
  let plan = null;
  const server = await startLoopbackServer({
    port: 0,
    getState: () => runtimeState,
    getPlan: () => plan,
    onPlanSet: async (next) => {
      plan = next;
      runtimeState.planBlob = [...Buffer.from(JSON.stringify(next), 'utf8')];
      if (next.name === PROBE_PLAN.name) runtimeState.planBlob = [...PLATFORM_PLAN_BYTES];
      return next;
    },
    onControl: async (control) => {
      const error = new Error(`${control} is available only while a Song is running`);
      error.code = 'control.not_running';
      throw error;
    },
    onShutdown,
  });
  await writeSessionHandoff(handoffFile, {
    schemaVersion: 1,
    build: server.build,
    shellBuild: SHELL_BUILD,
    host: server.host,
    origin: server.origin,
    port: server.port,
    token: server.token,
  });
  return server;
}

test('redacted shell runtime probe proves the production API and plan bytes', async (context) => {
  const directory = await mkdtemp(path.join(tmpdir(), 'arranger-shell-runtime-'));
  const handoffFile = path.join(directory, 'server.json');
  const server = await startFakeRuntime(handoffFile, async () => {});
  context.after(() => server.close());

  const summary = await runShellRuntimeProbe({ handoffFile, timeoutMs: 2_000 });
  assert.equal(summary.ok, true);
  assert.equal(summary.bridgeBuild, BRIDGE_BUILD);
  assert.equal(summary.rejectedMissingAuthorization, true);
  assert.equal(summary.rejectedWrongAuthorization, true);
  assert.equal(summary.rejectedWrongOrigin, true);
  assert.equal(summary.rejectedIdleControl, true);
  assert.equal(summary.productionCommandAbsent, true);
  assert.doesNotMatch(JSON.stringify(summary), new RegExp(server.token, 'u'));
  assert.equal((await stat(handoffFile)).mode & 0o777, 0o600);

  const persistence = await provePersistedPlan({ handoffFile, timeoutMs: 2_000 });
  assert.equal(persistence.persistedPlanBytes, PLATFORM_PLAN_BYTES.length);
  assert.doesNotMatch(JSON.stringify(persistence), new RegExp(server.token, 'u'));
});

test('stale handoff removal refuses links and removes only a private regular file', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'arranger-shell-stale-'));
  const handoffFile = path.join(directory, 'server.json');
  await writeSessionHandoff(handoffFile, { stale: true });
  await removeStaleRuntimeHandoff(handoffFile);
  await assert.rejects(stat(handoffFile), { code: 'ENOENT' });
});

test('authenticated shell shutdown closes the server and removes the handoff', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'arranger-shell-shutdown-'));
  const handoffFile = path.join(directory, 'server.json');
  let server;
  server = await startFakeRuntime(handoffFile, async () => server.close());
  const summary = await shutdownShellRuntime({ handoffFile, timeoutMs: 2_000 });
  assert.equal(summary.stopped, true);
  assert.doesNotMatch(JSON.stringify(summary), new RegExp(server.token, 'u'));
  await assert.rejects(stat(handoffFile), { code: 'ENOENT' });
});
