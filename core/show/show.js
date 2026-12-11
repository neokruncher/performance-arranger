import { AdapterError, serializeError } from '../adapter/adapter.js';
import { compileSong } from '../compile/compile.js';
import { createRuntimeBindings } from '../sched/reconcile.js';
import { HudEventLog } from '../sched/events.js';
import { PerformanceEngine } from '../sched/state-machine.js';
import { NextSongCache } from './cache.js';
import { ShowPrintController } from './print.js';
import { TransitionCoordinator } from './transition.js';

export const SHOW_STATES = Object.freeze([
  'Idle', 'Running', 'Paused', 'Transitioning', 'Holding', 'Complete',
]);

// A lane mute is offered while a Song engine plays, paused or holding —
// never mid-transition, when the routing pass owns the lanes.
const LANE_MUTE_STATES = Object.freeze(['Running', 'Paused', 'Holding']);

// The loop lanes (`ARR-L*`) a Song Source records and plays on.
function laneMuteTracks(bindings, source) {
  const laneIds = bindings?.sources?.[source]?.laneIds ?? [];
  const lanes = bindings?.rig?.loopLanes ?? [];
  return laneIds.map((id) => lanes.find((lane) => lane.id === id)?.track).filter(Boolean);
}

async function writeLaneMutes(adapter, source, tracks, muted) {
  for (const track of tracks) {
    const readback = await adapter.configureTrack(track, { muted });
    if (readback?.muted !== muted) {
      throw new AdapterError('show.lane_mute_readback', 'The lane mute did not read back', {
        source,
        track,
        muted,
        readback: readback?.muted,
      });
    }
  }
}

function cloneSchedulerDiagnostic(diagnostic) {
  return {
    ...diagnostic,
    decisionMetrics: {
      ...diagnostic.decisionMetrics,
      bins: [...diagnostic.decisionMetrics.bins],
    },
    errors: diagnostic.errors.map((error) => ({ ...error })),
    captureNameFailures: (diagnostic.captureNameFailures ?? []).map((failure) => ({ ...failure })),
  };
}

export class ShowEngine {
  constructor({
    adapter,
    show,
    hud = new HudEventLog(),
    countInBars = 1,
    printEnabled = false,
    clock,
    fixedSetup,
    setupMetrics = { phases: {}, transitionPreparationMs: [], transitionPhases: [] },
    completedCapturesBySong = {},
    occupiedCaptureSlotsBySong = {},
    startSongIndex = 0,
    onBridgeFailure = async () => undefined,
    monotonicNow,
    // K4: reads the saved Set's Rack variations for the transition's read-back.
    savedVariations,
  }) {
    if (fixedSetup?.plan?.kind !== 'fixed-rig') {
      throw new AdapterError(
        'show.fixed_setup',
        'ShowEngine requires prepared fixed-Rig provisioning output',
      );
    }
    this.adapter = adapter;
    this.show = show;
    this.hud = hud;
    this.countInBars = countInBars;
    this.printEnabled = printEnabled;
    this.fixedSetup = fixedSetup;
    this.setupMetrics = setupMetrics;
    this.completedCapturesBySong = completedCapturesBySong;
    this.occupiedCaptureSlotsBySong = occupiedCaptureSlotsBySong;
    this.onBridgeFailure = onBridgeFailure;
    this.monotonicNow = monotonicNow;
    this.cache = new NextSongCache({
      show,
      compile: (song) => compileSong(song, { schemaVersion: 2, rig: show.rig }),
      slotBanks: fixedSetup.slotBanks,
      bind: (compiled, bank) => createRuntimeBindings(compiled, {
        songBank: bank,
        bindingTable: fixedSetup.bindingTable,
        rigPlan: fixedSetup.plan,
      }),
      startIndex: startSongIndex,
    });
    this.transition = new TransitionCoordinator({ adapter, hud, savedVariations });
    const printTrack = fixedSetup.plan.tracks
      .find(({ role }) => role === 'Show-Print')?.expectedName;
    this.print = new ShowPrintController({
      adapter,
      clock,
      ...(printTrack ? { track: printTrack, prepared: true } : {}),
    });
    this.state = 'Idle';
    this.currentEngine = null;
    this.currentPrintReservation = null;
    // E4: the finalized print of the run just ended — `{track, slot, name}` —
    // kept so the performer can hear it again. `finishShow` used to await
    // `finalizeCurrentPrint()` and throw the reservation away.
    this.lastPrint = null;
    this.listeningPrint = null;
    this.waiting = false;
    this.forceAdvance = false;
    this.transitionPending = false;
    this.pendingTransition = null;
    this.transitionError = null;
    this.finalizationPhase = null;
    this.lastStateBeat = undefined;
    this.songDiagnostics = [];
    this.diagnosedEngines = new WeakSet();
    this.pausedFrom = null;
    this.pausedCaptureMetronome = false;
    this.panicked = false;
    this.initialStartFailed = false;
    // S2f: the performer's monitor overlay — one MIDI Source Bank id or null,
    // any audio ids. Recorded here so every Song engine inherits it (Start
    // keeps it, a Song transition keeps it); applied through the running
    // engine's own MonitorController so its writes serialize per bank with
    // the plan's and the capture overlay's. Stop drops it.
    this.performerMonitor = { midi: null, audio: [] };
    // Maintainer, 2026-09-25/30: the performer's lane mutes — Song Source aliases
    // whose loop lanes (`ARR-L*`, never the Source track, so the monitor rail
    // and live playing are untouched) are muted. One tap mutes, a second
    // un-mutes; Stop, Panic and the end of the Show clear them, and a Song
    // transition retires them because its routing pass rewrites every lane
    // the outgoing Song used. The mute ends with the Song.
    this.laneMutes = new Set();
    this.performerSources = Object.fromEntries(fixedSetup.plan.tracks
      .filter(({ role, captureInputRouting }) => role === 'Source' && captureInputRouting)
      .map((spec) => [spec.alias, {
        track: spec.expectedName,
        sourceBankId: spec.alias,
        captureInputRouting: spec.captureInputRouting,
        ...(spec.captureInputSubRouting
          ? { captureInputSubRouting: spec.captureInputSubRouting }
          : {}),
        ...(spec.idleInputRouting ? { idleInputRouting: spec.idleInputRouting } : {}),
      }]));
  }

