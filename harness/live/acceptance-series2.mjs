// T3 (2026-09-10): an ear for Series 2. Three printed-Main measurements of
// what the rig walk had only a human to answer — the chain a Song's sound
// chooses, the rail at Ready, and the rail mid-Song — each through the write
// the runtime itself makes: `setRackChain` (the mute write every Song sound
// uses), and the runtime's own `monitor` control route over a Rig the
// runtime prepared. The gate has no player, so a MIDI track stands in for the
// keyboard: its clip is routed into the Source the way Push's notes arrive.
//
// Learned on Live 12.4.5 by harness/live/rack-chain-probe.mjs before this was
// written: RackDevice.insert_chain and Chain.insert_device exist; a chain
// chosen by mute decides what reaches Main (0.244 selected, 0 with the other
// chosen); a MIDI clip on a track monitoring In does NOT sound — the rail sets
// In, so the Source is fed from another track rather than from its own clip.
import assert from 'node:assert/strict';
import { compileSong } from '../../core/compile/compile.js';
import { normalizePlan } from '../../core/model/normalize.js';
import { validatePlan } from '../../core/model/schema.js';
import { createStarterShow } from '../../core/model/starter.js';
import { provisionRig } from '../../core/setup/provision.js';
import { SHOW_PRINT_TRACK, nextFreePrintSlot, recordMainPeak } from './main-print.mjs';
import { requestRuntime } from './shell-runtime.mjs';

const CHAIN_WITNESS = 'ARR-Chain-Witness';
const FEEDER = 'ARR-Feeder';
// Source B: routed on the rail, used by no Song, fed by the stand-in.
const RAIL_SOURCE = 'source-midi-2';
const RAIL_TRACK = 'ARR-S2-MIDI';
const OPERATION_TIMEOUT_MS = 300_000;

const delay = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));

/** One Song on audio Source A, long enough to measure inside; Source B routed and unused. */
export function earPlan() {
  const plan = createStarterShow();
  const song = plan.songs[0];
  song.sources = [{ alias: 'Guitar', type: 'audio', sourceBankId: 'source-audio-1', loops: ['Guitar A'] }];
  song.parts[0].bars = 32;
  // S3b: REC 1 bar, then a PLAY block touching it (the record-then-play
  // handoff) to the end of the Part.
  song.parts[0].actions = [{
    id: 'record-guitar', type: 'recordLoop', bar: 1, durationBars: 1,
    source: 'Guitar', loop: 'Guitar A',
  }, {
    id: 'play-guitar', type: 'playLoop', bar: 2, durationBars: 31,
    source: 'Guitar', loop: 'Guitar A',
  }];
  // Every Source is routed, because the runtime's prepare refuses a MIDI
  // Source that carries an instrument and no input (boot 7, needs_input); the
  // rail offers any of them and the gate picks B.
  for (const entry of plan.rig.sourceBank) {
    Object.assign(entry, entry.type === 'midi'
      ? { captureInputRouting: 'All Ins', captureInputSubRouting: 'All Channels' }
      : { captureInputRouting: 'Ext. In', captureInputSubRouting: '1' });
  }
  // The harness prints Main itself; a show print would have the runtime
  // record the whole Song into ARR-Print at Start (boot 9, slot.timeout).
  delete plan.rig.showPrint;
  const normalized = normalizePlan(plan);
  const validation = validatePlan(normalized);
  assert.equal(validation.ok, true, JSON.stringify(validation.errors));
  return normalized;
}

async function seededMidiTrack(adapter, name) {
  await adapter.createMidiTrack(name);
  await adapter.createMidiClip(name, 0, { lengthBeats: 4, name: `T3 ${name}` });
  const seeded = await adapter.addMidiNotes(name, 0, [
    { pitch: 60, startTime: 0, duration: 3.9, velocity: 110 },
  ]);
  assert.equal(seeded.addedCount, 1);
}

async function firePlaying(adapter, track) {
  if ((await adapter.getSlot(track, 0)).isPlaying) return;
  await adapter.fireSlot(track, 0, { quantization: 'bar' });
  await adapter.waitForSlot(track, 0, (slot) => slot.isPlaying, { timeoutMs: 10_000 });
}

function printer(adapter) {
  let slot = null;
  return async () => {
    slot = await nextFreePrintSlot(adapter, slot ?? 0);
    const peak = await recordMainPeak(adapter, slot);
    slot += 1;
    return peak;
  };
}

async function monitor(record, midi) {
  const response = await requestRuntime(record, {
    method: 'POST',
    route: '/control',
    body: { control: 'monitor', midi, audio: [] },
    timeoutMs: 30_000,
  });
  assert.equal(response.status, 202, JSON.stringify(response.body));
  const state = (await requestRuntime(record, { route: '/state' })).body?.state;
  assert.equal(state?.hud?.monitor?.midi ?? null, midi, JSON.stringify(state?.hud?.monitor));
}

async function waitForRunning(record, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  let performance;
  while (Date.now() < deadline) {
    performance = (await requestRuntime(record, { route: '/state' })).body?.state?.performance;
    if (performance?.status === 'active' && performance.state === 'Running') return performance;
    if (performance?.status === 'error') break;
    await delay(250);
  }
  throw new Error(`the ear Song did not reach Running: ${JSON.stringify(performance)}`);
}

/**
 * soundChainAudible. Chain `Empty` at index 0, `Sound` (Operator) at index 1:
 * the retired selector write reached only chains at 0, so a pass here is the
 * mute fix and not the S2b defect. Measured before the runtime prepares, on
 * tracks it never sees, which are deleted afterwards.
 */
