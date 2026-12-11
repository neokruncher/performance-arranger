import { FakeLive } from '../../../core/adapter/fake-live.js';
import {
  DEMO_ASSET_LABEL,
  DEMO_ASSET_SLOT,
  DEMO_ASSET_TRACK,
  templateDemoShow,
} from '../../../core/fixtures/demo-template.js';
import { templateStarterShow } from '../../../core/fixtures/starter-template.js';
import { provisionShowPerformance } from '../../../device/src/show-performance.mjs';
import { deriveSongMap } from '../../event-contract.js';

/**
 * Headless golden HUD-event stream recorder.
 *
 * Runs the REAL show engine on FakeLive and captures, in order, every
 * beat-stamped HUD event the runtime would publish over the websocket. The
 * seam is `provisionShowPerformance({ onHudEvent })` — exactly the callback
 * device/src/runtime-main.mjs passes and forwards verbatim through
 * `publishHudEvent` to `session.publish`. Mirroring the runtime's
 * `publishSongMapIfChanged`, a `songMap` event (derived with the production
 * `deriveSongMap`) precedes the first event of each compiled song.
 *
 * Deviations from the live runtime, both stream-neutral:
 * - `printEnabled: false` — the Show-Print controller never emits HUD
 *   events (core/show/print.js has no hud access) but does poll wall time,
 *   which would make replays nondeterministic.
 * - The runtime's derived `hudState` frame after each event and its 5 s
 *   heartbeat are projections of runtime state, not part of the engine's
 *   event sequence, and are not recorded.
 */

export const REHEARSAL_SHOW_NAMES = Object.freeze(['starter', 'demo']);

const SHOWS = {
  starter: { load: templateStarterShow },
  demo: {
    load: templateDemoShow,
    // The Demo Set ships one prepared groove clip; preflight requires it.
    seed: (fake) => fake.createAssetSlot(DEMO_ASSET_LABEL, {
      track: DEMO_ASSET_TRACK,
      slot: DEMO_ASSET_SLOT,
    }),
  },
};

export function rehearsalGoldenUrl(name) {
  requireShowName(name);
  return new URL(`${name}.stream.json`, import.meta.url);
}

function requireShowName(name) {
  if (!REHEARSAL_SHOW_NAMES.includes(name)) {
    throw new Error(`unknown rehearsal show "${name}" (expected ${REHEARSAL_SHOW_NAMES.join(', ')})`);
  }
}

const DRIVE_STEP_BEATS = 0.5;
const DRIVE_MAX_STEPS = 4_000;

async function driveToComplete(fake, engine) {
  for (let count = 0; count < DRIVE_MAX_STEPS; count += 1) {
    if (engine.state === 'Complete') return;
    if (engine.state === 'Holding') {
      if (engine.pendingTransition || engine.transitionError) {
        throw new Error(`show transition failed while recording: ${
          engine.transitionError?.message ?? 'unknown transition failure'}`);
      }
      // A wait-mode hold is the performer's tap-to-continue.
      await engine.continue();
      continue;
    }
    await fake.advanceBeats(DRIVE_STEP_BEATS);
  }
  throw new Error(`rehearsal recording exceeded its deterministic step budget in state ${engine.state}`);
}

export async function recordShowHudStream(name) {
  requireShowName(name);
  const { load, seed } = SHOWS[name];
  const show = load();
  const firstSong = show.songs[0];
  const fake = new FakeLive({
    tempo: firstSong.bpm,
    sigNum: firstSong.timeSig.num,
    sigDen: firstSong.timeSig.den,
  });
  await seed?.(fake);

  const events = [];
  let monitorMs = 0;
  let engine = null;
  let publishedCompiled = null;
  // Mirrors runtime-main's publishSongMapIfChanged: a songMap frame precedes
  // the first event of each compiled song.
  const recordEvent = (event) => {
    const compiled = engine?.currentEngine?.compiled
      ?? engine?.cache?.current?.compiled
      ?? null;
    if (compiled && compiled !== publishedCompiled) {
      publishedCompiled = compiled;
      const planSong = show.songs.find(({ id }) => id === compiled.song?.id) ?? null;
      const songMap = deriveSongMap(compiled, planSong);
      if (songMap) events.push({ type: 'songMap', beat: event.beat, songMap });
    }
    // `variantsBuilt.ms` is the build's wall time (core/sched/variants.js),
    // the one field here that is not a function of the plan; zero it.
    events.push(event.type === 'variantsBuilt' ? { ...event, ms: 0 } : event);
  };

  engine = await provisionShowPerformance({
    adapter: fake,
    show,
    countInBars: 1,
    printEnabled: false,
    monotonicNow: () => monitorMs++,
    onHudEvent: recordEvent,
  });
  await engine.start();
  await driveToComplete(fake, engine);
  engine.dispose();
  return {
    schemaVersion: 1,
    show: name,
    countInBars: 1,
    events,
  };
}

const DIVERGENCE_CONTEXT_BEFORE = 3;
const DIVERGENCE_CONTEXT_AFTER = 5;

function eventLine(events, index) {
  const event = events[index];
  return event === undefined
    ? `  [${index}] <absent — stream ended>`
    : `  [${index}] ${JSON.stringify(event)}`;
}

/**
 * Readable first-divergence report between two event streams, or null when
 * they match. The point is diligent examination: name the first index where
 * the streams differ and print both sides with surrounding context.
 */
export function formatStreamDivergence(actual, expected, {
  actualLabel = 'recorded',
  expectedLabel = 'golden',
} = {}) {
  const limit = Math.max(actual.length, expected.length);
  let divergence = -1;
  for (let index = 0; index < limit; index += 1) {
    if (JSON.stringify(actual[index]) !== JSON.stringify(expected[index])) {
      divergence = index;
      break;
    }
  }
  if (divergence === -1) return null;
  const from = Math.max(0, divergence - DIVERGENCE_CONTEXT_BEFORE);
  const to = Math.min(limit - 1, divergence + DIVERGENCE_CONTEXT_AFTER);
  const lines = [
    `first divergence at event index ${divergence}`
    + ` (${actualLabel}: ${actual.length} events, ${expectedLabel}: ${expected.length} events)`,
    `${actualLabel} beat ${actual[divergence]?.beat ?? '—'}`
    + ` / ${expectedLabel} beat ${expected[divergence]?.beat ?? '—'}`,
    `--- ${actualLabel} [${from}..${to}] ---`,
  ];
  for (let index = from; index <= to; index += 1) {
    lines.push(`${index === divergence ? '>' : ' '}${eventLine(actual, index)}`);
  }
  lines.push(`--- ${expectedLabel} [${from}..${to}] ---`);
  for (let index = from; index <= to; index += 1) {
    lines.push(`${index === divergence ? '>' : ' '}${eventLine(expected, index)}`);
  }
  return lines.join('\n');
}