  performerOpenIds() {
    const { midi, audio } = this.performerMonitor;
    return [...(midi ? [midi] : []), ...audio];
  }

  // S2f: replace the performer overlay. Before Start, or between Songs, the
  // selection is only recorded — the next Song engine starts holding it. With
  // a Song engine live (Running, Paused, Holding) the write goes through its
  // controller and only the banks whose effective state changed are written;
  // a gate the plan holds open is never closed. Each id must be a Source
  // with a prepared capture route: the overlay can only open what a capture
  // could.
  async selectPerformerMonitor({ midi = null, audio = [] } = {}) {
    if (midi !== null && !(typeof midi === 'string' && midi)) {
      throw new AdapterError('show.monitor_selection', 'performer MIDI selection must be one Source id or null', { midi });
    }
    if (!Array.isArray(audio) || audio.some((id) => !(typeof id === 'string' && id))) {
      throw new AdapterError('show.monitor_selection', 'performer audio selection must be a list of Source ids', { audio });
    }
    for (const id of [...(midi ? [midi] : []), ...audio]) {
      if (!this.performerSources[id]) {
        throw new AdapterError('show.monitor_source', `${id} is not a Source with a prepared capture input`, { id });
      }
    }
    const selection = { midi, audio: [...new Set(audio)] };
    this.performerMonitor = selection;
    const engine = this.currentEngine;
    if (!engine || engine.disposed || ['Idle', 'Complete'].includes(this.state)) {
      return { ...selection, audio: [...selection.audio], applied: [] };
    }
    const result = await engine.monitor.selectPerformer(selection);
    // Monitor focus (maintainer, 2026-09-18): once the gates are written, a MIDI
    // pick moves Live's selection to its track — the last command wins, so
    // Push follows the performer back to the piano over a drum take. A
    // cleared selection (Stop, Restart) leaves Push where it is. Before Start
    // there is no engine; the runtime's direct path focuses for that case.
    if (midi) engine.focusPerformerSource(midi);
    return { midi: result.midi, audio: [...result.audio], applied: result.applied };
  }

