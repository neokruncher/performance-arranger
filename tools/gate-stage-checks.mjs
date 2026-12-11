// KR gate stages (2026-09-15): the pure half of harness/live/gate-stage-probe.mjs.
//
// The handover timing probe showed a bridge input change lands in ~10 ms, yet
// S3R's walk heard a MIDI gate miss its downbeat (the "~0.25 s" in the notes
// was never measured). In a running Song a capture gate switch passes through:
//   due      the beat the scheduler aims at (MIDI open: one bar before the
//            take; close: take end + half a beat)
//   noticed  the transport tick on which the timed pump ran it (the journal's
//            beat for captureMonitorOpen / captureMonitorRestore)
//   asked    the runtime starts the write (journal requestedAtMs)
//   returned the write's read-back (journal completedAtMs; the journal line is
//            written just after, so its wallMs stands for this moment)
//   landed   Live reports the new input routing (Remote Script listener)
// The Remote Script's tick log maps song beats to wall clock.
import assert from 'node:assert/strict';
import { normalizePlan } from '../core/model/normalize.js';
import { validatePlan } from '../core/model/schema.js';
import { createStarterShow } from '../core/model/starter.js';

export const GATE_SONGS = Object.freeze(['gate-a', 'gate-b']);
export const GATE_SOURCES = Object.freeze([1, 2, 3, 4].map((number) => Object.freeze({
  alias: ['Keys', 'Bass', 'Pads', 'Lead'][number - 1],
  sourceBankId: `source-midi-${number}`,
  track: `ARR-S${number}-MIDI`,
})));
// H3 (the maintainer's ruling after boots 23–24): a MIDI Source's input opens a dotted
// 1/8 note before its take's bar line and closes a 1/32 after the take ends.
const HANDOVER_LEAD_BEATS = 0.75;
const HANDOVER_CLOSE_BEATS = 0.125;

/** Two Songs, each four MIDI takes back to back from bar 3, each joined to its PLAY to bar 8. */
export function gateStagePlan() {
  const plan = createStarterShow();
  const template = plan.songs[0];
  plan.songs = GATE_SONGS.map((id) => ({
    ...structuredClone(template),
    id,
    name: id,
    bpm: 120,
    timeSig: { num: 4, den: 4 },
    captureMetronome: 'off',
    sources: GATE_SOURCES.map(({ alias, sourceBankId }) => ({ alias, type: 'midi', sourceBankId, loops: [`${alias} Loop 1`] })),
    assets: [],
    parts: [{
      id: `${id}-part`, name: 'Round', bars: 8, actions: GATE_SOURCES.flatMap(({ alias }, index) => [
        { id: `${id}-rec-${alias}`, type: 'recordLoop', bar: 3 + index, durationBars: 1, source: alias, loop: `${alias} Loop 1` },
        { id: `${id}-play-${alias}`, type: 'playLoop', bar: 4 + index, durationBars: 5 - index, source: alias, loop: `${alias} Loop 1` },
      ]),
    }],
    arrangement: [{ partId: `${id}-part`, repeats: 1 }],
    transition: { mode: 'auto' },
  }));
  for (const entry of plan.rig.sourceBank) {
    Object.assign(entry, entry.type === 'midi'
      ? { captureInputRouting: 'All Ins', captureInputSubRouting: 'All Channels' }
      : { captureInputRouting: 'Ext. In', captureInputSubRouting: '1' });
  }
  delete plan.rig.showPrint;
  const normalized = normalizePlan(plan);
  const validation = validatePlan(normalized);
  assert.equal(validation.ok, true, JSON.stringify(validation.errors));
  return normalized;
}

/** Wall clock of `beat`, interpolated between the ticks around it nearest `nearUnixMs`; null when none bracket it within 5 s. */
export function beatToUnixMs(ticks, beat, { nearUnixMs }) {
  let best = null;
  for (let index = 0; index + 1 < ticks.length; index += 1) {
    const [before, after] = [ticks[index], ticks[index + 1]];
    if (!(before.beat <= beat && beat <= after.beat) || after.beat === before.beat) continue;
    const unixMs = before.unixMs + ((beat - before.beat) / (after.beat - before.beat)) * (after.unixMs - before.unixMs);
    if (Math.abs(unixMs - nearUnixMs) > 5_000) continue;
    if (best === null || Math.abs(unixMs - nearUnixMs) < Math.abs(best - nearUnixMs)) best = unixMs;
  }
  return best;
}

const round = (value) => (value === null ? null : Math.round(value));

