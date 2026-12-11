#!/usr/bin/env node
// The cycles meter (Series CY1, 2026-09-22). One HUD journal session in, the
// bridge's occupancy out: calls and busy time by method, the take tracer's
// share against everything else in 10 s windows by performance state, the
// lane reads by reason and bar, what each operation cost between its
// `before`/`after` lane reads, and each transport-tick gap beside the slow
// call nearest it. The capacity review that started Series CY found the
// tracer holding the bridge 3x over while the maintainer played, from two scratch
// scripts; this is them as one tool, so every milestone after it is measured
// the same way.
//
//   node tools/journal-cycles.mjs <journal directory> [session prefix]
//
// Without a session prefix the newest session in the directory is read.
//
// `adapterCall` lines are journaled with traces on or off (CY1 review), so
// the bridge tables read any session; lane reads and the tracer share need
// ARRANGER_TAKE_TRACES=on. The bar length for the same-bar count is the
// `barBeats` of the last `songMap` frame seen (the payload shape is guessed:
// `payload.songMap.barBeats`, then `payload.barBeats`), else 4.

import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { pathToFileURL } from 'node:url';

const SESSION_PATTERN = /^(?<session>.+?)(?:\.rolled|\.part-\d+)?\.jsonl$/u;
const WINDOW_MS = 10_000;
// A getSlots/getClipNotes sent inside a lane read is the tracer's; the
// others belong to whoever asked. Launch diagnostics and meters are only
// ever the tracer's.
const TRACER_READS = new Set(['getSlots', 'getClipNotes']);
const TRACER_ONLY = new Set(['getLaunchDiagnostics', 'getTrackMeters']);
const ATTRIBUTION_SLACK_MS = 5;
const OPERATION_PREFIX = /^(?<edge>before|after) (?<label>.+)$/u;

export function sessionFiles(directory, session = null) {
  const names = readdirSync(directory).filter((name) => name.endsWith('.jsonl'));
  const chosen = session
    ?? [...new Set(names.map((name) => SESSION_PATTERN.exec(name)?.groups?.session).filter(Boolean))].sort().at(-1);
  if (!chosen) return [];
  // Segments in order: part-NNN (or the old `.rolled`) first, the live file last.
  const order = (name) => (name === `${chosen}.jsonl` ? Number.MAX_SAFE_INTEGER : Number(/part-(\d+)/u.exec(name)?.[1] ?? 0));
  return names
    .filter((name) => SESSION_PATTERN.exec(name)?.groups?.session === chosen)
    .sort((a, b) => order(a) - order(b))
    .map((name) => path.join(directory, name));
}

export const quantile = (values, p) => {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))];
};

// Collects what the report needs from a stream of journal lines; a session
// of 65 MiB is fed part by part, never as one string.
export function createCollector() {
  const state = {
    lines: 0, bytes: 0, unparsed: 0, firstMs: Infinity, lastMs: -Infinity,
    types: new Map(), calls: [], laneReads: [], states: [], slow: [], gaps: [],
  };
  const add = (line) => {
    if (!line) return;
    state.lines += 1;
    state.bytes += Buffer.byteLength(line);
    let row;
    try {
      row = JSON.parse(line);
    } catch {
      state.unparsed += 1;
      return;
    }
    const type = row?.type ?? '?';
    const kind = state.types.get(type) ?? { n: 0, bytes: 0 };
    kind.n += 1;
    kind.bytes += Buffer.byteLength(line);
    state.types.set(type, kind);
    const wallMs = Number(row.wallMs);
    if (!Number.isFinite(wallMs)) return;
    state.firstMs = Math.min(state.firstMs, wallMs);
    state.lastMs = Math.max(state.lastMs, wallMs);
    const payload = row.payload ?? {};
    if (type === 'adapterCall') {
      state.calls.push({ wallMs, method: String(payload.method), ms: Number(payload.ms) || 0, ok: payload.ok !== false, tracer: false });
    } else if (type === 'laneState') {
      const readMs = Number(payload.readMs) || 0;
      state.laneReads.push({
        wallMs, startMs: wallMs - readMs, readMs, reason: String(payload.reason), beat: row.beat, barBeats: state.barBeats ?? 4,
      });
    } else if (type === 'hudState') {
      const performanceState = payload.state?.performanceState;
      if (performanceState) state.states.push([wallMs, performanceState]);
    } else if (type === 'songMap') {
      const barBeats = Number(payload.songMap?.barBeats ?? payload.barBeats);
      if (barBeats > 0) state.barBeats = barBeats;
    } else if (type === 'adapterSlowCall') {
      state.slow.push({ wallMs, beat: row.beat, method: payload.method, ms: Number(payload.ms) || 0, ok: payload.ok !== false });
    } else if (type === 'transportTickGap') {
      state.gaps.push({ wallMs, fromBeat: payload.fromBeat, ms: Number(payload.ms) || 0 });
    }
  };
  return { add, finish: () => summarize(state) };
}