  // Maintainer, 2026-09-25/30: mute or un-mute one Song Source's loop lanes while
  // a Song plays. Every lane the Source owns is written and read back; the
  // set only changes once they all agree, so the HUD never shows a mute Live
  // does not have.
  async setLaneMute(source, muted) {
    if (!(typeof source === 'string' && source)) {
      throw new AdapterError('show.lane_mute', 'A lane mute names one Source', { source });
    }
    if (typeof muted !== 'boolean') {
      throw new AdapterError('show.lane_mute', 'A lane mute is true or false', { source, muted });
    }
    const engine = this.currentEngine;
    if (!engine || engine.disposed || !LANE_MUTE_STATES.includes(this.state) || this.transitionPending) {
      throw new AdapterError('show.lane_mute_state', 'Lane mute is available while a Song is playing', {
        source,
        state: this.state,
      });
    }
    const tracks = laneMuteTracks(this.cache.current.bindings, source);
    if (!tracks.length) {
      throw new AdapterError('show.lane_mute_source', `${source} has no loop lane in this Song`, { source });
    }
    await writeLaneMutes(this.adapter, source, tracks, muted);
    if (muted) this.laneMutes.add(source);
    else this.laneMutes.delete(source);
    return { source, muted, tracks };
  }

  // Stop, Panic and the end of the Show un-mute every lane the performer
  // muted. Best-effort per Source: a write that fails keeps that Source in
  // the set, so the HUD still shows it muted, and is reported, never thrown —
  // the terminal path it rides must still land.
  async clearLaneMutes() {
    const bindings = this.cache.current?.bindings;
    for (const source of [...this.laneMutes]) {
      try {
        await writeLaneMutes(this.adapter, source, laneMuteTracks(bindings, source), false);
        this.laneMutes.delete(source);
      } catch (error) {
        const beat = this.lastStateBeat ?? 0;
        this.hud.emit('error', serializeError(error, {
          defaultCode: 'show.lane_mute_clear',
          defaultMessage: `${source} could not be un-muted`,
        }), beat);
      }
    }
  }

  // S2f: the Source Bank ids the show itself holds open right now — an
  // authored Monitor On or an active capture window — for the HUD's
  // lit-but-locked cells. Nothing is held once the Show is over.
  plannedMonitorBanks() {
    const engine = this.currentEngine;
    if (!engine || engine.disposed || ['Idle', 'Complete'].includes(this.state)) return [];
    return [...engine.monitor.plannedOpenBanks()];
  }

  async setState(state, payload = {}, observedBeat) {
    if (!SHOW_STATES.includes(state)) throw new AdapterError('show.state', `unknown show state: ${state}`);
    this.state = state;
    this.lastStateBeat = Number.isFinite(observedBeat)
      ? observedBeat
      : (await this.adapter.getTransport()).beats;
    this.hud.emit('showState', { state, ...payload }, this.lastStateBeat);
    return this.state;
  }

  transitionMode() {
    return this.cache.current.compiled.song.transition;
  }

  dispose() {
    // F7b: an outgoing Show must release its song engine's transport
    // listeners and scheduled work when the runtime replaces or clears it.
    // Idempotent and safe on a never-started Show.
    this.currentEngine?.dispose();
    this.currentEngine = null;
    this.initialStartFailed = false;
    // A prequeued transition stop for a song that never executed would
    // otherwise sit in the coordinator's map for the life of the Show.
    this.transition?.prequeuedStops?.clear();
  }

  async makeSongEngine(entry) {
    const transition = entry.compiled.song.transition;
    return new PerformanceEngine({
      adapter: this.adapter,
      compiled: entry.compiled,
      bindings: entry.bindings,
      hud: this.hud,
      onPartComplete: async ({ partId }) => (
        transition.mode === 'autoAfterPart' && transition.partId === partId
          ? 'complete'
          : undefined
      ),
      onStateChange: async ({ state, beat, engine }) => this.onSongState(state, engine, beat),
      onFinalBoundaryApproach: async () => {
        // F9c (maintainer, 2026-09-01): a wait-for-Continue song must NOT stop its
        // lanes at the final boundary — the performer's loop is the whole
        // point of the hold, and cutting it there left the show silent for
        // the entire wait. The stop is deferred to the Continue tap, where
        // the transition's own capture-guarded stop path issues it (song
        // change and show end alike). Auto transitions keep the prequeued,
        // bar-quantized boundary stop: nothing waits for them.
        if (transition.mode === 'wait') return [];
        const incoming = this.cache.next;
        return this.transition.prequeueStop(
          entry.bindings,
          incoming,
          new Set(this.occupiedCaptureSlotsBySong[incoming?.songId] ?? []),
        );
      },
      completedCaptureActionIds: this.completedCapturesBySong[entry.songId] ?? [],
      onBridgeFailure: (error) => this.onBridgeFailure(error),
      performerSources: this.performerSources,
      ...(this.monotonicNow ? { monotonicNow: this.monotonicNow } : {}),
    });
  }

