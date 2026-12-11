import { execFile } from 'node:child_process';
import { mkdir, open } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { WebSocket } from 'ws';

const execFileAsync = promisify(execFile);
const PROCESS_PATTERNS = Object.freeze({
  live: '/Ableton Live 12 Suite.app/Contents/MacOS/Live',
  max: '/Ableton Live 12 Suite.app/Contents/App-Resources/Max/Max.app/Contents/MacOS/Max',
  nodeForMax: '/Node for Max/source/bin/osx/node',
});

function rounded(value, digits = 3) {
  const multiplier = 10 ** digits;
  return Math.round(value * multiplier) / multiplier;
}

export function percentile(values, fraction) {
  if (!Array.isArray(values) || values.length === 0) return 0;
  if (!(Number.isFinite(fraction) && fraction >= 0 && fraction <= 1)) {
    throw new TypeError('percentile fraction must be between zero and one');
  }
  const sorted = values.toSorted((left, right) => left - right);
  const index = Math.max(0, Math.ceil(fraction * sorted.length) - 1);
  return sorted[index];
}

export function summarizeValues(values) {
  const finite = values.filter(Number.isFinite);
  return {
    count: finite.length,
    p50: rounded(percentile(finite, 0.5)),
    p95: rounded(percentile(finite, 0.95)),
    max: rounded(finite.length ? Math.max(...finite) : 0),
  };
}

function addBucket(buckets, value, count = 1) {
  if (!(Number.isFinite(value) && Number.isInteger(count) && count > 0)) return;
  buckets.set(value, (buckets.get(value) ?? 0) + count);
}

function summarizeDecisionMetrics(songs) {
  const buckets = new Map();
  let max = 0;
  for (const song of songs) {
    const metrics = song.decisionMetrics;
    if (metrics && Number.isFinite(metrics.binWidthMs) && Array.isArray(metrics.bins)) {
      metrics.bins.forEach((count, index) => {
        addBucket(buckets, (index + 1) * metrics.binWidthMs, count);
      });
      addBucket(buckets, metrics.maxMs, metrics.overflow);
      if (Number.isFinite(metrics.maxMs)) max = Math.max(max, metrics.maxMs);
      continue;
    }
    for (const duration of song.decisionDurationsMs ?? []) {
      if (!Number.isFinite(duration)) continue;
      addBucket(buckets, duration);
      max = Math.max(max, duration);
    }
  }
  const ordered = [...buckets.entries()].sort(([left], [right]) => left - right);
  const count = ordered.reduce((total, [, occurrences]) => total + occurrences, 0);
  const atPercentile = (fraction) => {
    if (count === 0) return 0;
    const target = Math.max(1, Math.ceil(fraction * count));
    let observed = 0;
    for (const [value, occurrences] of ordered) {
      observed += occurrences;
      if (observed >= target) return value;
    }
    return max;
  };
  return {
    count,
    p50: rounded(atPercentile(0.5)),
    p95: rounded(atPercentile(0.95)),
    max: rounded(max),
  };
}

export function summarizeSchedulerMetrics(metrics) {
  const songs = Array.isArray(metrics?.songs) ? metrics.songs : [];
  const errors = songs.flatMap(({ songId, errors = [] }) => (
    errors.map((error) => ({ songId, ...error }))
  ));
  return {
    decisionsMs: summarizeDecisionMetrics(songs),
    dispatchedEvents: songs.reduce((total, song) => total + (song.dispatchedCount ?? 0), 0),
    missedBarEvents: errors.filter(({ code }) => code === 'scheduler.missed_lookahead').length,
    errors,
  };
}

function parseProcessLine(line) {
  const match = line.match(/^\s*(\d+)\s+([\d.]+)\s+(\d+)\s+(.+)$/u);
  if (!match) return null;
  return {
    pid: Number(match[1]),
    cpuPercent: Number(match[2]),
    rssKb: Number(match[3]),
    command: match[4],
  };
}

export function parseProcessSnapshot(output) {
  const rows = String(output).split('\n').map(parseProcessLine).filter(Boolean);
  return Object.fromEntries(Object.entries(PROCESS_PATTERNS).map(([label, pattern]) => {
    const matching = rows.filter(({ command }) => command.includes(pattern));
    return [label, {
      processes: matching.length,
      cpuPercent: matching.reduce((total, row) => total + row.cpuPercent, 0),
      rssMb: matching.reduce((total, row) => total + row.rssKb, 0) / 1_024,
    }];
  }));
}

