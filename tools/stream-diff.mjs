import { readFile } from 'node:fs/promises';
import process from 'node:process';
import { pathToFileURL } from 'node:url';
import { compileSong } from '../core/compile/compile.js';
import { templateDemoShow } from '../core/fixtures/demo-template.js';
import { templateStarterShow } from '../core/fixtures/starter-template.js';
import { migratePlanV1 } from '../core/model/migrate.js';
import { normalizePlan } from '../core/model/normalize.js';
import { HUD_EVENT_TYPES } from '../hud/event-contract.js';

/**
 * Offline HUD stream inspector — the "when things are off" tool.
 *
 *   node tools/stream-diff.mjs <journal.jsonl | stream.json>
 *       [--show starter|demo | --plan <plan.json>] [--tolerance <beats>]
 *
 * Reads a runtime session journal (harness/out/hud-journal/*.jsonl) or a
 * recorded golden stream (hud/test/rehearsal/*.stream.json), validates every
 * event against the HUD contract vocabulary, and — when a show plan is
 * named — reconstructs the expected behavior from the compiled show and
 * reports anomalies in plain language with beats and bars:
 * missing captureComplete after a record window, a RECORDING state left
 * standing past its window, events out of beat order, unknown event types,
 * and scheduled actions that never appeared. Exits non-zero when anomalies
 * exist.
 */

// Frames runtime-main publishes over the same websocket that are not HUD
// contract events (device/src/runtime-main.mjs session.publish call sites,
// plus the frames server.mjs publishes from request handlers).
export const KNOWN_RUNTIME_FRAME_TYPES = Object.freeze([
  'bankInventory',
  'bridge',
  'controller',
  'editor',
  'performanceControl',
  'plan',
]);

const KNOWN_TYPES = new Set([...HUD_EVENT_TYPES, ...KNOWN_RUNTIME_FRAME_TYPES]);

// Compiled part events that publish an actionQueued frame when scheduled.
const QUEUEABLE_KINDS = new Set([
  'cue',
  'recordLoop',
  'playLoop',
  'stopLoop',
  'stopSourceLoops',
  'launchClip',
  'stopAsset',
  'triggerOneShot',
  'monitorOn',
  'monitorOff',
]);

const EPS = 1e-7;

/** Parse a golden stream JSON, a JSON event array, or journal JSONL text. */
export function parseStreamText(text) {
  const trimmed = text.trim();
  if (!trimmed) return { events: [], format: 'empty' };
  try {
    const parsed = JSON.parse(trimmed);
    if (Array.isArray(parsed)) return { events: parsed, format: 'events' };
    if (Array.isArray(parsed?.events)) return { events: parsed.events, format: 'golden' };
  } catch {
    // Fall through to JSONL.
  }
  const events = trimmed.split('\n').map((line, index) => {
    let parsed;
    try {
      parsed = JSON.parse(line);
    } catch (error) {
      throw new Error(`journal line ${index + 1} is not valid JSON: ${error.message}`);
    }
    if (parsed && typeof parsed === 'object' && 'payload' in parsed) {
      const { payload, wallMs, type, beat } = parsed;
      return {
        type,
        ...(beat === undefined ? {} : { beat }),
        ...payload,
        ...(wallMs === undefined ? {} : { wallMs }),
      };
    }
    return parsed;
  });
  return { events, format: 'journal' };
}

function songContext(contexts, songId, barBeats) {
  let context = contexts.get(songId);
  if (!context) {
    context = {
      songId,
      barBeats: barBeats > 0 ? barBeats : 4,
      firstPartBeat: null,
      countIn: null,
      runningSeen: false,
      windows: new Map(),
      completes: new Map(),
      queuedActionIds: new Set(),
      cueActionIds: new Set(),
      metronomePassage: null,
      maxBeat: Number.NEGATIVE_INFINITY,
    };
    contexts.set(songId, context);
  }
  return context;
}

function describeBeat(beat, context) {
  if (!context || !Number.isFinite(context.firstPartBeat) || !(context.barBeats > 0)) {
    return `beat ${beat}`;
  }
  const bar = Math.floor((beat - context.firstPartBeat) / context.barBeats + EPS) + 1;
  return `beat ${beat} (bar ${bar}${context.songId ? `, ${context.songId}` : ''})`;
}

/**
 * Analyze a HUD event stream. `compiledSongs` (optional) is the compiled
 * show — `plan.songs.map((song) => compileSong(song, { schemaVersion: 2,
 * rig: plan.rig }))` — used to reconstruct what should have happened.
 */