  async startEntry(entry) {
    if (this.panicked) {
      throw new AdapterError('show.panicked', 'The Show was stopped by Panic; use Reset or Start');
    }
    const incomingEngine = await this.makeSongEngine(entry);
    this.currentEngine = incomingEngine;
    this.currentPrintReservation = null;
    // E4: a run starting is the end of listening to the last one. `provision`
    // below re-mutes as the backstop; this also stops the clip.
    await this.stopListeningToLastPrint();
    try {
      // S2f: the incoming engine takes over the performer overlay before it
      // plays — Start keeps the rail's selection and a Song transition keeps
      // it. The transition's routing pass already ORed these banks open, so
      // the write here is the controller adopting them (one read-back per
      // held bank), never a close.
      if (this.performerOpenIds().length > 0) {
        await incomingEngine.monitor.selectPerformer(this.performerMonitor);
      }
      if (this.printEnabled) await this.print.provision();
      await incomingEngine.start({
        countInBars: this.countInBars,
        applyTempo: false,
      });
    } catch (error) {
      // S5H (Live 12.4.5): Live may emit transport samples while its play
      // read-back is still pending. Drain any song work those samples began
      // before transition rollback stops the lanes; otherwise an orphaned
      // capture callback can land after rollback and falsely revive Running.
      await incomingEngine.dispose();
      if (this.currentEngine === incomingEngine) this.currentEngine = null;
      throw error;
    }
    if (this.printEnabled) {
      this.currentPrintReservation = this.print.reserve(entry.compiled).then(
        (reservation) => ({ reservation }),
        (error) => ({ error }),
      );
    }
    await this.setState('Running', { songId: entry.songId });
    return this.currentEngine;
  }

  // E5: a terminal path that is not `finishShow` or a song advance settles the
  // pending name on a short leash rather than finalizing — a Panic must not
  // wait ten seconds for a clip that may never appear. A nameless print is the
  // one nobody can use later, which is what makes E4's listen-back worth
  // anything.
  async settlePrintName() {
    if (!this.printEnabled || !this.currentPrintReservation) return null;
    const pending = this.currentPrintReservation;
    this.currentPrintReservation = null;
    const { reservation, error } = await pending;
    if (error) return null;
    const settled = await this.print.settleName(reservation);
    this.lastPrint = { ...settled, songId: this.cache.current?.songId ?? null };
    return settled;
  }

  async finalizeCurrentPrint() {
    if (!this.currentPrintReservation) return null;
    const pending = this.currentPrintReservation;
    this.currentPrintReservation = null;
    const { reservation, error } = await pending;
    if (error) throw error;
    const finalized = await this.print.finalize(reservation);
    // E4: keep where the take landed. At a mid-set song change this is the
    // Song that just ended, which is the one worth hearing again either way.
    this.lastPrint = finalized ? { ...finalized, songId: this.cache.current?.songId ?? null } : null;
    return finalized;
  }

  // E4 (maintainer at the rig, 2026-09-15): "after stop i want it to stop. but IF I
  // want to listen again restart the loop from top." At Complete the only face
  // was RESTART SONG, which calls `resetSong` and DELETES this Song's takes —
  // the one control offered at the moment the performer wants to study the
  // take destroyed it.
  async listenToLastPrint() {
    if (!this.printEnabled) {
      throw new AdapterError(
        'show_print.disabled',
        'This Set has no whole-song print lane to play back',
      );
    }
    if (this.state !== 'Complete') {
      throw new AdapterError(
        'show_print.not_complete',
        'Hearing the take again is offered once the Song has finished',
        { state: this.state },
      );
    }
    if (!this.lastPrint) {
      throw new AdapterError('show_print.no_take', 'There is no recorded take to play back');
    }
    this.listeningPrint = await this.print.listen(this.lastPrint);
    return { ...this.listeningPrint, listening: true };
  }

