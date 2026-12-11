// Series OD, ODR finding (2026-10-01): on the maintainer's rig the session-record OFF
// at an OVERDUB window's end was refused by Live for a whole bar (seven
// polled writes, landing on the next bar line, twice). The raw-adapter sweep
// (harness/live/overdub-off-probe.mjs) could NOT reproduce it on the
// canonical Set: on a recorded take every off landed within 100 ms at every
// phase around the bar line. So either the engine's own window end differs
// from the sweep, or the rig's Set is the factor.
//
// Hypothesis, stated before the boot: the real engine, driving the overdub
// fixture (REC 1–2, PLAY 3–4, OVERDUB 5–6, PLAY 7–8 on a MIDI Source) on the
// canonical Set through the harness runtime, lands its off within a beat of
// the window's end bar. If instead it is refused until the next bar line,
// the cause is in what the engine does at that moment (the sweep did none
// of it); if it lands on time, the cause is the rig's Set.
//
// ODR finding 3 (the maintainer's rig, 2026-10-01 evening): the capture focus selects
// the Source track for Push, Live implicitly arms the selected MIDI track,
// and session record records into implicitly armed tracks while the LOM
// `arm` reads false. With notes in the take (the fixture's take is empty, so
// the gate never saw it) the Source grows a ghost clip of the take's own
// playback, launches it after the window, and holds the off to its bar
// line. `--fed-take` writes notes into the take once it has landed and
// reports every clip on a Source track afterwards: one or more = the ghost.
//
// usage: node harness/live/overdub-engine-probe.mjs [--stray|--stray-fed|--fed-take] [--joined]
//   Requires stopped Live and an unlocked screen; the test build staged by
//   release-refresh --offline. Writes harness/out/overdub-engine-probe.json.
import { readFile, readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { homedir } from 'node:os';
import { compileSong } from '../../core/compile/compile.js';
import { overdubShow } from '../../core/fixtures/representative-12-bars.js';
import { normalizePlan } from '../../core/model/normalize.js';
import { provisionRig } from '../../core/setup/provision.js';
import { REPO_ROOT, TEST_SET } from './config.mjs';
import { loadArranger, resetHarnessSet } from './live.mjs';
import { assertScreenUnlocked, liveIsRunning } from './process.mjs';
import { quitVerifiedLive } from './quit-live.mjs';
import { RealLiveAdapter } from './real-live-adapter.mjs';
import { launchCanonicalTestSet } from './launch-test-set.mjs';
import {
  requestRuntime,
  shutdownShellRuntime,
  waitForHealthyRuntime,
  waitForRuntimeHandoff,
} from './shell-runtime.mjs';
import { STAGING_MODES, stageAuthorized } from './staging.mjs';

const ARTIFACT = path.join(REPO_ROOT, 'harness', 'out', 'overdub-engine-probe.json');
const JOURNAL_DIR = path.join(homedir(), 'arranger-harness', 'hud-journal');
const OPERATION_TIMEOUT_MS = 300_000;
const BAR = 4;

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function performanceStatus(record) {
  const response = await requestRuntime(record, { route: '/state' });
  return response.body?.state?.performance ?? null;
}

async function latestJournalRows(sinceUnixMs) {
  const names = (await readdir(JOURNAL_DIR)).filter((name) => name.endsWith('.jsonl')).sort();
  const rows = [];
  for (const name of names.slice(-3)) {
    const text = await readFile(path.join(JOURNAL_DIR, name), 'utf8');
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      try {
        const row = JSON.parse(line);
        if ((row.wallMs ?? 0) >= sinceUnixMs) rows.push(row);
      } catch { /* a torn line at the tail */ }
    }
  }
  return rows;
}