export function analyzeStream(events, { compiledSongs = null, toleranceBeats = 1 } = {}) {
  const anomalies = [];
  const contexts = new Map();
  let current = null;
  let lastBeat = Number.NEGATIVE_INFINITY;
  let resetSeen = false;
  let hudEvents = 0;

  for (const [index, event] of events.entries()) {
    const type = event?.type;
    if (!KNOWN_TYPES.has(type)) {
      anomalies.push({
        code: 'event.unknown_type',
        beat: event?.beat,
        message: `event ${index} has unknown type "${type ?? 'missing'}" — not in the HUD contract vocabulary`,
      });
      continue;
    }
    if (!HUD_EVENT_TYPES.includes(type)) continue;
    hudEvents += 1;
    const beat = Number(event.beat);

    if (Number.isFinite(beat)) {
      if (beat < lastBeat - EPS) {
        if (resetSeen) {
          resetSeen = false;
        } else {
          anomalies.push({
            code: 'stream.out_of_order',
            beat,
            message: `event ${index} (${type}) is beat-stamped ${beat} after an event at beat ${lastBeat} — out of order`,
          });
        }
      }
      lastBeat = beat;
      if (current) current.maxBeat = Math.max(current.maxBeat, beat);
    }
    if (
      (['showState', 'state'].includes(type) && ['Complete', 'Idle'].includes(event.state))
      || type === 'preflight'
      || (type === 'hudState' && ['Idle', 'Ready'].includes(event.state?.performanceState))
    ) {
      resetSeen = true;
    }

    if (type === 'songMap' && event.songMap?.songId) {
      current = songContext(contexts, event.songMap.songId, event.songMap.barBeats);
    }
    if (!current) current = songContext(contexts, null, 4);

    if (type === 'state' && event.state === 'CountIn') {
      const barBeats = current.barBeats;
      const countInStart = Math.ceil(beat / barBeats - EPS) * barBeats;
      current.firstPartBeat = countInStart + (event.countInBars ?? 1) * barBeats;
      current.countIn = { beat, resolvedBy: current.firstPartBeat + toleranceBeats };
      current.runningSeen = false;
    }
    if (['state', 'showState'].includes(type) && event.state === 'Running') {
      current.runningSeen = true;
    }
    if (type === 'actionQueued') {
      if (event.actionId != null) current.queuedActionIds.add(event.actionId);
      if (event.kind === 'recordLoop' && Number.isInteger(event.durationBars)) {
        current.windows.set(event.actionId, {
          actionId: event.actionId,
          loop: event.loop ?? event.source ?? event.actionId,
          endBeat: event.targetBeat + event.durationBars * current.barBeats,
        });
      }
    }
    if (type === 'cue') current.cueActionIds.add(event.partId ?? null);
    if (type === 'captureMetronomeOn') {
      current.metronomePassage = { startBeat: event.startBeat, endBeat: event.endBeat, beat };
    }
    if (type === 'captureMetronomeOff') {
      // F9a: the click must survive the whole capture passage. A disable
      // stamped inside it means something silenced the performer's count
      // mid-lead-in (a starved tick evaluating a stale transport, in the
      // F8R smoke).
      const passage = current.metronomePassage;
      if (passage && Number.isFinite(passage.endBeat) && beat < passage.endBeat - EPS) {
        anomalies.push({
          code: 'metronome.early_off',
          beat,
          message: `capture metronome was disabled at ${describeBeat(beat, current)} inside its own `
            + `passage (${passage.startBeat} to ${passage.endBeat}) — the performer lost the click mid-count`,
        });
      }
      current.metronomePassage = null;
    }
    if (type === 'captureComplete' && event.actionId != null) {
      current.completes.set(event.actionId, beat);
    }
  }

  for (const context of contexts.values()) {
    if (context.countIn && !context.runningSeen
      && context.maxBeat > context.countIn.resolvedBy + EPS) {
      anomalies.push({
        code: 'countin.stale',
        beat: context.countIn.beat,
        message: `count-in at ${describeBeat(context.countIn.beat, context)} never resolved to Running`
          + ` — the stream continues past beat ${context.countIn.resolvedBy} without it`,
      });
    }
    for (const window of context.windows.values()) {
      const completedAt = context.completes.get(window.actionId);
      if (completedAt === undefined) {
        if (context.maxBeat > window.endBeat + toleranceBeats + EPS) {
          anomalies.push({
            code: 'capture.missing_complete',
            beat: window.endBeat,
            message: `record window "${window.actionId}" (${window.loop}) should have completed at `
              + `${describeBeat(window.endBeat, context)} but no captureComplete ever arrived — `
              + 'the RECORDING state was left standing',
          });
        }
        continue;
      }
      if (completedAt > window.endBeat + toleranceBeats + EPS) {
        const late = completedAt - window.endBeat;
        anomalies.push({
          code: 'capture.stale',
          beat: completedAt,
          message: `record window "${window.actionId}" (${window.loop}) stood ${late} beats past its `
            + `end — captureComplete expected at ${describeBeat(window.endBeat, context)}, `
            + `seen at ${describeBeat(completedAt, context)}`,
        });
      }
    }
  }

  if (compiledSongs) {
    for (const compiled of compiledSongs) {
      const context = contexts.get(compiled.song?.id);
      // Only judge songs the stream actually started.
      if (!context || !context.countIn || !Number.isFinite(context.firstPartBeat)) continue;
      for (const part of compiled.parts ?? []) {
        for (const action of part.events ?? []) {
          if (action.actionId == null || !QUEUEABLE_KINDS.has(action.kind)) continue;
          const actionBeat = context.firstPartBeat + (action.songBar - 1) * context.barBeats;
          if (context.maxBeat <= actionBeat + toleranceBeats + EPS) continue;
          if (context.queuedActionIds.has(action.actionId)) continue;
          anomalies.push({
            code: 'schedule.gap',
            beat: actionBeat,
            message: `scheduled ${action.kind} "${action.actionId}" was due at `
              + `${describeBeat(actionBeat, context)} but never appeared in the stream`,
          });
        }
      }
    }
  }

  anomalies.sort((left, right) => (left.beat ?? -1) - (right.beat ?? -1));
  return {
    anomalies,
    stats: {
      events: events.length,
      hudEvents,
      songs: [...contexts.keys()].filter((id) => id !== null),
      captureWindows: [...contexts.values()]
        .reduce((total, { windows }) => total + windows.size, 0),
    },
  };
}