  // Stopping is always safe to ask for: it re-mutes whether or not this Show
  // believes it started anything, so a listen that outlived a reload is caught.
  async stopListeningToLastPrint() {
    const listening = this.listeningPrint;
    this.listeningPrint = null;
    if (!this.printEnabled || !listening) return null;
    await this.print.silence(listening);
    return { ...listening, listening: false };
  }

  async start() {
    if (this.state !== 'Idle') throw new AdapterError('show.start_state', 'show must be Idle to start');
    this.panicked = false;
    this.initialStartFailed = false;
    const incoming = this.cache.current;
    return this.executeFixedTransition({ outgoing: null, incoming, advanceCache: false });
  }

  async onSongState(state, engine, beat) {
    if (engine !== this.currentEngine && this.currentEngine !== null) return;
    const isFinalPart = engine.currentPartIndex >= engine.compiled.parts.length - 1;
    if (state === 'Holding' && isFinalPart && this.transitionMode().mode === 'wait') {
      await this.enterWait(beat);
    } else if (state === 'Complete') {
      if (this.forceAdvance) {
        this.forceAdvance = false;
        await this.advanceSong(beat);
      } else if (this.transitionMode().mode === 'wait') {
        await this.enterWait(beat);
      } else {
        await this.advanceSong(beat);
      }
    }
  }

  // F9c: a wait-mode song keeps its lanes playing through the hold, so the
  // stop its final boundary skipped is issued HERE, on the same reserved
  // Stop Button rows — bar-quantized — that every auto transition uses, and
  // consumed by the transition coordinator's existing prequeued-stop path.
  // The immediate stopTrackNow fallback is NOT usable for this: the F9R gate
  // proved Live does not report a negative playing_slot_index for a looping
  // lane clip before the read-back times out, and the s03 -> s04 transition
  // rolled back to Holding. Quantized also exits the loop on a bar, which is
  // what the performer wants anyway.
  async queueDeferredWaitStop() {
    const outgoing = this.cache.current;
    if (outgoing?.compiled?.song?.transition?.mode !== 'wait') return undefined;
    if (!outgoing.bindings?.songId) return undefined;
    const incoming = this.cache.next;
    return this.transition.prequeueStop(
      outgoing.bindings,
      incoming,
      new Set(this.occupiedCaptureSlotsBySong[incoming?.songId] ?? []),
    );
  }

  async enterWait(beat) {
    if (this.waiting) return;
    this.waiting = true;
    // C11 F2: a wait-for-Continue hold IS holding — classifying it as
    // Transitioning made the Pause gate refuse the exact state it names.
    await this.setState('Holding', {
      songId: this.cache.current.songId,
      mode: 'wait',
    }, beat);
  }

  async finishShow() {
    this.captureSongDiagnostics();
    this.finalizationPhase = 'print';
    await this.finalizeCurrentPrint();
    // E4: when the Song stops, stop. Live's fixed-length record relaunches the
    // finished clip into looping playback on its own, so without this the
    // whole-song take went on looping (muted) after Complete. See print.js
    // `stop` for why the end of the show is safe where a transition is not.
    if (this.printEnabled) await this.print.stop();
    this.finalizationPhase = 'fixed-pool-stop';
    await this.transition.finish(this.cache.current.bindings);
    await this.clearLaneMutes();
    this.finalizationPhase = 'show-state';
    await this.setState('Complete');
    this.finalizationPhase = 'complete';
    this.transitionPending = false;
    return this.state;
  }

  async advanceSong(beat) {
    if (this.transitionPending) return this.state;
    this.transitionPending = true;
    const outgoing = this.cache.current;
    if (!this.cache.next) return this.finishShow();
    await this.setState('Transitioning', {
      from: outgoing.songId,
      to: this.cache.next.songId,
      mode: outgoing.compiled.song.transition.mode,
    }, beat);
    const transitionBeat = this.lastStateBeat;
    this.captureSongDiagnostics();
    await this.finalizeCurrentPrint();
    const incoming = this.cache.next;
    return this.executeFixedTransition({
      outgoing,
      incoming,
      advanceCache: true,
      stateAlreadySet: true,
      transitionBeat,
    });
  }

