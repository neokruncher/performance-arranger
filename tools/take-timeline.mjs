#!/usr/bin/env node
// Take traces (the maintainer's rig walk, 2026-09-19): one table per run from a HUD
// journal session, on Live's clock. The read-back that explained three days
// of "out of sync" reports had been in the journal all along, on the
// `actionQueued` line of every record dispatch, and nobody printed it.
//
//   node tools/take-timeline.mjs [~/arranger-harness/hud-journal | session.jsonl] [--all]
//
// With a directory, the newest session is read (every segment of it). One
// run is everything from a Song transition to the next; `--all` prints every
// run, the default prints the last three.

import { readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';

const SESSION_PATTERN = /^(?<session>.+?)(?:\.rolled|\.part-\d+)?\.jsonl$/u;

export function sessionFiles(target) {
  const resolved = target ?? path.join(homedir(), 'arranger-harness', 'hud-journal');
  const stats = statSync(resolved);
  let directory = resolved;
  let session = null;
  if (stats.isFile()) {
    directory = path.dirname(resolved);
    session = SESSION_PATTERN.exec(path.basename(resolved))?.groups?.session ?? null;
  }
  const names = readdirSync(directory).filter((name) => name.endsWith('.jsonl'));
  if (!session) {
    const sessions = [...new Set(names.map((name) => SESSION_PATTERN.exec(name)?.groups?.session).filter(Boolean))].sort();
    session = sessions.at(-1) ?? null;
  }
  if (!session) return [];
  const mine = names.filter((name) => SESSION_PATTERN.exec(name)?.groups?.session === session);
  // Segments in order: rolled (old scheme) or part-NNN first, the live file last.
  const order = (name) => (name === `${session}.jsonl` ? Number.MAX_SAFE_INTEGER : Number(/part-(\d+)/u.exec(name)?.[1] ?? 0));
  return mine.sort((a, b) => order(a) - order(b)).map((name) => path.join(directory, name));
}

export function readSession(files) {
  const rows = [];
  for (const file of files) {
    for (const line of readFileSync(file, 'utf8').split('\n')) {
      if (!line.trim()) continue;
      try {
        rows.push(JSON.parse(line));
      } catch {}
    }
  }
  return rows.sort((a, b) => a.wallMs - b.wallMs);
}

export function splitRuns(rows) {
  const runs = [];
  let current = null;
  for (const row of rows) {
    if (row.type === 'showState' && row.payload?.state === 'Transitioning') {
      current = { startedAtMs: row.wallMs, rows: [] };
      runs.push(current);
    }
    if (current) current.rows.push(row);
  }
  return runs;
}

const clock = (ms) => new Date(ms).toISOString().slice(11, 23);
const beat = (value) => (Number.isFinite(value) ? value.toFixed(2).padStart(7) : '      -');
const flag = (value) => (value === true ? 'Y' : value === false ? '.' : '?');

function slotWord(slot) {
  if (!slot || slot.hasClip === null) return '?';
  const parts = [];
  if (slot.isRecording) parts.push('REC');
  else if (slot.isPlaying) parts.push('play');
  if (slot.isTriggered) parts.push('trig');
  if (slot.hasClip && !slot.isRecording && !slot.isPlaying) parts.push('clip');
  if (!slot.hasClip && !slot.isTriggered) parts.push('empty');
  const word = parts.join('+');
  if (slot.notes && !slot.notes.error && Number.isFinite(slot.notes.count)) {
    return `${word}(${slot.notes.count}n ${slot.notes.first ?? '-'}..${slot.notes.last ?? '-'})`;
  }
  return word;
}

export function describeRun(run, { index } = {}) {
  const lines = [];
  const p = (row) => row.payload ?? {};
  lines.push(`run ${index ?? ''} ${clock(run.startedAtMs)}`.trim());
  const lanes = new Map();
  for (const row of run.rows) {
    if (row.type === 'laneState') for (const slot of p(row).slots ?? []) lanes.set(slot.track, true);
  }
  const laneNames = [...lanes.keys()];
  if (laneNames.length) lines.push(`  lanes: ${laneNames.join('  ')}`);
  for (const row of run.rows) {
    const q = p(row);
    switch (row.type) {
      case 'showState':
      case 'state':
        if (row.type === 'state' && !['Ready', 'CountIn', 'Panic'].includes(q.state)) break;
        lines.push(`  ${clock(row.wallMs)} ${beat(row.beat)}  ${row.type === 'showState' ? 'show' : 'engine'} ${q.state}`);
        break;
      case 'adapterCall': {
        if (!['armAndFireSlots', 'fireSlot', 'setInputGate', 'selectTrack', 'play', 'stop', 'stopTracksNow', 'stopAllClipsNow', 'armTracks', 'setSongTime', 'deleteClip', 'configureTrack', 'setMetronome'].includes(q.method)) break;
        const args = JSON.stringify(q.args).slice(0, 70);
        lines.push(`  ${clock(row.wallMs)} ${beat(row.beat)}  call ${q.method} sent@${beat(q.sentBeat).trim()} ${q.ms}ms ${q.ok ? 'ok' : `FAIL ${q.error ?? ''}`} ${args}`);
        break;
      }
      case 'actionQueued': {
        if (q.kind !== 'recordLoop') break;
        const rb = q.readback ?? {};
        lines.push(`  ${clock(row.wallMs)} ${beat(row.beat)}  RECORD ${q.track} slot ${q.slot ?? '?'} -> ${q.targetBeat}  slot before: clip=${flag(rb.hasClip)} "${rb.name ?? ''}" playing=${flag(rb.isPlaying)} recording=${flag(rb.isRecording)} triggered=${flag(rb.isTriggered)} fired@${beat(rb.firedAtBeat).trim()} via ${rb.acceptedVia ?? '?'}`);
        break;
      }
      case 'captureMonitorOpen':
      case 'captureMonitorRestore':
      case 'captureComplete':
      case 'captureMetronomeOn':
      case 'captureMetronomeOff':
      case 'panic':
      case 'error':
      case 'focusFailed':
      case 'monitor.performer':
        lines.push(`  ${clock(row.wallMs)} ${beat(row.beat)}  ${row.type} ${q.source ?? q.midi ?? ''} ${q.code ?? ''} ${q.message ?? ''}`.trimEnd());
        break;
      case 'adapterSlowCall':
        lines.push(`  ${clock(row.wallMs)} ${beat(row.beat)}  slow ${q.method} ${q.ms}ms${q.ok === false ? ' FAIL' : ''}`);
        break;
      // Series TV: the variants built after a take (with the build's wall
      // time), and a transposed PLAY held for one, rejoining or missed.
      case 'variantsBuilt':
        lines.push(`  ${clock(row.wallMs)} ${beat(row.beat)}  VARIANTS ${q.track} ${q.loop}: ${(q.variants ?? []).map((v) => `slot ${v.slot} "${v.name}" ${v.noteCount}n${v.dropped ? ` -${v.dropped}` : ''}`).join(', ')} from ${q.baseNotes}n in ${q.ms}ms`);
        break;
      case 'variantsFailed':
        lines.push(`  ${clock(row.wallMs)} ${beat(row.beat)}  VARIANTS FAILED ${q.source} ${q.loop}: ${q.code ?? ''} ${q.message ?? ''}`.trimEnd());
        break;
      case 'variantLate':
      case 'variantRejoined':
      case 'variantMissed': {
        const word = { variantLate: 'LATE', variantRejoined: 'REJOIN', variantMissed: 'MISSED' }[row.type];
        const when = row.type === 'variantRejoined' ? ` -> ${q.atBeat}` : row.type === 'variantMissed' ? ` block ends ${q.endBeat}` : '';
        lines.push(`  ${clock(row.wallMs)} ${beat(row.beat)}  VARIANT ${word} ${q.track} slot ${q.slot} "${q.name}" due ${q.dueBeat}${when}`);
        break;
      }
      case 'laneState': {
        const slots = (q.slots ?? []).map((slot) => `${slot.track.replace(/^ARR-/u, '')}:${slotWord(slot)}`).join(' ');
        const holds = (q.holds ?? []).length ? ` holds=${q.holds.map((hold) => `${hold.track}@${hold.targetBeat}`).join(',')}` : '';
        const armed = (q.tracks ?? []).filter((track) => track.armed).map((track) => track.track.replace(/^ARR-/u, '')).join(',');
        const set = q.set && !q.set.error ? ` sel=${q.set.selectedTrack ?? '?'} q=${q.set.clipTriggerQuantization ?? '?'} sr=${flag(q.set.sessionRecord)}` : q.set?.error ? ` set: ${q.set.error}` : '';
        lines.push(`  ${clock(row.wallMs)} ${beat(row.beat)}  lanes[${q.reason}] ${slots}${holds} armed=${armed || '-'}${set}`);
        break;
      }
      case 'gateMeter': {
        const tracks = (q.tracks ?? []).map((track) => {
          const name = track.track.replace(/^ARR-/u, '');
          if (track.track === 'Master') return `Master out=${Number(track.output ?? 0).toFixed(2)} vol=${Number(track.volume ?? 0).toFixed(2)}`;
          const flags = [track.muted ? 'MUTED' : '', track.solo ? 'SOLO' : '', track.mutedViaSolo ? 'MUTED-VIA-SOLO' : ''].filter(Boolean).join(',');
          const fader = Number.isFinite(track.volume) ? ` vol=${Number(track.volume).toFixed(2)}` : '';
          return `${name} in=${Number(track.input ?? 0).toFixed(2)} out=${Number(track.output ?? 0).toFixed(2)}${fader} ${flags}${track.monitoring ?? ''} ${track.inputRouting ?? ''}`.trim();
        }).join(' | ');
        lines.push(`  ${clock(row.wallMs)} ${beat(row.beat)}  meter +${q.elapsedMs}ms ${q.source ?? ''} ${tracks}${q.error ? ` error ${q.error}` : ''}`);
        break;
      }
      default:
        break;
    }
  }
  return lines.join('\n');
}

export function takeTimeline(target, { all = false } = {}) {
  const files = sessionFiles(target);
  if (!files.length) return 'no journal session found';
  const runs = splitRuns(readSession(files));
  const shown = all ? runs : runs.slice(-3);
  const header = `${files.length} segment(s), ${runs.length} run(s): ${files.map((file) => path.basename(file)).join(', ')}`;
  return [header, ...shown.map((run, index) => describeRun(run, { index: runs.indexOf(run) + 1 }))].join('\n\n');
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  const args = process.argv.slice(2);
  const all = args.includes('--all');
  const target = args.find((arg) => !arg.startsWith('--'));
  console.log(takeTimeline(target, { all }));
}