export function analyzeJournal(lines) {
  const collector = createCollector();
  for (const line of lines) collector.add(line);
  return collector.finish();
}

export function readSession(directory, session = null) {
  const files = sessionFiles(directory, session);
  const collector = createCollector();
  for (const file of files) {
    for (const line of readFileSync(file, 'utf8').split('\n')) collector.add(line);
  }
  return { ...collector.finish(), files: files.length, session: session ?? SESSION_PATTERN.exec(path.basename(files.at(-1) ?? ''))?.groups?.session ?? null };
}

function summarize(state) {
  const byWall = (a, b) => a.wallMs - b.wallMs;
  const calls = state.calls.sort(byWall);
  const laneReads = state.laneReads.sort(byWall);
  const states = state.states.sort((a, b) => a[0] - b[0]);
  const wallMs = Number.isFinite(state.firstMs) ? state.lastMs - state.firstMs : 0;

  // Tracer attribution: lane read windows sorted by start, walked once.
  const windows = laneReads.map(({ startMs, wallMs: endMs }) => [startMs, endMs]).sort((a, b) => a[0] - b[0]);
  let cursor = 0;
  let longest = 0;
  for (const [start, end] of windows) longest = Math.max(longest, end - start);
  for (const call of calls) {
    if (TRACER_ONLY.has(call.method)) {
      call.tracer = true;
      continue;
    }
    if (!TRACER_READS.has(call.method)) continue;
    while (cursor < windows.length && windows[cursor][0] < call.wallMs - longest - ATTRIBUTION_SLACK_MS) cursor += 1;
    for (let index = cursor; index < windows.length && windows[index][0] <= call.wallMs + ATTRIBUTION_SLACK_MS; index += 1) {
      if (call.wallMs >= windows[index][0] - ATTRIBUTION_SLACK_MS && call.wallMs <= windows[index][1] + ATTRIBUTION_SLACK_MS) {
        call.tracer = true;
        break;
      }
    }
  }

  const methodRows = new Map();
  for (const call of calls) {
    const row = methodRows.get(call.method) ?? { method: call.method, ms: [], fail: 0 };
    row.ms.push(call.ms);
    if (!call.ok) row.fail += 1;
    methodRows.set(call.method, row);
  }
  const methods = [...methodRows.values()].map(({ method, ms, fail }) => ({
    method,
    n: ms.length,
    busyMs: ms.reduce((sum, value) => sum + value, 0),
    p50: quantile(ms, 0.5),
    p95: quantile(ms, 0.95),
    max: ms.reduce((top, value) => Math.max(top, value), -Infinity),
    fail,
  })).sort((a, b) => b.busyMs - a.busyMs || a.method.localeCompare(b.method));
  const totals = { calls: calls.length, busyMs: methods.reduce((sum, row) => sum + row.busyMs, 0) };
  const tracerCalls = calls.filter((call) => call.tracer);
  const tracer = { calls: tracerCalls.length, busyMs: tracerCalls.reduce((sum, call) => sum + call.ms, 0) };

  // Performance state at a wall time, from the hudState frames.
  const stateAt = (ms) => {
    let low = 0;
    let high = states.length - 1;
    let found = 'Idle';
    while (low <= high) {
      const middle = (low + high) >> 1;
      if (states[middle][0] <= ms) {
        found = states[middle][1];
        low = middle + 1;
      } else {
        high = middle - 1;
      }
    }
    return found;
  };

  // 10 s windows with any call, split by the state at their middle; busy %
  // of the window, which passes 100 when reads overlap.
  const buckets = new Map();
  for (const call of calls) {
    const key = Math.floor(call.wallMs / WINDOW_MS);
    const bucket = buckets.get(key) ?? { tracer: 0, other: 0 };
    bucket[call.tracer ? 'tracer' : 'other'] += call.ms;
    buckets.set(key, bucket);
  }
  const byState = new Map();
  for (const [key, bucket] of buckets) {
    const performanceState = stateAt(key * WINDOW_MS + WINDOW_MS / 2);
    const list = byState.get(performanceState) ?? [];
    list.push(bucket);
    byState.set(performanceState, list);
  }
  const percent = (ms) => Math.round((ms / WINDOW_MS) * 1000) / 10;
  const windowRows = [...byState.entries()].map(([performanceState, list]) => ({
    state: performanceState,
    windows: list.length,
    tracerP50: percent(quantile(list.map(({ tracer: ms }) => ms), 0.5)),
    tracerP90: percent(quantile(list.map(({ tracer: ms }) => ms), 0.9)),
    otherP50: percent(quantile(list.map(({ other }) => other), 0.5)),
    otherP90: percent(quantile(list.map(({ other }) => other), 0.9)),
  })).sort((a, b) => b.windows - a.windows || a.state.localeCompare(b.state));

  // Lane reads: by reason; the bar reads against the bar before them.
  const reasons = {};
  for (const { reason } of laneReads) reasons[reason] = (reasons[reason] ?? 0) + 1;
  const barReads = laneReads.filter(({ reason }) => reason === 'bar');
  const bar = { n: barReads.length, sameBar: 0, newBar: 0, backward: 0, gapP50Ms: 0, readMsTotal: 0 };
  const gapsMs = [];
  for (const [index, read] of barReads.entries()) {
    bar.readMsTotal += read.readMs;
    if (index === 0) continue;
    const previous = barReads[index - 1];
    gapsMs.push(read.wallMs - previous.wallMs);
    const barOf = (beat) => Math.floor((beat - 0.25) / read.barBeats);
    if (read.beat < previous.beat - 1e-6) bar.backward += 1;
    else if (barOf(read.beat) === barOf(previous.beat)) bar.sameBar += 1;
    else bar.newBar += 1;
  }
  bar.gapP50Ms = quantile(gapsMs, 0.5);

  // Operations: from the start of the `before X` read to the start of the
  // `after X` read (operations are serialised), with the non-tracer calls
  // that replied inside.
  const operationRows = new Map();
  const open = new Map();
  for (const read of laneReads) {
    const match = OPERATION_PREFIX.exec(read.reason);
    if (!match) continue;
    const { edge, label } = match.groups;
    if (edge === 'before') {
      open.set(label, read.startMs);
      continue;
    }
    const startMs = open.get(label);
    if (startMs === undefined) continue;
    open.delete(label);
    const inside = calls.filter((call) => !call.tracer && call.wallMs >= startMs && call.wallMs <= read.startMs);
    const row = operationRows.get(label) ?? { label, durations: [], calls: 0, busyMs: 0 };
    row.durations.push(read.startMs - startMs);
    row.calls += inside.length;
    row.busyMs += inside.reduce((sum, call) => sum + call.ms, 0);
    operationRows.set(label, row);
  }
  const operations = [...operationRows.values()].map(({ label, durations, calls: n, busyMs }) => ({
    label, n: durations.length, p50Ms: quantile(durations, 0.5), maxMs: durations.reduce((top, value) => Math.max(top, value), -Infinity), calls: n, busyMs,
  })).sort((a, b) => b.maxMs - a.maxMs);

  // Each transport-tick gap beside the slow call nearest it in wall time,
  // when one is within 10 s of it; further off, it is not beside the gap.
  const gaps = state.gaps.map((gap) => {
    let nearest = null;
    for (const slow of state.slow) {
      if (Math.abs(slow.wallMs - gap.wallMs) > WINDOW_MS) continue;
      if (!nearest || Math.abs(slow.wallMs - gap.wallMs) < Math.abs(nearest.wallMs - gap.wallMs)) nearest = slow;
    }
    return { ...gap, nearest: nearest ? { ...nearest, deltaMs: nearest.wallMs - gap.wallMs } : null };
  }).sort((a, b) => b.ms - a.ms);

  const types = [...state.types.entries()].map(([type, { n, bytes }]) => ({ type, n, bytes })).sort((a, b) => b.bytes - a.bytes);
  return {
    lines: state.lines, bytes: state.bytes, unparsed: state.unparsed, wallMs, types,
    methods, totals, tracer, windows: windowRows,
    lane: { reasons, bar }, operations, slow: state.slow, gaps,
  };
}