  async executeFixedTransition({
    outgoing,
    incoming,
    advanceCache,
    stateAlreadySet = false,
    transitionBeat,
  }) {
    const preparationStartedAt = performance.now();
    this.transitionPending = true;
    if (!stateAlreadySet) {
      await this.setState('Transitioning', {
        from: outgoing?.songId ?? null,
        to: incoming.songId,
        mode: outgoing?.compiled?.song?.transition?.mode ?? 'start',
      }, transitionBeat);
      transitionBeat = this.lastStateBeat;
    }
    const previousEngine = this.currentEngine;
    // The routing pass rewrites every lane the outgoing Song used — muted
    // where the incoming Song leaves it unbound, open where it binds it — so
    // the performer's lane mutes end here, whether the transition lands or
    // rolls back (rollback stops every lane).
    this.laneMutes.clear();
    try {
      await this.transition.execute({
        outgoing,
        incoming,
        beat: transitionBeat,
        allowedOccupiedSlots: new Set(this.occupiedCaptureSlotsBySong[incoming.songId] ?? []),
        startIncoming: () => this.startEntry(incoming),
        performerOpen: new Set(this.performerOpenIds()),
      });
      if (advanceCache) {
        const advanced = this.cache.advance();
        if (advanced !== incoming) {
          throw new AdapterError('show.cache_advance', 'next-song cache changed during transition');
        }
      }
      this.pendingTransition = null;
      this.transitionError = null;
      this.transitionPending = false;
      this.initialStartFailed = false;
      this.setupMetrics.transitionPreparationMs.push(
        this.transition.lastMetrics?.preparationMs ?? performance.now() - preparationStartedAt,
      );
      this.setupMetrics.transitionPhases.push(structuredClone(this.transition.lastMetrics));
      return this.state;
    } catch (error) {
      const initialFailure = outgoing === null && previousEngine === null;
      if (this.currentEngine !== previousEngine) await this.currentEngine?.dispose();
      this.currentEngine = previousEngine;
      this.pendingTransition = initialFailure ? null : { outgoing, incoming, advanceCache };
      this.transitionError = error;
      this.transitionPending = false;
      this.initialStartFailed = initialFailure;
      this.setupMetrics.transitionPreparationMs.push(
        this.transition.lastMetrics?.preparationMs ?? performance.now() - preparationStartedAt,
      );
      this.setupMetrics.transitionPhases.push(structuredClone(this.transition.lastMetrics));
      const failure = serializeError(error, {
        defaultCode: 'transition.failed',
        defaultMessage: 'Song transition failed',
      });
      const beat = (await this.adapter.getTransport()).beats;
      this.hud.emit('error', {
        ...failure,
        ...(initialFailure ? { recoveryAction: 'reset' } : {}),
      }, beat);
      if (initialFailure) {
        await this.setState('Idle', {
          transitionFailed: true,
          to: incoming.songId,
          recoveryAction: 'reset',
        }, beat);
        throw error;
      }
      await this.setState('Holding', { transitionFailed: true, to: incoming.songId }, beat);
      return this.state;
    }
  }

  async retryTransition() {
    if (this.state !== 'Holding' || !this.pendingTransition) {
      throw new AdapterError('show.retry_state', 'Retry requires a failed transition in Holding');
    }
    return this.executeFixedTransition(this.pendingTransition);
  }

  async continue() {
    if (this.state === 'Holding' && this.pendingTransition) return this.retryTransition();
    if (this.state === 'Running' && this.currentEngine?.state === 'Holding') {
      return this.currentEngine.continue();
    }
    if (!this.waiting || !['Holding', 'Transitioning'].includes(this.state)) {
      throw new AdapterError('show.continue_state', 'Continue requires a waiting song transition');
    }
    this.waiting = false;
    await this.queueDeferredWaitStop();
    if (this.currentEngine.state === 'Holding') {
      this.forceAdvance = true;
      await this.currentEngine.continue();
    } else {
      await this.advanceSong();
    }
    return this.state;
  }