async function sampleProcesses() {
  const { stdout } = await execFileAsync('/bin/ps', ['-axo', 'pid=,pcpu=,rss=,command='], {
    encoding: 'utf8',
    maxBuffer: 8 * 1024 * 1024,
  });
  return { observedAtUnixMs: Date.now(), ...parseProcessSnapshot(stdout) };
}

export function startProcessSampler({ intervalMs = 500 } = {}) {
  if (!Number.isInteger(intervalMs) || intervalMs < 100) {
    throw new TypeError('process sampling interval must be an integer of at least 100 ms');
  }
  const samples = [];
  let busy = false;
  let stopped = false;
  const sample = async () => {
    if (busy || stopped) return;
    busy = true;
    try {
      samples.push(await sampleProcesses());
    } finally {
      busy = false;
    }
  };
  void sample();
  const timer = setInterval(() => void sample(), intervalMs);
  timer.unref?.();
  return {
    async stop() {
      stopped = true;
      clearInterval(timer);
      while (busy) await new Promise((resolve) => setTimeout(resolve, 10));
      return [...samples];
    },
  };
}

export function summarizeProcessSamples(samples) {
  const summary = { intervalSamples: samples.length };
  for (const label of Object.keys(PROCESS_PATTERNS)) {
    summary[label] = {
      cpuPercent: summarizeValues(samples.map((sample) => sample[label]?.cpuPercent ?? 0)),
      rssMb: summarizeValues(samples.map((sample) => sample[label]?.rssMb ?? 0)),
      maxProcesses: Math.max(0, ...samples.map((sample) => sample[label]?.processes ?? 0)),
    };
  }
  return summary;
}

export function openHudEventStream(record, { timeoutMs = 5_000 } = {}) {
  const hudEvents = [];
  const frameErrors = [];
  const websocket = new WebSocket(
    `ws://${record.host}:${record.port}/events`,
    ['arranger-v1', `auth.${record.token}`],
    { handshakeTimeout: timeoutMs, origin: record.origin },
  );
  const ready = new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      websocket.terminate();
      reject(new Error('runtime event stream timed out'));
    }, timeoutMs);
    websocket.once('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    websocket.on('message', (data) => {
      let message;
      try {
        message = JSON.parse(data.toString('utf8'));
      } catch (error) {
        frameErrors.push({
          code: 'hud.frame_json',
          message: error?.message ?? 'HUD event frame is not valid JSON',
        });
        return;
      }
      if (message.type === 'ready') {
        clearTimeout(timer);
        resolve(message);
      } else if (Number.isFinite(message.beat)) {
        hudEvents.push(message);
      }
    });
  });
  return {
    ready,
    hudEvents,
    frameErrors,
    async close() {
      if (websocket.readyState === WebSocket.CLOSED) return [...hudEvents];
      await new Promise((resolve) => {
        websocket.once('close', resolve);
        if (websocket.readyState === WebSocket.OPEN) {
          websocket.close(1000, 'hardening proof complete');
        }
      });
      return [...hudEvents];
    },
  };
}

function assertSafeLogValue(value, pathSegments = []) {
  if (Array.isArray(value)) {
    value.forEach((child, index) => assertSafeLogValue(child, [...pathSegments, String(index)]));
    return;
  }
  if (!value || typeof value !== 'object') return;
  for (const [key, child] of Object.entries(value)) {
    if (/token|authorization|secret/iu.test(key)) {
      throw new Error(`rehearsal log contains a forbidden credential field: ${[...pathSegments, key].join('.')}`);
    }
    assertSafeLogValue(child, [...pathSegments, key]);
  }
}

export async function writeRehearsalLog(file, { hudEvents, metrics }) {
  const payload = {
    schemaVersion: 1,
    hudEvents: hudEvents.map((event) => ({ ...event })),
    metrics: structuredClone(metrics),
  };
  assertSafeLogValue(payload);
  await mkdir(path.dirname(file), { recursive: true });
  const handle = await open(file, 'w', 0o600);
  try {
    await handle.truncate(0);
    await handle.writeFile(`${JSON.stringify(payload, null, 2)}\n`, 'utf8');
  } finally {
    await handle.close();
  }
  return payload;
}