const TEMPLATE_SHOWS = {
  starter: templateStarterShow,
  demo: templateDemoShow,
};

async function loadCompiledSongs({ show, planFile }) {
  let plan = null;
  if (show) {
    const load = TEMPLATE_SHOWS[show];
    if (!load) throw new Error(`unknown --show "${show}" (expected ${Object.keys(TEMPLATE_SHOWS).join('|')})`);
    plan = load();
  } else if (planFile) {
    plan = normalizePlan(JSON.parse(await readFile(planFile, 'utf8')));
  }
  if (!plan) return null;
  const migration = migratePlanV1(plan);
  if (!migration.ok) {
    throw new Error(`plan cannot be compiled for the fixed Rig: ${JSON.stringify(migration.issues)}`);
  }
  return migration.plan.songs.map((song) => (
    compileSong(song, { schemaVersion: 2, rig: migration.plan.rig })
  ));
}

async function main(argv) {
  const args = [...argv];
  const options = { show: null, planFile: null, toleranceBeats: 1 };
  const positional = [];
  while (args.length) {
    const argument = args.shift();
    if (argument === '--show') options.show = args.shift();
    else if (argument === '--plan') options.planFile = args.shift();
    else if (argument === '--tolerance') options.toleranceBeats = Number(args.shift());
    else positional.push(argument);
  }
  const [streamFile] = positional;
  if (!streamFile) {
    console.error('usage: node tools/stream-diff.mjs <journal.jsonl | stream.json>'
      + ' [--show starter|demo | --plan <plan.json>] [--tolerance <beats>]');
    return 2;
  }
  const { events, format } = parseStreamText(await readFile(streamFile, 'utf8'));
  const compiledSongs = await loadCompiledSongs(options);
  const report = analyzeStream(events, {
    compiledSongs,
    toleranceBeats: options.toleranceBeats,
  });
  const { anomalies, stats } = report;
  const scope = compiledSongs ? 'validated against the compiled show' : 'contract-only (no plan given)';
  if (!anomalies.length) {
    console.log(`no anomalies — ${stats.events} events (${format}), ${stats.hudEvents} HUD events, `
      + `songs: ${stats.songs.join(', ') || 'none'}, `
      + `${stats.captureWindows} capture window${stats.captureWindows === 1 ? '' : 's'} accounted for; ${scope}`);
    return 0;
  }
  console.log(`${anomalies.length} anomal${anomalies.length === 1 ? 'y' : 'ies'} in ${streamFile} (${scope}):`);
  for (const anomaly of anomalies) {
    console.log(`  [${anomaly.code}] ${anomaly.message}`);
  }
  return 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exit(await main(process.argv.slice(2)));
}