/** Every capture gate switch in one Song, split into stages (ms; late is positive). */
export function gateStages({ journal, events, ticks, tempo, songId }) {
  const beatMs = 60_000 / tempo;
  const tracks = new Map(GATE_SOURCES.map(({ alias, track }) => [alias, track]));
  const takes = new Map(journal
    .filter(({ type, payload }) => type === 'actionQueued' && payload?.kind === 'recordLoop' && payload.actionId?.startsWith(`${songId}-rec-`))
    .map(({ payload }) => [payload.actionId.slice(`${songId}-rec-`.length), payload.targetBeat]));
  const stages = [];
  for (const line of journal) {
    const gate = { captureMonitorOpen: 'open', captureMonitorRestore: 'close' }[line.type];
    const source = line.payload?.source;
    if (!gate || !takes.has(source)) continue;
    const take = takes.get(source);
    const dueBeat = gate === 'open' ? take - HANDOVER_LEAD_BEATS : take + 4 + HANDOVER_CLOSE_BEATS;
    if (Math.abs(line.beat - dueBeat) > 4) continue;
    const writeMs = line.payload.durationMs;
    const returnedUnixMs = line.wallMs;
    const askedUnixMs = returnedUnixMs - writeMs;
    const dueUnixMs = beatToUnixMs(ticks, dueBeat, { nearUnixMs: returnedUnixMs });
    const noticedUnixMs = beatToUnixMs(ticks, line.beat, { nearUnixMs: returnedUnixMs });
    const value = gate === 'open' ? 'All Ins' : 'No Input';
    const landing = events.find((event) => (
      event.kind === 'input' && event.track === tracks.get(source) && event.value === value
      && event.unixMs >= askedUnixMs - 50 && event.unixMs <= returnedUnixMs + 2_000
    ));
    stages.push({
      songId,
      gate,
      source,
      takeBeat: take,
      takeEndBeat: take + 4,
      dueBeat,
      noticedBeat: line.beat,
      noticedLateMs: round((line.beat - dueBeat) * beatMs),
      waitedMs: noticedUnixMs === null ? null : round(askedUnixMs - noticedUnixMs),
      writeMs: round(writeMs),
      landedAfterRequestMs: landing ? round(landing.unixMs - askedUnixMs) : null,
      landedLateMs: landing && dueUnixMs !== null ? round(landing.unixMs - dueUnixMs) : null,
      landedBeat: landing ? landing.beat : null,
    });
  }
  return stages;
}

/**
 * H4: every MIDI input is open before its take's bar line and stays open past
 * its end; each Source's gate is switched exactly twice a Song (open, close);
 * switches due together start together.
 * @param {{ sameTickMs?: number }} limits
 */
export function judgeGateStages(stages, { sameTickMs = 20 } = {}) {
  const failures = [];
  if (stages.length === 0) failures.push('no gate switches were seen');
  for (const stage of stages) {
    const where = `${stage.songId} ${stage.source} ${stage.gate}`;
    if (stage.landedBeat === null) {
      failures.push(`${where} never landed`);
      continue;
    }
    if (stage.gate === 'open' && !(stage.landedBeat < stage.takeBeat)) {
      failures.push(`${where} landed at beat ${stage.landedBeat.toFixed(3)}, not before its take at ${stage.takeBeat}`);
    }
    if (stage.gate === 'close' && !(stage.landedBeat > stage.takeEndBeat)) {
      failures.push(`${where} landed at beat ${stage.landedBeat.toFixed(3)}, before its take ended at ${stage.takeEndBeat}`);
    }
  }
  for (const [key, count] of countBy(stages, ({ songId, source }) => `${songId} ${source}`)) {
    if (count !== 2) failures.push(`${key} was switched ${count} times, not twice`);
  }
  for (const [, together] of groupBy(stages, ({ songId, dueBeat }) => `${songId} ${dueBeat}`)) {
    const started = together.map(({ waitedMs, writeMs }) => (waitedMs ?? 0) + (writeMs ?? 0));
    const spread = Math.max(...started) - Math.min(...started);
    if (together.length > 1 && spread > sameTickMs) {
      failures.push(`${together.length} switches due at beat ${together[0].dueBeat} started ${spread} ms apart`);
    }
  }
  return { ok: failures.length === 0, failures };
}

function groupBy(items, key) {
  const groups = new Map();
  for (const item of items) {
    const id = key(item);
    groups.set(id, [...(groups.get(id) ?? []), item]);
  }
  return groups;
}

function countBy(items, key) {
  return new Map([...groupBy(items, key)].map(([id, group]) => [id, group.length]));
}