async function measureSoundChain(adapter) {
  await seededMidiTrack(adapter, CHAIN_WITNESS);
  await adapter.ensureStockDevice(CHAIN_WITNESS, 'Instrument Rack');
  await adapter.insertRackChain(CHAIN_WITNESS, 'Empty');
  await adapter.insertRackChain(CHAIN_WITNESS, 'Sound', 'Operator');
  await adapter.configureTrack(CHAIN_WITNESS, { muted: false });
  await adapter.createResamplingTrack(SHOW_PRINT_TRACK);
  const printMain = printer(adapter);
  await adapter.play();
  try {
    await firePlaying(adapter, CHAIN_WITNESS);
    const selected = await adapter.setRackChain(CHAIN_WITNESS, 'Sound');
    assert.deepEqual(selected.muted, [true, false]);
    const selectedPrintPeak = await printMain();
    const other = await adapter.setRackChain(CHAIN_WITNESS, 'Empty');
    assert.deepEqual(other.muted, [false, true]);
    const otherMutedPrintPeak = await printMain();
    return { selectedPrintPeak, otherMutedPrintPeak };
  } finally {
    await adapter.stop();
    await adapter.stopTrackNow(CHAIN_WITNESS).catch(() => {});
    await adapter.deleteTrackByName(CHAIN_WITNESS);
    await adapter.deleteTrackByName(SHOW_PRINT_TRACK);
    await adapter.setSongTime(0);
  }
}

/**
 * The runtime phase: the harness builds the Rig the plan names (as a saved
 * Set would carry it), the runtime imports the plan and prepares, and every
 * monitor change goes through POST /control. Returns the three measurements
 * and what the runtime left on Source B, for the artifact.
 */
export async function measureSeries2Ear({ adapter, record }) {
  const soundChainAudible = await measureSoundChain(adapter);

  const plan = earPlan();
  const compiled = plan.songs.map((song) => compileSong(song, { schemaVersion: 2, rig: plan.rig }));
  assert.equal(compiled.every(({ errors }) => errors.length === 0), true);
  // A MIDI track with no instrument has no audio output to route yet; the
  // runtime's own prepare routes the Sources once the instruments are in.
  const routes = Object.fromEntries(plan.rig.sourceBank
    .filter(({ type }) => type === 'midi')
    .map(({ id }) => [id, { outputRouting: '' }]));
  const setup = await provisionRig(adapter, plan.rig, compiled, { mode: 'Idle', printEnabled: false, routes });
  for (const source of setup.plan.tracks.filter(({ role, type }) => role === 'Source' && type === 'midi')) {
    await adapter.ensureStockDevice(source.expectedName, 'Operator');
  }
  const imported = await requestRuntime(record, { method: 'PUT', route: '/plan', body: plan, timeoutMs: 30_000 });
  assert.equal(imported.status, 200, JSON.stringify(imported.body));
  const prepared = await requestRuntime(record, {
    method: 'POST', route: '/preflight', timeoutMs: OPERATION_TIMEOUT_MS,
  });
  assert.equal(prepared.status, 200, JSON.stringify(prepared.body));
  const railTrack = await adapter.inspectTrack(RAIL_TRACK);

  // The stand-in keyboard: a MIDI clip routed into Source B. Only the gate
  // and mute the runtime writes on B decide whether it reaches Main.
  await seededMidiTrack(adapter, FEEDER);
  await adapter.configureTrack(FEEDER, { outputRouting: RAIL_TRACK, muted: false });
  assert.equal((await adapter.inspectTrack(FEEDER)).outputRouting, RAIL_TRACK);
  // A show-print plan would have the runtime make ARR-Print itself (boot 8,
  // track.duplicate) and record into it at Start; the ear plan has none.
  assert.equal((await adapter.findTracks()).some(({ name }) => name === SHOW_PRINT_TRACK), false);
  await adapter.createResamplingTrack(SHOW_PRINT_TRACK);
  const printMain = printer(adapter);

  // railSourceAudible: at Ready.
  await adapter.play();
  await firePlaying(adapter, FEEDER);
  const railBaseline = await printMain();
  await monitor(record, RAIL_SOURCE);
  const railOpen = await printMain();
  await monitor(record, null);
  const railClosed = await printMain();

  // improvOverlayAudible: the Song is Running on Source A; B joins mid-Song.
  const started = await requestRuntime(record, {
    method: 'POST', route: '/performance', timeoutMs: OPERATION_TIMEOUT_MS,
  });
  assert.ok([200, 202].includes(started.status), JSON.stringify(started.body));
  await waitForRunning(record);
  await firePlaying(adapter, FEEDER);
  const improvBaseline = await printMain();
  await monitor(record, RAIL_SOURCE);
  const improvOpen = await printMain();
  await monitor(record, null);
  const improvClosed = await printMain();

  return {
    measurements: {
      soundChainAudible,
      railSourceAudible: {
        baselinePrintPeak: railBaseline, openPrintPeak: railOpen, closedPrintPeak: railClosed,
      },
      improvOverlayAudible: {
        baselinePrintPeak: improvBaseline, openPrintPeak: improvOpen, closedPrintPeak: improvClosed,
      },
    },
    railSource: {
      track: RAIL_TRACK,
      outputRouting: railTrack.outputRouting,
      monitoringState: railTrack.monitoringState,
      muted: railTrack.muted,
    },
  };
}