async function run() {
  await assertScreenUnlocked('the overdub-engine probe');
  if (await liveIsRunning()) throw new Error('BLOCKED: the probe requires stopped Live');
  const proof = { schemaVersion: 1, recordedAtIso: new Date().toISOString() };
  const launched = await launchCanonicalTestSet();
  proof.observerBuild = launched.heartbeatBuild;
  let staging;
  let adapter;
  try {
    staging = await stageAuthorized({ mode: STAGING_MODES.DEVELOPMENT_TEST, expectedSetPath: TEST_SET });
    const loadedAt = Date.now();
    await loadArranger(TEST_SET);
    const record = await waitForRuntimeHandoff({ notBeforeUnixMs: loadedAt });
    const state = await waitForHealthyRuntime(record, 30_000);
    if (state.harnessCommands !== true) throw new Error('BLOCKED: the probe needs the harness runtime (/cmd)');
    adapter = new RealLiveAdapter(record);
    await adapter.stop();
    await adapter.setSongTime(0);

    // --joined: the OVERDUB starts on the bar the REC ends (rule 1 lifted
    // 2026-10-01); the window must open on a landing take without a refusal.
    // --stacked: The maintainer's layout (REC 1, DUB 2, DUB 3, DUB 4, PLAY 5–8) through
    // the real engine, with a dub injected into the clip during DUB 2 and
    // the lane's MIDI-out meter sampled per beat: does the lane EMIT that
    // dub during DUB 3 and 4 (raw Live does: overdub-audible-probe boot 9)?
    const stacked = process.argv.includes('--stacked');
    const show = normalizePlan(overdubShow({ bpm: 120, joined: process.argv.includes('--joined'), stacked }));
    proof.joined = process.argv.includes('--joined');
    proof.stacked = stacked;
    const compiled = show.songs.map((song) => compileSong(song, { schemaVersion: 2, rig: show.rig }));
    if (!compiled.every(({ errors }) => errors.length === 0)) throw new Error('BLOCKED: the overdub show does not compile');
    const routes = Object.fromEntries(show.rig.sourceBank
      .filter(({ type }) => type === 'midi')
      .map(({ id }) => [id, { outputRouting: '' }]));
    const setup = await provisionRig(adapter, show.rig, compiled, { mode: 'Idle', printEnabled: false, routes });
    for (const source of setup.plan.tracks.filter(({ role, type }) => role === 'Source' && type === 'midi')) {
      await adapter.ensureStockDevice(source.expectedName, 'Operator');
    }
    // --stray: one armed MIDI track outside the plan with empty slots — the
    // spike's "fresh clip in the highlighted scene, off deferred to its bar
    // line" case. If this alone reproduces the rig's refused off, the engine
    // must disarm every armed track in the Set around the window, not only
    // the plan's lanes.
    if (process.argv.includes('--stray') || process.argv.includes('--stray-fed')) {
      await adapter.createMidiTrack('ARR-OD-Stray');
      await adapter.setMonitor('ARR-OD-Stray', 'off');
      await adapter.arm('ARR-OD-Stray', true);
      proof.stray = { track: 'ARR-OD-Stray', armed: true };
      if (process.argv.includes('--stray-fed')) {
        // MIDI arriving at the stray track while the window is on, as a
        // performer's keyboard reaches every track listening to All Ins.
        await adapter.createMidiTrack('ARR-OD-Feed');
        await adapter.createMidiClip('ARR-OD-Feed', 0, { lengthBeats: BAR, name: 'feed' });
        await adapter.command('addMidiNotes', 'ARR-OD-Feed', 0, [{ pitch: 72, startTime: 0.3, duration: 0.2 }, { pitch: 74, startTime: 2.7, duration: 0.2 }]);
        await adapter.configureTrack('ARR-OD-Stray', { inputRouting: 'ARR-OD-Feed', inputSubRouting: 'Pre FX', monitorState: 'off' });
        proof.stray.fed = true;
      }
    }
    const accepted = await requestRuntime(record, { method: 'PUT', route: '/plan', body: show, timeoutMs: 30_000 });
    if (accepted.status !== 200) throw new Error(`BLOCKED: plan import ${accepted.status}: ${JSON.stringify(accepted.body)}`);
    const preflight = await requestRuntime(record, { method: 'POST', route: '/preflight', timeoutMs: OPERATION_TIMEOUT_MS });
    if (preflight.status !== 200) throw new Error(`BLOCKED: preflight ${preflight.status}: ${JSON.stringify(preflight.body)}`);

    const startedAt = Date.now();
    const start = await requestRuntime(record, { method: 'POST', route: '/performance', timeoutMs: OPERATION_TIMEOUT_MS });
    proof.startStatus = start.status;
    const laneSamples = [];
    let sampling = stacked;
    const sampler = (async () => {
      while (sampling) {
        const [transport, meter] = await Promise.all([
          adapter.getTransport().catch(() => null),
          adapter.command('getTrackMeter', 'ARR-L1-MIDI').catch(() => null),
        ]);
        if (transport) laneSamples.push({ beat: transport.beats, out: meter?.output ?? null });
        await delay(50);
      }
    })();
    const waitUntilBeat = async (target) => {
      const by = Date.now() + 40_000;
      while (Date.now() < by) {
        const transport = await adapter.getTransport();
        if (transport.beats >= target) return transport.beats;
        await delay(5);
      }
      return null;
    };
    if (process.argv.includes('--fed-take')) {
      // The take (REC bars 1–2 on the MIDI lane) lands at bar 3; fill it with
      // a note on every beat so PLAY and OVERDUB send MIDI into the Source.
      const lanes = (await adapter.findTracks()).map(({ name }) => name).filter((name) => /^ARR-L\d+-MIDI$/.test(name));
      const landedBy = Date.now() + 30_000;
      let landed = null;
      while (!landed && Date.now() < landedBy) {
        for (const lane of lanes) {
          const slot = await adapter.getSlot(lane, 0).catch(() => null);
          // Stacked: the take reads `recording` through a joined window, so
          // the clip's existence is the landing (boot one injected at 20.2).
          if (slot?.hasClip && (stacked || !slot.isRecording)) { landed = { lane, slot: 0, lengthBeats: slot.lengthBeats }; break; }
        }
        if (!landed) await delay(250);
      }
      proof.fedTake = landed;
      if (landed && stacked) {
        // The dub: two marker notes written into the clip half a beat into
        // DUB 2 (bar 2 = beat 8 after the count-in), at loop positions 1.5
        // and 3.5 — off the take's own beat grid, so the lane's meter on
        // those half-beats in bars 3–4 is the dub playing back.
        proof.fedTake.dubAt = await waitUntilBeat(8.5);
        await adapter.command('addMidiNotes', landed.lane, 0, [{ pitch: 67, startTime: 1.5, duration: 0.2 }, { pitch: 67, startTime: 3.5, duration: 0.2 }]);
        proof.fedTake.notes = 2;
      } else if (landed) {
        const notes = Array.from({ length: Math.max(1, Math.round(landed.lengthBeats)) }, (_, beat) => ({ pitch: 48, startTime: beat, duration: 0.25 }));
        await adapter.command('addMidiNotes', landed.lane, 0, notes);
        proof.fedTake.notes = notes.length;
      }
    }
    if (proof.stray?.fed) {
      await adapter.fireSlot('ARR-OD-Feed', 0, { quantization: 'bar' }).catch((error) => { proof.stray.feedFire = error?.code; });
    }
    // The Song is 8 bars plus a count-in: wait for Holding/Complete, or a failure.
    const deadline = Date.now() + 60_000;
    let last = null;
    while (Date.now() < deadline) {
      last = await performanceStatus(record);
      if (['Holding', 'Complete', 'Panic'].includes(last?.state) || last?.status === 'error') break;
      await delay(250);
    }
    proof.performance = last;
    sampling = false;
    await sampler;
    if (stacked) {
      // Max per half-beat from beat 0 (the count-in bar) to beat 36 (bar 9).
      proof.laneOutPerHalfBeat = Array.from({ length: 72 }, (_, index) => {
        const from = index / 2;
        const inBin = laneSamples.filter((sample) => sample.beat >= from && sample.beat < from + 0.5 && Number.isFinite(sample.out));
        return inBin.length ? Number(Math.max(...inBin.map((sample) => sample.out)).toFixed(3)) : null;
      });
      proof.laneSamples = laneSamples.length;
    }
    if (last?.state === 'Holding') {
      await requestRuntime(record, { method: 'POST', route: '/control', body: { control: 'panic' }, timeoutMs: OPERATION_TIMEOUT_MS }).catch(() => {});
    }
    await delay(500);
    const rows = await latestJournalRows(startedAt);
    proof.switchCalls = rows
      .filter((row) => row.type === 'adapterCall' && row.payload?.method === 'setSessionRecord')
      .map((row) => ({ beat: row.beat, ok: row.payload.ok, ms: row.payload.ms, args: row.payload.args, error: row.payload.error ?? null }));
    proof.switchEvents = rows
      .filter((row) => ['overdubSwitch', 'overdubComplete', 'error', 'panic'].includes(row.type))
      .map((row) => ({ beat: row.beat, type: row.type, ...(row.payload ?? {}) }));
    if (proof.stray) {
      proof.stray.slots = await Promise.all([0, 1, 2, 3, 4, 5, 6, 7, 8, 9].map(async (slot) => {
        const state = await adapter.getSlot('ARR-OD-Stray', slot).catch(() => null);
        return state && { slot, hasClip: state.hasClip, lengthBeats: state.lengthBeats, isPlaying: state.isPlaying };
      }));
    }
    proof.selections = rows
      .filter((row) => row.type === 'adapterCall' && row.payload?.method === 'selectTrack')
      .map((row) => ({ beat: row.beat, args: row.payload.args, ok: row.payload.ok }));
    // Every clip on a Source track: the engine never records there, so any
    // clip is a ghost that session record made through an implicit arm.
    proof.sourceClips = [];
    for (const source of setup.plan.tracks.filter(({ role }) => role === 'Source')) {
      for (let slot = 0; slot < 10; slot += 1) {
        const state = await adapter.getSlot(source.expectedName, slot).catch(() => null);
        if (state?.hasClip) proof.sourceClips.push({ track: source.expectedName, slot, name: state.name, lengthBeats: state.lengthBeats, isPlaying: state.isPlaying });
      }
    }
    proof.callsAroundEnd = rows
      .filter((row) => row.type === 'adapterCall' && Number.isFinite(row.beat) && row.beat >= 5 * BAR + 3 && row.beat <= 7 * BAR + 4.5)
      .map((row) => ({ beat: row.beat, method: row.payload?.method, ok: row.payload?.ok, ms: row.payload?.ms }));
  } catch (error) {
    proof.failed = { code: error?.code ?? 'unknown', message: error?.message, details: error?.details ?? null };
  } finally {
    await writeFile(ARTIFACT, `${JSON.stringify(proof, null, 2)}\n`, 'utf8').catch(() => {});
    if (adapter) {
      await adapter.stop().catch(() => {});
      for (const track of await adapter.findTracks().catch(() => [])) {
        if (!track.name.startsWith('ARR-') || track.name === 'ARR-Control') continue;
        await adapter.arm(track.name, false).catch(() => {});
        await adapter.stopTrackNow(track.name).catch(() => {});
        await adapter.deleteTrackByName(track.name).catch(() => {});
      }
    }
    await shutdownShellRuntime().catch(() => {});
    await resetHarnessSet(TEST_SET).catch((error) => { proof.resetFailed = error?.message; });
    await quitVerifiedLive({ expectedLoadedBuild: launched.heartbeatBuild, expectedSetPath: TEST_SET })
      .catch((error) => { proof.quitFailed = error?.message; });
    await staging?.restoreProduction().catch((error) => { proof.restoreStagingFailed = error?.message; });
  }
  await writeFile(ARTIFACT, `${JSON.stringify(proof, null, 2)}\n`, 'utf8');
  return proof;
}

