import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { WebSocketServer } from 'ws';
import {
  openHudEventStream,
  parseProcessSnapshot,
  percentile,
  summarizeProcessSamples,
  summarizeSchedulerMetrics,
  writeRehearsalLog,
} from '../harness/live/metrics.mjs';

test('HUD metrics survive a malformed frame and a peer close race', async (context) => {
  const server = new WebSocketServer({ port: 0 });
  context.after(() => server.close());
  await once(server, 'listening');
  server.on('connection', (socket) => {
    socket.send('{"type":"truncated"');
    socket.send(JSON.stringify({ type: 'ready', build: 'test' }));
    socket.send(JSON.stringify({ type: 'position', beat: 4, partBar: 1 }));
    socket.close(1000, 'fixture complete');
  });
  const address = server.address();
  const stream = openHudEventStream({
    host: '127.0.0.1',
    port: address.port,
    token: 'a'.repeat(64),
    origin: `http://127.0.0.1:${address.port}`,
  });
  assert.equal((await stream.ready).type, 'ready');
  const events = await stream.close();
  assert.deepEqual(events, [{ type: 'position', beat: 4, partBar: 1 }]);
  assert.equal(stream.frameErrors.length, 1);
  assert.match(stream.frameErrors[0].message, /JSON/u);
});

test('hardening metrics summarize scheduler and process samples without command lines', () => {
  assert.equal(percentile([5, 1, 4, 2, 3], 0.95), 5);
  const process = parseProcessSnapshot(`
  101 12.5 204800 /Applications/Ableton Live 12 Suite.app/Contents/MacOS/Live
  102 3.5 102400 /Applications/Ableton Live 12 Suite.app/Contents/App-Resources/Max/Max.app/Contents/MacOS/Max
  103 1.0 51200 /Node for Max/source/bin/osx/node runtime.mjs
`);
  assert.deepEqual(process.live, { processes: 1, cpuPercent: 12.5, rssMb: 200 });
  const resources = summarizeProcessSamples([{ observedAtUnixMs: 1, ...process }]);
  assert.equal(resources.live.cpuPercent.p95, 12.5);
  assert.equal('command' in resources.live, false);

  const scheduler = summarizeSchedulerMetrics({ songs: [{
    songId: 'one',
    decisionMetrics: {
      count: 3,
      binWidthMs: 0.01,
      bins: [...Array(49).fill(0), 1, ...Array(49).fill(0), 1, ...Array(49).fill(0), 1],
      overflow: 0,
      maxMs: 1.5,
    },
    dispatchedCount: 3,
    errors: [],
  }] });
  assert.equal(scheduler.decisionsMs.p95, 1.5);
  assert.equal(scheduler.missedBarEvents, 0);
  assert.equal(scheduler.dispatchedEvents, 3);

  const legacy = summarizeSchedulerMetrics({ songs: [{
    decisionDurationsMs: [0.5, 1, 1.5],
  }] });
  assert.equal(legacy.decisionsMs.p95, 1.5);
});

test('rehearsal logs contain only HUD events and credential-free metrics', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'arranger-metrics-'));
  const file = path.join(directory, 'rehearsal.json');
  await writeRehearsalLog(file, {
    hudEvents: [{ type: 'showState', beat: 4, state: 'Running' }],
    metrics: { scheduler: { missedBarEvents: 0 } },
  });
  const log = JSON.parse(await readFile(file, 'utf8'));
  assert.deepEqual(Object.keys(log), ['schemaVersion', 'hudEvents', 'metrics']);
  await assert.rejects(writeRehearsalLog(file, {
    hudEvents: [],
    metrics: { token: 'do-not-write' },
  }), /forbidden credential field/u);
});
