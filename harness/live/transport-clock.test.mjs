import assert from 'node:assert/strict';
import { access } from 'node:fs/promises';
import test from 'node:test';
import { WebSocket } from 'ws';
import { TEST_SET } from './config.mjs';
import { ensureLiveReady, loadArranger, resetHarnessSet } from './live.mjs';
import { liveIsRunning, maxIsRunning } from './process.mjs';
import { quitVerifiedLive } from './quit-live.mjs';
import { RealLiveAdapter } from './real-live-adapter.mjs';
import {
  RUNTIME_HANDOFF,
  removeStaleRuntimeHandoff,
  shutdownShellRuntime,
  waitForHealthyRuntime,
  waitForRuntimeHandoff,
} from './shell-runtime.mjs';
import { stageAuthorized, STAGING_MODES } from './staging.mjs';

const SAMPLE_WINDOW_MS = 4_000;
const MIN_SAMPLES = 40;
const BPM = 120;

function delay(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

function quantile(values, fraction) {
  const sorted = [...values].sort((a, b) => a - b);
  if (!sorted.length) return null;
  return sorted[Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * fraction))];
}

function distribution(values) {
  return {
    count: values.length,
    min: Math.min(...values),
    p50: quantile(values, 0.5),
    p95: quantile(values, 0.95),
    max: Math.max(...values),
  };
}

function openTransportStream(record) {
  const samples = [];
  const websocket = new WebSocket(
    `ws://${record.host}:${record.port}/events`,
    ['arranger-v1', `auth.${record.token}`],
    { handshakeTimeout: 5_000, origin: record.origin },
  );
  const ready = new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error('transport event stream timed out')), 5_000);
    websocket.once('error', (error) => {
      clearTimeout(timeout);
      reject(error);
    });
    websocket.on('message', (data) => {
      const receivedAtBrowserUnixMs = Date.now();
      const message = JSON.parse(String(data));
      if (message.type === 'ready') {
        clearTimeout(timeout);
        resolve(message);
      } else if (message.type === 'transportClock') {
        samples.push({ ...message, receivedAtBrowserUnixMs });
      }
    });
  });
  return {
    ready,
    samples,
    async close() {
      if (websocket.readyState === WebSocket.CLOSED) return;
      await new Promise((resolve) => {
        websocket.once('close', resolve);
        if (websocket.readyState === WebSocket.OPEN) websocket.close(1000, 'clock proof complete');
        else websocket.terminate();
      });
    },
  };
}

async function removeRuntimeHandoff() {
  try {
    await access(RUNTIME_HANDOFF);
    try {
      await shutdownShellRuntime();
    } catch (error) {
      if (error?.code !== 'ECONNREFUSED') throw error;
      await removeStaleRuntimeHandoff();
    }
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
  }
}

test('production transport path carries monotonic Max/V8 source timestamps', {
  timeout: 180_000,
}, async (context) => {
  let adapter;
  let observerBuild;
  let primaryError;
  let staging;
  let stream;
  try {
    assert.equal(await liveIsRunning(), false, 'transport-clock proof requires stopped Live');
    assert.equal(await maxIsRunning(), false, 'transport-clock proof requires stopped bundled Max');
    const ready = await ensureLiveReady(TEST_SET);
    observerBuild = ready.heartbeatBuild;
    staging = await stageAuthorized({
      mode: STAGING_MODES.DEVELOPMENT_TEST,
      expectedSetPath: TEST_SET,
    });
    const loadedAt = Date.now();
    await loadArranger(TEST_SET);
    const record = await waitForRuntimeHandoff({ notBeforeUnixMs: loadedAt });
    await waitForHealthyRuntime(record, 60_000);
    stream = openTransportStream(record);
    await stream.ready;
    adapter = new RealLiveAdapter(record);
    await adapter.stop();
    await adapter.setTempo(BPM);
    await adapter.setSongTime(0);
    const firstIndex = stream.samples.length;
    await adapter.play();
    await delay(SAMPLE_WINDOW_MS);
    const finalIndex = stream.samples.length;
    await adapter.stop();

    const samples = stream.samples.slice(firstIndex, finalIndex);
    assert.ok(samples.length >= MIN_SAMPLES, `expected at least ${MIN_SAMPLES} samples, saw ${samples.length}`);
    for (const sample of samples) {
      assert.equal(Number.isFinite(sample.beat), true, 'missing transport beat');
      assert.equal(Number.isFinite(sample.observedAtUnixMs), true, 'missing Max/V8 source timestamp');
      assert.equal(Number.isFinite(sample.receivedAtUnixMs), true, 'missing Node receipt timestamp');
      assert.ok(sample.receivedAtUnixMs >= sample.observedAtUnixMs, 'Node receipt precedes source timestamp');
      assert.ok(
        sample.receivedAtBrowserUnixMs >= sample.receivedAtUnixMs,
        'websocket receipt precedes Node receipt timestamp',
      );
    }
    for (let index = 1; index < samples.length; index += 1) {
      // S10 real-Live measurement: plugsync can publish more than once within
      // Date.now()'s millisecond resolution, so equal source stamps are valid;
      // only a backward stamp is non-monotonic.
      assert.ok(
        samples[index].observedAtUnixMs >= samples[index - 1].observedAtUnixMs,
        'Max/V8 source timestamps must be monotonic',
      );
    }
    assert.ok(
      samples.at(-1).observedAtUnixMs > samples[0].observedAtUnixMs,
      'Max/V8 source time did not advance across the measurement window',
    );

    const cadenceMs = samples.slice(1).map((sample, index) => (
      sample.observedAtUnixMs - samples[index].observedAtUnixMs
    ));
    const maxToNodeMs = samples.map((sample) => sample.receivedAtUnixMs - sample.observedAtUnixMs);
    const browserReceiptAgeMs = samples.map((sample) => (
      sample.receivedAtBrowserUnixMs - sample.observedAtUnixMs
    ));
    const residualBeats = samples.slice(1).map((sample, index) => {
      const previous = samples[index];
      const expected = (sample.observedAtUnixMs - previous.observedAtUnixMs) * BPM / 60_000;
      return Math.abs((sample.beat - previous.beat) - expected);
    });
    const sourceRegressionBeats = samples.slice(1).map((sample, index) => (
      Math.max(0, samples[index].beat - sample.beat)
    ));
    context.diagnostic(JSON.stringify({
      sampleWindowMs: SAMPLE_WINDOW_MS,
      bpm: BPM,
      cadenceMs: distribution(cadenceMs),
      maxToNodeMs: distribution(maxToNodeMs),
      browserReceiptAgeMs: distribution(browserReceiptAgeMs),
      residualBeats: distribution(residualBeats),
      sourceRegressionBeats: distribution(sourceRegressionBeats),
    }));
  } catch (error) {
    primaryError = error;
    throw error;
  } finally {
    try {
      await adapter?.stop().catch(() => {});
      await stream?.close().catch(() => {});
      await removeRuntimeHandoff();
      if (await liveIsRunning()) await resetHarnessSet(TEST_SET);
      await staging?.restoreProduction();
      if (await liveIsRunning() && observerBuild) {
        await quitVerifiedLive({ expectedLoadedBuild: observerBuild, expectedSetPath: TEST_SET });
      }
    } catch (cleanupError) {
      if (!primaryError) throw cleanupError;
      context.diagnostic(`cleanup after primary failure: ${cleanupError.message}`);
    }
  }
});