  hold() {
    return this.currentEngine?.hold()
      ?? Promise.reject(new AdapterError('show.not_running', 'There is no active song'));
  }

  skip() {
    return this.currentEngine?.skip()
      ?? Promise.reject(new AdapterError('show.not_running', 'There is no active song'));
  }

  cancelRecording() {
    return this.currentEngine?.cancelRecording()
      ?? Promise.reject(new AdapterError('show.not_running', 'There is no active song'));
  }

  reRecordLast() {
    return this.currentEngine?.reRecordLast()
      ?? Promise.reject(new AdapterError('show.not_running', 'There is no active song'));
  }

  async pause() {
    if (!['Running', 'Holding'].includes(this.state)) {
      if (this.state === 'Paused') {
        throw new AdapterError('show.pause_state', 'The Show is already paused; use Resume');
      }
      throw new AdapterError(
        'show.pause_state',
        'Pause is available only while a Song is running or holding',
      );
    }
    if (this.transitionPending) {
      throw new AdapterError(
        'show.pause_transition',
        'Pause is unavailable while the next Song is being prepared; wait for Ready',
      );
    }
    const stopped = await this.adapter.stop();
    if (stopped !== false) {
      throw new AdapterError('transport.stop_readback', 'Pause could not stop Live transport');
    }
    this.pausedCaptureMetronome = Boolean(this.currentEngine?.captureMetronomeActive);
    if (this.pausedCaptureMetronome) {
      const metronome = await this.adapter.setMetronome(false);
      if (metronome !== false) {
        throw new AdapterError('metronome.readback', 'Pause could not disable the capture click');
      }
      this.currentEngine.captureMetronomeActive = false;
    }
    this.pausedFrom = this.state;
    await this.setState('Paused', { from: this.pausedFrom });
    return this.state;
  }

  async resume() {
    if (this.state !== 'Paused') {
      throw new AdapterError('show.resume_state', 'Resume requires a paused Show');
    }
    if (this.pausedCaptureMetronome) {
      const metronome = await this.adapter.setMetronome(true);
      if (metronome !== true) {
        throw new AdapterError('metronome.readback', 'Resume could not restore the capture click');
      }
      if (this.currentEngine) this.currentEngine.captureMetronomeActive = true;
    }
    const resumed = typeof this.adapter.continuePlaying === 'function'
      ? await this.adapter.continuePlaying()
      : await this.adapter.play();
    if (resumed !== true) {
      if (this.pausedCaptureMetronome) {
        await this.adapter.setMetronome(false);
        if (this.currentEngine) this.currentEngine.captureMetronomeActive = false;
      }
      throw new AdapterError('transport.play_readback', 'Resume could not start Live transport');
    }
    this.pausedCaptureMetronome = false;
    const target = ['Running', 'Holding'].includes(this.pausedFrom) ? this.pausedFrom : 'Running';
    this.pausedFrom = null;
    await this.setState(target, { resumed: true });
    return this.state;
  }

  async panic() {
    // C11 F2: Panic is terminal from every state, holds included. Clear the
    // wait, latch against any in-flight transition starting a new engine,
    // silence the engine, stop the Live transport, and land
    // stopped-restartable.
    if (!this.currentEngine && !this.waiting && !this.initialStartFailed) {
      throw new AdapterError('show.not_running', 'There is no active song');
    }
    this.waiting = false;
    this.pendingTransition = null;
    this.panicked = true;
    this.transition?.prequeuedStops?.clear();
    const result = this.currentEngine ? await this.currentEngine.panic() : null;
    const stopped = await this.adapter.stop();
    if (stopped !== false) {
      throw new AdapterError('transport.stop_readback', 'Panic could not stop Live transport');
    }
    await this.clearLaneMutes();
    this.transitionPending = false;
    this.pausedFrom = null;
    this.pausedCaptureMetronome = false;
    this.initialStartFailed = false;
    this.captureSongDiagnostics();
    // E5: Panic is terminal, and a print it ends must still be identifiable.
    await this.settlePrintName();
    await this.setState('Complete', { panicked: true });
    return result ?? { transportPlaying: false, tracksStopped: true };
  }

