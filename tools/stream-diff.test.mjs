import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { compileSong } from '../core/compile/compile.js';
import { templateStarterShow } from '../core/fixtures/starter-template.js';
import { rehearsalGoldenUrl } from '../hud/test/rehearsal/record-stream.mjs';
import { analyzeStream, parseStreamText } from './stream-diff.mjs';

async function starterFixture() {
  const golden = JSON.parse(await readFile(rehearsalGoldenUrl('starter'), 'utf8'));
  const plan = templateStarterShow();
  const compiledSongs = plan.songs.map((song) => (
    compileSong(song, { schemaVersion: 2, rig: plan.rig })
  ));
  return { events: golden.events, compiledSongs };
}

test('a healthy recorded stream reports no anomalies', async () => {
  const { events, compiledSongs } = await starterFixture();
  const report = analyzeStream(events, { compiledSongs });
  assert.deepEqual(report.anomalies, []);
  assert.equal(report.stats.events, events.length);
});

test('a record window without its captureComplete is reported in plain language', async () => {
  const { events, compiledSongs } = await starterFixture();
  const tampered = events.filter(({ type }) => type !== 'captureComplete');
  const report = analyzeStream(tampered, { compiledSongs });
  const anomaly = report.anomalies.find(({ code }) => code === 'capture.missing_complete');
  assert.ok(anomaly, JSON.stringify(report.anomalies));
  assert.match(anomaly.message, /take-a/u);
  assert.match(anomaly.message, /captureComplete/u);
  // 1-bar starter capture (2026-09-01): window ends at beat 12 = bar 3.
  assert.match(anomaly.message, /bar 3/u);
});

test('a captureComplete standing long past its window end is a stale state', async () => {
  const { events, compiledSongs } = await starterFixture();
  const tampered = events.map((event) => (
    event.type === 'captureComplete' ? { ...event, beat: 30 } : event
  )).sort((left, right) => left.beat - right.beat);
  const report = analyzeStream(tampered, { compiledSongs });
  const anomaly = report.anomalies.find(({ code }) => code === 'capture.stale');
  assert.ok(anomaly, JSON.stringify(report.anomalies));
  assert.match(anomaly.message, /18 beats/u);
});

test('unknown event types and beat regressions are anomalies', async () => {
  const { events } = await starterFixture();
  const withUnknown = [...events, { type: 'flibber', beat: 99 }];
  const unknownReport = analyzeStream(withUnknown);
  assert.ok(unknownReport.anomalies.some(({ code }) => code === 'event.unknown_type'));

  const outOfOrder = [...events];
  const captureIndex = outOfOrder.findIndex(({ type }) => type === 'captureComplete');
  outOfOrder[captureIndex] = { ...outOfOrder[captureIndex], beat: 2 };
  const orderReport = analyzeStream(outOfOrder);
  assert.ok(orderReport.anomalies.some(({ code }) => code === 'stream.out_of_order'));
});

test('a scheduled action that never appears is a gap against the compiled show', async () => {
  const { events, compiledSongs } = await starterFixture();
  const tampered = events.filter((event) => event.actionId !== 'cue-listen');
  const report = analyzeStream(tampered, { compiledSongs });
  const anomaly = report.anomalies.find(({ code }) => code === 'schedule.gap');
  assert.ok(anomaly, JSON.stringify(report.anomalies));
  assert.match(anomaly.message, /cue-listen/u);
});

test('parseStreamText accepts golden stream JSON and runtime journal JSONL', async () => {
  const { events } = await starterFixture();
  const golden = parseStreamText(JSON.stringify({ show: 'starter', events }));
  assert.equal(golden.events.length, events.length);
  const journalText = events.slice(0, 3).map((event) => {
    const { type, beat, ...payload } = event;
    return JSON.stringify({ wallMs: 1_000, type, beat, payload });
  }).join('\n');
  const journal = parseStreamText(journalText);
  assert.equal(journal.events.length, 3);
  assert.equal(journal.events[0].type, events[0].type);
  assert.equal(journal.events[2].beat, events[2].beat);
});

test('the CLI exits zero on a clean stream and non-zero when anomalies exist', async (context) => {
  const cli = fileURLToPath(new URL('stream-diff.mjs', import.meta.url));
  const goldenPath = fileURLToPath(rehearsalGoldenUrl('starter'));
  const clean = spawnSync(process.execPath, [cli, goldenPath, '--show', 'starter'], {
    encoding: 'utf8',
  });
  assert.equal(clean.status, 0, clean.stderr || clean.stdout);
  assert.match(clean.stdout, /no anomalies/iu);

  const { events } = await starterFixture();
  const directory = await mkdtemp(path.join(tmpdir(), 'arranger-stream-diff-'));
  const tamperedPath = path.join(directory, 'tampered.stream.json');
  await writeFile(tamperedPath, JSON.stringify({
    events: events.filter(({ type }) => type !== 'captureComplete'),
  }));
  const dirty = spawnSync(process.execPath, [cli, tamperedPath, '--show', 'starter'], {
    encoding: 'utf8',
  });
  assert.notEqual(dirty.status, 0);
  assert.match(dirty.stdout, /captureComplete/u);
});

test('a capture metronome disable inside its own passage is an anomaly', async () => {
  const { events, compiledSongs } = await starterFixture();
  const clean = analyzeStream(events, { compiledSongs });
  assert.deepEqual(clean.anomalies.filter(({ code }) => code === 'metronome.early_off'), []);

  const on = events.find(({ type }) => type === 'captureMetronomeOn');
  const tampered = events.map((event) => (
    event.type === 'captureMetronomeOff'
      ? { ...event, beat: on.startBeat + 0.5 }
      : event
  )).sort((left, right) => left.beat - right.beat);
  const report = analyzeStream(tampered, { compiledSongs });
  const anomaly = report.anomalies.find(({ code }) => code === 'metronome.early_off');
  assert.ok(anomaly, JSON.stringify(report.anomalies));
  assert.match(anomaly.message, /metronome/u);
});