const mib = (bytes) => (bytes / 1_048_576).toFixed(1);
const seconds = (ms) => (ms / 1000).toFixed(2);
const pad = (value, width) => String(value).padStart(width);

export function formatReport(report) {
  const out = [];
  const wallS = report.wallMs / 1000;
  const minutes = wallS / 60;
  out.push(`session ${report.session ?? '(lines)'}${report.files ? ` (${report.files} files)` : ''}: `
    + `${(minutes).toFixed(1)} min wall, ${report.lines} lines, ${mib(report.bytes)} MiB`
    + `${report.unparsed ? `, ${report.unparsed} unparsed` : ''}`);
  const busyPct = wallS > 0 ? ((report.totals.busyMs / 1000 / wallS) * 100).toFixed(1) : '0.0';
  const perMinute = minutes > 0 ? Math.round(report.totals.calls / minutes) : report.totals.calls;
  out.push(`bridge: ${report.totals.calls} calls (${perMinute}/min), busy ${seconds(report.totals.busyMs)} s = ${busyPct} % of wall`);
  out.push(`tracer (getSlots/getClipNotes inside a lane read, launch diagnostics, meters): ${report.tracer.calls} calls, ${seconds(report.tracer.busyMs)} s`);
  out.push(`journal by type (top 5 by bytes): ${report.types.slice(0, 5).map(({ type, n, bytes }) => `${type} ${n} / ${mib(bytes)} MiB`).join(', ')}`);

  out.push('', '== bridge calls by method ==');
  out.push(`${'method'.padEnd(24)}${pad('n', 7)}${pad('busy s', 10)}${pad('p50', 7)}${pad('p95', 7)}${pad('max', 7)}${pad('fail', 6)}`);
  for (const row of report.methods) {
    out.push(`${row.method.padEnd(24)}${pad(row.n, 7)}${pad(seconds(row.busyMs), 10)}${pad(row.p50, 7)}${pad(row.p95, 7)}${pad(row.max, 7)}${pad(row.fail, 6)}`);
  }

  out.push('', '== 10 s windows by performance state: bridge busy % (tracer | everything else) ==');
  for (const row of report.windows) {
    out.push(`${row.state.padEnd(10)} ${pad(row.windows, 4)} windows  tracer p50 ${row.tracerP50} % p90 ${row.tracerP90} %  |  other p50 ${row.otherP50} % p90 ${row.otherP90} %`);
  }

  const { bar } = report.lane;
  out.push('', '== laneState ==');
  out.push(`reasons: ${Object.entries(report.lane.reasons).sort((a, b) => b[1] - a[1]).map(([reason, n]) => `${reason} ${n}`).join(', ')}`);
  out.push(`bar reads ${bar.n}: new-bar ${bar.newBar}, same-bar ${bar.sameBar}, backward ${bar.backward}; `
    + `${bar.gapP50Ms} ms apart p50; ${seconds(bar.readMsTotal)} s of lane reads`);

  out.push('', '== operations (before → after lane read) ==');
  for (const row of report.operations) {
    out.push(`${row.label.padEnd(24)} ${pad(row.n, 4)}x  p50 ${pad(row.p50Ms, 6)} ms  max ${pad(row.maxMs, 6)} ms  ${pad(row.calls, 5)} calls ${pad(seconds(row.busyMs), 8)} s busy (tracer excluded)`);
  }

  out.push('', `== transport-tick gaps (${report.gaps.length}) beside the nearest of ${report.slow.length} slow calls ==`);
  for (const gap of report.gaps.slice(0, 15)) {
    const near = gap.nearest
      ? `${gap.nearest.method} ${gap.nearest.ms} ms${gap.nearest.ok ? '' : ' (failed)'} at ${gap.nearest.deltaMs >= 0 ? '+' : ''}${gap.nearest.deltaMs} ms`
      : 'no slow call within 10 s';
    out.push(`gap ${pad(gap.ms, 6)} ms from beat ${Number(gap.fromBeat ?? 0).toFixed(1)}  ←  ${near}`);
  }
  if (report.gaps.length > 15) out.push(`... ${report.gaps.length - 15} more`);
  return out.join('\n');
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const [directory, session] = process.argv.slice(2);
  if (!directory) {
    console.error('usage: node tools/journal-cycles.mjs <journal directory> [session prefix]');
    process.exit(2);
  }
  const report = readSession(directory, session ?? null);
  if (!report.files) {
    console.error(`no journal session${session ? ` ${session}` : ''} in ${directory}`);
    process.exit(1);
  }
  console.log(formatReport(report));
}