  async stop() {
    if ((this.state === 'Idle' && !this.initialStartFailed) || this.state === 'Complete') {
      throw new AdapterError('show.stop_state', 'Stop requires an active Show');
    }
    await this.currentEngine?.panic();
    if (this.currentEngine) {
      // Series CY3, decision 6: Stop does its work once. Panic above sent the
      // Set-wide stop and disarmed every lane, so finish neither re-reads the
      // capture slots nor re-stops or re-disarms; it idles only the Sources
      // the Song used, any the performer holds (S2f: Stop drops them), and -
      // for a Stop inside a transition, after the incoming Song's routing
      // pass and before the cache advances (CY3 review ruling) - the
      // incoming Song's.
      const { bindings } = this.cache.current;
      this.transition.prequeuedStops.delete(bindings.songId);
      const performerBanks = [this.performerMonitor?.midi, ...(this.performerMonitor?.audio ?? [])]
        .filter(Boolean);
      const incomingBindings = this.transitionPending ? this.cache.next?.bindings : undefined;
      await this.transition.finish(bindings, { stopped: true, performerBanks, incomingBindings });
      await this.clearLaneMutes();
    }
    await this.adapter.stop();
    this.waiting = false;
    this.transitionPending = false;
    this.pausedFrom = null;
    this.pausedCaptureMetronome = false;
    this.initialStartFailed = false;
    // S2f: Stop drops the overlay; the finish above idled every Source.
    this.performerMonitor = { midi: null, audio: [] };
    // E5: Stop is terminal, and Restart Song and Restart Set both come through
    // here, so the four paths that used to leave a nameless print are covered.
    await this.settlePrintName();
    await this.setState('Complete', { stopped: true });
    return this.state;
  }

  triggerAsset(alias) {
    return this.currentEngine?.triggerAsset(alias)
      ?? Promise.reject(new AdapterError('show.not_running', 'There is no active song'));
  }

  manualParamChange(target, value) {
    return this.currentEngine?.manualParamChange(target, value)
      ?? Promise.reject(new AdapterError('show.not_running', 'There is no active song'));
  }

  snapshot() {
    const completed = this.songDiagnostics.map(cloneSchedulerDiagnostic);
    const current = this.currentEngine && !this.diagnosedEngines.has(this.currentEngine)
      ? [{
        songId: this.cache.current.songId,
        ...this.currentEngine.scheduler.diagnostics(),
      }]
      : [];
    const runtimeError = this.currentEngine?.runtimeError;
    return {
      state: this.state,
      songId: this.cache.current.songId,
      nextSongId: this.cache.next?.songId ?? null,
      waiting: this.waiting,
      pausedFrom: this.pausedFrom,
      pausedCaptureMetronome: this.pausedCaptureMetronome,
      songState: this.currentEngine?.state ?? null,
      // E4: what the performer can hear again, and whether it is playing.
      lastPrint: this.lastPrint
        ? {
          track: this.lastPrint.track,
          slot: this.lastPrint.slot,
          name: this.lastPrint.name,
          take: this.lastPrint.take,
          songId: this.lastPrint.songId ?? null,
        }
        : null,
      listeningToPrint: Boolean(this.listeningPrint),
      laneMutes: [...this.laneMutes],
      finalizationPhase: this.finalizationPhase,
      transitionFinishPhase: this.transition.finishPhase,
      runtimeError: runtimeError ? serializeError(runtimeError, {
        defaultCode: 'engine.runtime',
        defaultMessage: 'Song engine failed',
      }) : null,
      transitionError: this.transitionError ? serializeError(this.transitionError, {
        defaultCode: 'transition.failed',
        defaultMessage: 'Song transition failed',
      }) : null,
      metrics: {
        songs: [...completed, ...current],
        setup: {
          activationMs: this.setupMetrics.activationMs,
          phases: { ...this.setupMetrics.phases },
          transitionPreparationMs: [...this.setupMetrics.transitionPreparationMs],
          transitionPhases: structuredClone(this.setupMetrics.transitionPhases),
        },
      },
    };
  }

  captureSongDiagnostics() {
    if (!this.currentEngine || this.diagnosedEngines.has(this.currentEngine)) return;
    this.songDiagnostics.push({
      songId: this.cache.current.songId,
      ...this.currentEngine.scheduler.diagnostics(),
    });
    this.diagnosedEngines.add(this.currentEngine);
  }
}