try {
  const proof = await run();
  if (proof.failed) process.stdout.write(`FAILED: ${JSON.stringify(proof.failed)}\n`);
  process.stdout.write(`performance state: ${proof.performance?.state} status: ${proof.performance?.status}\n`);
  if (proof.fedTake !== undefined) process.stdout.write(`fed take: ${JSON.stringify(proof.fedTake)}\n`);
  if (proof.laneOutPerHalfBeat) {
    for (let bar = 1; bar <= 8; bar += 1) {
      const bins = proof.laneOutPerHalfBeat.slice(bar * 8, bar * 8 + 8);
      process.stdout.write(`lane MIDI out bar ${bar} (half-beats 0,.5,1,1.5,2,2.5,3,3.5): ${JSON.stringify(bins)}  dub bins (1.5, 3.5): ${JSON.stringify([bins[3], bins[7]])}\n`);
    }
    process.stdout.write(`(${proof.laneSamples} samples)\n`);
  }
  process.stdout.write(`clips on Source tracks (ghosts): ${JSON.stringify(proof.sourceClips ?? null)}\n`);
  for (const sel of proof.selections ?? []) process.stdout.write(`selectTrack ${JSON.stringify(sel.args)} @${Number(sel.beat).toFixed(3)} ok=${sel.ok}\n`);
  if (proof.stray) process.stdout.write(`stray track slots with clips: ${JSON.stringify((proof.stray.slots ?? []).filter((slot) => slot?.hasClip))} feedFire=${proof.stray.feedFire ?? 'ok'}\n`);
  for (const call of proof.switchCalls ?? []) {
    process.stdout.write(`switch ${String(call.args)} @${Number(call.beat).toFixed(3)} ok=${call.ok} ${call.ms}ms ${call.error ?? ''}\n`);
  }
  for (const event of proof.switchEvents ?? []) {
    process.stdout.write(`${event.type} @${Number(event.beat).toFixed(3)} ${JSON.stringify({ ...event, type: undefined, beat: undefined })}\n`);
  }
  process.stdout.write(`\nartifact: ${ARTIFACT}\n`);
} catch (error) {
  process.stderr.write(`${error.message}\n`);
  process.exitCode = 2;
}
