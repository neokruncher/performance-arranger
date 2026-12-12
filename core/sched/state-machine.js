import { AdapterError } from '../adapter/adapter.js';
import { clickWindows } from '../model/click-windows.js';
import { nextBarBeat } from '../adapter/meter-grid.js';
import { AssetLauncher } from '../assets/assets.js';
import { EPSILON_BEATS, LOOKAHEAD_BEATS, OVERDUB_SWITCH_LEAD_BEATS } from './constants.js';
import { HudEventLog, PERFORMANCE_STATES } from './events.js';
import { MonitorController } from './monitor.js';
import { reconcileState, createRuntimeBindings } from './reconcile.js';
import { RecoveryController } from './recovery.js';
import { Scheduler } from './scheduler.js';
import { VariantBuilder } from './variants.js';
import { SHOW_PRINT_TRACK } from '../show/print.js';

// Live's metronome clicks from the first beat AFTER the enable is processed,
// so the enable must complete inside the beat before the lead-in downbeat:
// any earlier clicks in the preceding bar, any later silences lead-in beat 1.
// Half a beat leaves bridge latency headroom on both sides.
const CAPTURE_METRONOME_ENABLE_LEAD_BEATS = 0.5;
// A capture gate restores half a beat after its take, clear of the boundary.
const CAPTURE_MONITOR_CLOSE_CLEARANCE_BEATS = 0.5;
// H3 (Series H, the maintainer 2026-09-15): a MIDI Source's input opens a dotted 1/8
// note (0.75 beat) before its take's bar line and closes a 1/32 note (0.125
// beat) after it ends. Boots 23–24: a gate switch usually lands within ~20 ms
// of its beat, but once a Song one waits behind bar-line bridge traffic (188
// and 366 ms observed), so a 1/32 lead missed a downbeat each run. The maintainer's
// ruling, 2026-09-15: "on a four beat bar you usually have a hit per beat" —
// a whole-beat lead would double the hit on beat 4, so the lead sits between
// an 1/8 and a 1/4 note: it opens a quarter beat AFTER that hit, covers the
// waits observed, and lands away from the bar line's traffic.
const MIDI_HANDOVER_LEAD_BEATS = 0.75;
const MIDI_HANDOVER_CLOSE_BEATS = 0.125;

export class PerformanceEngine {
  constructor({
    adapter,
    compiled,
    bindings = createRuntimeBindings(compiled),
    sourceTracks,
    hud = new HudEventLog(),
    onPartComplete = async () => undefined,
    onStateChange = async () => undefined,
    onFinalBoundaryApproach = async () => undefined,
    onBridgeFailure = async () => undefined,
    completedCaptureActionIds = [],
    monotonicNow = () => performance.now(),
    // S2f: the Source Bank as the performer's rail addresses it — one gate
    // descriptor per bank id, beside the song's logical sources — so the
    // performer overlay (core/sched/monitor.js) resolves a bank id to the
    // same physical gate the plan's logical sources write.
    performerSources = {},
  }) {
    this.adapter = adapter;
    this.compiled = compiled;
    this.hud = hud;
    this.disposed = false;
    // A transport callback can already be awaiting Live when Start fails.
    // Keep the public log for diagnostics, but gate every song-owned emitter
    // synchronously once this engine is disposed so orphaned work cannot
    // revive the performer HUD after rollback.
    this.eventHud = {
      emit: (...args) => (this.disposed ? undefined : this.hud.emit(...args)),
    };
    this.bindings = bindings;
    this.assets = new AssetLauncher({
      adapter,
      assets: compiled.song.assets,
      bindings: this.bindings.assets,
      hud: this.eventHud,
    });
    const resolvedSourceTracks = sourceTracks ?? Object.fromEntries(
      Object.entries(this.bindings.sources ?? {}).map(([source, binding]) => [source, binding.track]),
    );
    this.monitor = new MonitorController({
      adapter,
      sourceInputs: { ...performerSources, ...this.bindings.sources },
      sourceTracks: resolvedSourceTracks,
      initialStates: Object.fromEntries(Object.entries(
        compiled.parts[0]?.entryState?.sources ?? {},
      ).map(([source, state]) => [source, state.monitor])),
      // The Song's own Sources: the transition's routing pass leaves exactly
      // these unmuted, so the performer overlay knows which mute to restore
      // when a held Source leaves it (maintainer at the rig, 2026-09-09).
      activeSources: Object.keys(this.bindings.sources ?? {}),
      now: monotonicNow,
    });
    this.scheduler = new Scheduler({
      adapter,
      compiled,
      bindings: this.bindings,
      hud: this.eventHud,
      assets: this.assets,
      monitor: this.monitor,
      completedCaptureActionIds,
    });
    // ODR (2026-10-01): no REC is fired while the overdub switch is on — a
    // take that starts under session record holds the off until it ends.
    this.scheduler.recordHold = () => this.overdub?.switchedOn === true;
    // Rig walk 2026-09-18: a deferred record's held dispatch is tracked like
    // a tick of its own, never awaited by the frame tick (see
    // Scheduler.dispatchRecordBatchDetached). Panic and dispose still drain
    // it, and a refused launch still reads as a runtime error on the HUD.
    this.scheduler.detachWork = (work, actionIds) => {
      void this.trackTransportTick(work, (error) => {
        // 2026-09-19: a Stop, Panic, Restart or timeout revokes a held
        // record on purpose; the refusal is the expected end of that work.
        const revoked = error?.code === 'slot.launch_revoked'
          || (Array.isArray(error?.details?.failures) && error.details.failures.length > 0
            && error.details.failures.every(({ code }) => code === 'slot.launch_revoked'));
        if (revoked) return;
        this.captureRuntimeError(
          error,
          { beats: Math.max(this.maxObservedBeats, 0) },
          'scheduler.record_dispatch',
          `deferred record dispatch failed: ${actionIds.join(', ')}`,
        );
      });
    };
    this.recovery = new RecoveryController({
      adapter,
      scheduler: this.scheduler,
      bindings: this.bindings,
      compiled,
      hud: this.eventHud,
    });
    // Series TV: the variants are built once after each take, from the
    // engine's tick and tracked like one (never awaited by the frame); a
    // build error is a journal line, not a performance failure. A re-record
    // rebuilds (decision 6).
    this.variants = new VariantBuilder({ adapter, bindings: this.bindings, hud: this.eventHud });
    this.variants.track = (work) => this.trackTransportTick(work, (error) => {
      this.captureRuntimeError(error, { beats: Math.max(this.maxObservedBeats, 0) }, 'variant.build', 'variant build failed');
    });
    this.scheduler.variants = this.variants;
    this.recovery.onRerecordSwapped = (source, loop) => this.variants.register(source, loop);
    this.state = 'Idle';
    this.currentPartIndex = 0;
    this.holdRequested = false;
    this.unsubscribeTick = null;
    this.unsubscribeQueueTick = null;
    this.unsubscribeTimedTick = null;
    this.queueTickWork = new Set();
    this.transportTickWork = new Set();
    this.runtimeError = null;
    this.captureMetronomeActive = false;
    // High-water transport position. The engine's frame listener can be
    // starved in real Live and then deliver a tick carrying a transport
    // snapshot taken long before it ran — pre-play (beats 0) in the F8R
    // smoke. Decisions that SILENCE something must never act on a beat
    // the show has already passed, so they read this instead.
    this.maxObservedBeats = Number.NEGATIVE_INFINITY;
    this.capturePassages = [];
    this.stagedCaptureMetronomeEnables = new Map();
    this.captureMonitorPassages = new Map();
    this.stagedCaptureMonitorOpens = new Map();
    this.captureWindows = [];
    this.emittedCaptureCompletions = new Set();
    this.recordingTracks = [];
    // Series OD: the OVERDUB windows and what the switch has done so far.
    this.overdubWindows = [];
    this.overdub = {
      switchedOn: false, opened: new Set(), closed: new Set(), completed: new Set(), standingDisarmed: false, disarmedStanding: [],
      // An off Live is holding to the bar line: `{ window, deadline }`.
      offHeld: null,
    };
    this.onPartComplete = onPartComplete;
    this.onStateChange = onStateChange;
    this.onFinalBoundaryApproach = onFinalBoundaryApproach;
    this.onBridgeFailure = onBridgeFailure;
    this.bridgeTimeoutStreak = 0;
    this.bridgeFailureEscalated = false;
    this.finalBoundaryStopQueued = false;
    this.lastHudPosition = null;
  }

  async setState(state, payload = {}) {
    if (!PERFORMANCE_STATES.includes(state)) throw new AdapterError('engine.state', `unknown state ${state}`);
    if (this.disposed) return this.state;
    const beat = (await this.adapter.getTransport()).beats;
    if (this.disposed) return this.state;
    this.state = state;
    this.eventHud.emit('state', { state, ...payload }, beat);
    this.emitHudPosition({ beats: beat }, { force: true });
    if (this.disposed) return this.state;
    await this.onStateChange({ state, payload: { ...payload }, beat, engine: this });
    return this.state;
  }

  emitHudPosition(transport, { force = false } = {}) {
    if (this.disposed) return false;
    const beat = Number(transport?.beats);
    const part = this.compiled.parts[this.currentPartIndex];
    if (!Number.isFinite(beat) || !part) return false;
    const startBeat = this.scheduler.partStartBeat(this.currentPartIndex);
    const relative = beat - startBeat;
    const partBar = relative < 0
      ? 0
      : Math.min(part.bars, Math.max(1, Math.floor(relative / this.scheduler.barBeats) + 1));
    const key = `${this.state}:${this.currentPartIndex}:${partBar}`;
    if (!force && this.lastHudPosition === key) return false;
    this.lastHudPosition = key;
    const nextPart = this.compiled.parts[this.currentPartIndex + 1];
    this.eventHud.emit('position', {
      partId: part.id,
      partBar,
      partBars: part.bars,
      nextPartId: nextPart?.id ?? null,
      nextPartBars: nextPart?.bars ?? null,
    }, beat);
    return true;
  }

  async preflight() {
    await this.setState('Preflight');
    if (this.compiled.errors.length) {
      throw new AdapterError('preflight.compiled_errors', 'compiled plan contains errors', {
        errors: this.compiled.errors,
      });
    }
    await this.setState('Ready');
    return true;
  }

  captureRuntimeError(error, tickTransport, fallbackCode, fallbackMessage) {
    if (this.disposed) return;
    this.runtimeError ??= error;
    this.eventHud.emit('error', {
      code: error?.code ?? fallbackCode,
      message: error?.message ?? fallbackMessage,
    }, tickTransport.beats);
    // C11 F1: a wedged bridge must fail the performance over to a visibly
    // stopped state instead of running blind behind an error cue. Two
    // consecutive command timeouts (or a tripped-circuit fast-fail) escalate.
    const code = error?.code;
    if (code === 'adapter.timeout') this.bridgeTimeoutStreak += 1;
    else if (code !== 'adapter.unhealthy') this.bridgeTimeoutStreak = 0;
    const shouldEscalate = code === 'adapter.unhealthy' || this.bridgeTimeoutStreak >= 2;
    if (shouldEscalate && !this.bridgeFailureEscalated) {
      this.bridgeFailureEscalated = true;
      void Promise.resolve(this.onBridgeFailure(error)).catch(() => {});
    }
  }

  stopTransportTicks() {
    this.unsubscribeTick?.();
    this.unsubscribeQueueTick?.();
    this.unsubscribeTimedTick?.();
    this.unsubscribeTick = null;
    this.unsubscribeQueueTick = null;
    this.unsubscribeTimedTick = null;
  }

  trackTransportTick(work, onError, { queue = false } = {}) {
    const tracked = Promise.resolve(work)
      .catch(onError)
      .finally(() => {
        this.transportTickWork.delete(tracked);
        if (queue) this.queueTickWork.delete(tracked);
      });
    this.transportTickWork.add(tracked);
    if (queue) this.queueTickWork.add(tracked);
    return tracked;
  }

  async drainTransportTicks() {
    while (this.transportTickWork.size > 0 || this.queueTickWork.size > 0) {
      const pending = [...new Set([...this.transportTickWork, ...this.queueTickWork])];
      await Promise.allSettled(pending);
      for (const work of pending) this.queueTickWork.delete(work);
    }
  }

  async dispose() {
    // F7b: release everything this engine registered on the adapter so a
    // replaced or cleared performance cannot keep ticking behind its
    // successor. Idempotent and safe on a never-started engine.
    this.disposed = true;
    this.stopTransportTicks();
    this.cancelStagedCaptureMonitorOpens();
    this.variants.cancel();
    this.scheduler.cancelAll();
    await this.drainTransportTicks();
  }

  async complete(payload = {}) {
    // Review C1 (Series OD): a window still open at completion (a Skip on
    // the last Part) is closed first, best effort.
    if (this.overdub.switchedOn || this.overdub.standingDisarmed) {
      try {
        await this.closeOpenOverdubWindows(this.maxObservedBeats);
      } catch (error) {
        this.eventHud.emit('error', { code: error?.code ?? 'overdub.close', message: error?.message ?? 'an overdub window did not close' }, this.maxObservedBeats);
      }
    }
    // Completion can synchronously hand control to a show transition. Tear
    // down this song's transport work before that callback starts so print
    // finalization and incoming-song preparation cannot overlap stale queue,
    // ramp, or monitor work from the outgoing engine.
    this.scheduler.cancelAll();
    this.cancelStagedCaptureMonitorOpens();
    this.stopTransportTicks();
    // F9d: cancelAll silences the naming poll, so drain any take name still
    // pending before the show callback takes over. Best-effort by contract —
    // a cosmetic name never fails a performance.
    try {
      await this.scheduler.flushPendingCaptureNames();
    } catch {
      // recorded in scheduler diagnostics; never fatal
    }
    // Maintainer, 2026-09-18: `always` runs to the Song's last beat, which is the
    // boundary that completes it — no later tick disables the click, so the
    // Song's end does. Best-effort, like the names above.
    if (this.captureMetronomeActive) {
      try {
        await this.adapter.setMetronome(false);
      } catch {
        // the next Song's start disables it again before its first window
      }
      this.captureMetronomeActive = false;
      this.eventHud.emit('captureMetronomeOff', {}, Math.max(this.maxObservedBeats, 0));
    }
    await this.setState('Complete', payload);
    return this.state;
  }

  async start({ countInBars = 1, applyTempo = true } = {}) {
    if (this.state === 'Idle') await this.preflight();
    if (this.state !== 'Ready') throw new AdapterError('engine.start_state', 'engine is not Ready');
    if (!Number.isInteger(countInBars) || countInBars < 1) {
      throw new AdapterError('engine.count_in', 'count-in must be at least one bar');
    }
    // Series OD: an OVERDUB needs the switch; refuse before anything is armed.
    if (
      this.scheduler.events.some(({ kind }) => kind === 'overdubLoop')
      && typeof this.adapter.setSessionRecord !== 'function'
    ) {
      throw new AdapterError('overdub.unsupported', 'this adapter cannot overdub: no session record');
    }
    // Review C1: a switch left on by an earlier run must not greet the arms below.
    if (typeof this.adapter.getSessionRecord === 'function' && typeof this.adapter.setSessionRecord === 'function') {
      if ((await this.adapter.getSessionRecord()) === true) await this.adapter.setSessionRecord(false);
    }
    const recordings = this.scheduler.events.filter(({ kind, actionId }) => (
      kind === 'recordLoop' && !this.scheduler.completedCaptureActionIds.has(actionId)
    ));
    // Series TV: a take kept from an earlier run has its variants in their
    // slots already (Reset deletes them together); adopt them, or build.
    for (const event of this.scheduler.events) {
      if (event.kind === 'recordLoop' && this.scheduler.completedCaptureActionIds.has(event.actionId)) {
        this.variants.register(event.source, event.loop, { adopt: true });
      }
    }
    this.recordingTracks = [...new Set(recordings.map((event) => (
      this.bindings.loops[event.source]?.[event.loop]?.track
    )).filter(Boolean))];
    if (typeof this.adapter.armTracks === 'function') {
      const arms = await this.adapter.armTracks(this.recordingTracks, true);
      if (
        !Array.isArray(arms)
        || arms.length !== this.recordingTracks.length
        || arms.some(({ track, armed }, index) => (
          track !== this.recordingTracks[index] || armed !== true
        ))
      ) {
        throw new AdapterError('engine.arm_readback', 'bulk recording-lane arm read-back did not match');
      }
    } else {
      await Promise.all(this.recordingTracks.map((track) => this.adapter.arm(track, true)));
    }
    // Arming can be slow in a loaded Live Set while the shared transport keeps
    // advancing. Anchor count-in only after all preparatory mutations finish;
    // otherwise the first capture window can already be behind us when the
    // transport listeners are installed.
    const transport = await this.adapter.getTransport();
    const countInStartBeat = nextBarBeat(transport, { includeCurrent: true });
    const firstPartBeat = countInStartBeat + countInBars * this.scheduler.barBeats;
    this.countInStartBeat = countInStartBeat;
    this.scheduler.shiftFrom(0, firstPartBeat - this.scheduler.partStartBeat(0));
    this.unsubscribeTick = await this.adapter.onTransportTick((tickTransport) => {
      // Stamped synchronously so the bar-queue listener (which fires later
      // in the same frame) knows the engine pass owns this frame's
      // scheduler tick — one full scan per frame, engine ordering intact.
      this.engineTickFrameBeats = tickTransport.beats;
      return this.trackTransportTick(this.tick(tickTransport), (error) => {
        this.captureRuntimeError(error, tickTransport, 'engine.tick', 'performance tick failed');
      });
    });
    this.unsubscribeQueueTick = await this.adapter.onTransportTick((tickTransport) => {
      // Claim ready events synchronously, but do not keep this transport
      // subscription busy while Live completes an independent setter
      // read-back. Later ticks can therefore stage later bars even when an
      // earlier launch or Stop Button acknowledgement is still pending.
      this.queueFinalBoundaryStop(tickTransport);
      // The engine tick already runs the scheduler pass for this frame;
      // this listener's own pass matters only on frames the engine listener
      // skipped as busy (a slow adapter round-trip mid-tick — the F1 wedge).
      if (this.engineTickFrameBeats === tickTransport.beats) return;
      void this.trackTransportTick(this.scheduler.tick(tickTransport), (error) => {
        this.captureRuntimeError(error, tickTransport, 'engine.queue_tick', 'bar-queue tick failed');
      }, { queue: true });
    });
    this.unsubscribeTimedTick = await this.adapter.onTransportTick((tickTransport) => (
      this.trackTransportTick(this.scheduler.processTimed(tickTransport), (error) => {
        this.captureRuntimeError(error, tickTransport, 'engine.timed_tick', 'timed action tick failed');
      })
    ));
    if (applyTempo) await this.adapter.setTempo(this.compiled.song.bpm);
    this.rebuildCapturePassages(transport.beats);
    // Maintainer, 2026-09-18: the click is the windows' alone. A Song whose first
    // window is not yet due (or that has none) starts with Live's metronome
    // off, whatever the performer left it at; `always` and a CLICK block at
    // the count-in are due now and are enabled below.
    const dueNow = this.capturePassages.some((passage) => (
      transport.beats + LOOKAHEAD_BEATS + EPSILON_BEATS >= passage.startBeat
    ));
    if (!dueNow) {
      const disabled = await this.adapter.setMetronome(false);
      if (disabled !== false) {
        throw new AdapterError('metronome.readback', 'metronome did not disable before the first click window');
      }
    }
    await this.setState('CountIn', {
      partId: this.compiled.parts[0]?.id,
      countInBars,
      captureMetronome: this.compiled.song.captureMetronome,
    });
    await this.updateCaptureMetronome(transport);
    await this.updateCaptureMonitor(transport);
    if (!transport.isPlaying) {
      const playing = await this.adapter.play();
      if (playing !== true) {
        throw new AdapterError('transport.play_readback', 'transport did not start');
      }
    }
    return this.state;
  }

  rebuildCapturePassages(currentBeat = Number.NEGATIVE_INFINITY) {
    const unblocked = (event) => (
      this.scheduler.blockedFrom === null || event.partIndex < this.scheduler.blockedFrom
    );
    const scheduled = this.scheduler.events.filter((event) => (
      !this.scheduler.skippedParts.has(event.partIndex)
    ));
    const active = (event) => (
      !this.scheduler.completedCaptureActionIds.has(event.actionId) && unblocked(event)
    );
    const toWindow = (event) => ({
      actionId: event.actionId,
      partIndex: event.partIndex,
      kind: event.kind,
      source: event.source,
      loop: event.loop,
      onFinish: event.onFinish,
      track: this.bindings?.loops?.[event.source]?.[event.loop]?.track ?? null,
      startBeat: this.scheduler.eventTargetBeat(event) - this.scheduler.barBeats,
      endBeat: this.scheduler.eventTargetBeat(event)
        + event.durationBars * this.scheduler.barBeats,
    });
    const windows = scheduled.filter((event) => (
      event.kind === 'recordLoop' && active(event)
    )).map(toWindow).filter(({ endBeat }) => endBeat > currentBeat + EPSILON_BEATS)
      .sort((left, right) => left.startBeat - right.startBeat || left.endBeat - right.endBeat);
    // Live-smoke Finding B: each surviving window's END is the boundary the
    // capture-completion HUD event fires at; a rebuild that drops a window
    // (skip, hold block) also cancels its pending completion.
    this.captureWindows = windows;
    // Series OD: the OVERDUB windows, in the same shape (startBeat is the
    // lead-in bar; the switch uses targetBeat = startBeat + a bar).
    const previousOverdubWindows = this.overdubWindows;
    this.overdubWindows = scheduled.filter((event) => (
      event.kind === 'overdubLoop' && unblocked(event)
    )).map(toWindow).filter(({ endBeat }) => endBeat > currentBeat + EPSILON_BEATS)
      .sort((left, right) => left.startBeat - right.startBeat || left.endBeat - right.endBeat);
    // Review C1: a window open when the rebuild drops it (a Skip, a hold
    // block) is closed by the caller through closeOpenOverdubWindows; keep it
    // in the list until then so the close can find it.
    const kept = new Set(this.overdubWindows.map(({ actionId }) => actionId));
    for (const window of previousOverdubWindows) {
      if (this.isOverdubOpen(window) && !kept.has(window.actionId)) this.overdubWindows.push(window);
    }
    // Maintainer, 2026-09-18: the metronome is driven by the Song's capture-click
    // mode and its CLICK blocks (core/model/click-windows.js), in beats. Every
    // REC still scheduled counts for which passage is the Song's FIRST — a
    // stored take or one behind a hold keeps its place — but only a passage
    // with something left to record opens a window. The input-gate overlay
    // below needs per-source identity and keeps its own windows.
    const span = (event) => {
      const startBeat = this.scheduler.eventTargetBeat(event);
      return { start: startBeat, end: startBeat + event.durationBars * this.scheduler.barBeats };
    };
    const lastIndex = this.compiled.parts.length - 1;
    this.capturePassages = clickWindows({
      mode: this.compiled.song.captureMetronome,
      records: scheduled.filter((event) => event.kind === 'recordLoop' || event.kind === 'overdubLoop')
        .map((event) => ({ ...span(event), active: event.kind === 'overdubLoop' ? unblocked(event) : active(event) })),
      forced: scheduled.filter((event) => event.kind === 'metronome' && unblocked(event)).map(span),
      leadIn: this.scheduler.barBeats,
      song: lastIndex >= 0 ? {
        start: this.countInStartBeat ?? this.scheduler.partStartBeat(0) - this.scheduler.barBeats,
        end: this.scheduler.partEndBeat(lastIndex),
      } : undefined,
      epsilon: EPSILON_BEATS,
    }).filter(({ end }) => end > currentBeat + EPSILON_BEATS)
      .map(({ start, end }) => ({ startBeat: start, endBeat: end, started: false, ended: false }));
    this.captureMonitorPassages = new Map();
    const captureAndOverdub = [...windows, ...this.overdubWindows]
      .sort((left, right) => left.startBeat - right.startBeat || left.endBeat - right.endBeat);
    const monitorWindows = this.partHasHold(this.currentPartIndex)
      ? captureAndOverdub.filter(({ partIndex }) => partIndex <= this.currentPartIndex)
      : captureAndOverdub;
    for (const window of monitorWindows) {
      const passages = this.captureMonitorPassages.get(window.source) ?? [];
      const previous = passages.at(-1);
      if (previous && window.startBeat <= previous.endBeat + EPSILON_BEATS) {
        previous.endBeat = Math.max(previous.endBeat, window.endBeat);
        previous.closeBeat = previous.endBeat + (this.isMidiSource(window.source)
          ? MIDI_HANDOVER_CLOSE_BEATS
          : CAPTURE_MONITOR_CLOSE_CLEARANCE_BEATS);
      } else {
        passages.push({
          startBeat: window.startBeat,
          endBeat: window.endBeat,
          // Audio opens one complete bar before the one-bar lead-in, away
          // from guarded record launches, and restores a half beat after its
          // take. A MIDI Source opens a dotted 1/8 before its take and closes
          // a 1/32 after it (H3/H4): one keyboard, and Push, feed every open MIDI
          // Source, so the bar-early open S3R chose against a "~0.25 s" gate
          // write — never measured, and 10 ms when boots 16–19 measured it —
          // made two kits sound together for a whole bar.
          openBeat: this.isMidiSource(window.source)
            ? window.startBeat + this.scheduler.barBeats - MIDI_HANDOVER_LEAD_BEATS
            : window.startBeat - this.scheduler.barBeats,
          closeBeat: window.endBeat + (this.isMidiSource(window.source)
            ? MIDI_HANDOVER_CLOSE_BEATS
            : CAPTURE_MONITOR_CLOSE_CLEARANCE_BEATS),
        });
        this.captureMonitorPassages.set(window.source, passages);
      }
    }
    this.stageCaptureMonitorOpens(currentBeat);
    this.stageCaptureMetronomeEnables(currentBeat);
    return this.capturePassages;
  }

  isMidiSource(source) {
    return this.compiled.song.sources?.find(({ alias }) => alias === source)?.type === 'midi';
  }

  cancelStagedCaptureMonitorOpens() {
    for (const item of this.stagedCaptureMonitorOpens.values()) {
      this.scheduler.cancelTimedCallback(item);
    }
    this.stagedCaptureMonitorOpens.clear();
  }

  captureMonitorWorkAllowed() {
    return !this.disposed && !['Idle', 'Ready', 'Holding', 'Complete', 'Panic'].includes(this.state);
  }

  captureMonitorTiming(readback) {
    const { requestedAtMs, completedAtMs, durationMs } = readback ?? {};
    return { requestedAtMs, completedAtMs, durationMs };
  }

  async closeCaptureMonitor(source, transport) {
    const readback = await this.monitor.closeCapture(source);
    this.eventHud.emit('captureMonitorRestore', {
      source,
      ...this.captureMonitorTiming(readback),
    }, transport.beats);
  }

  async openCaptureMonitor(source, transport) {
    if (!this.captureMonitorWorkAllowed() || this.monitor.captureOpen.has(source)) return false;
    const readback = await this.monitor.openCapture(source);
    if (!this.captureMonitorWorkAllowed()) return false;
    this.eventHud.emit('captureMonitorOpen', {
      source,
      ...this.captureMonitorTiming(readback),
    }, transport.beats);
    return true;
  }

  stageCaptureMonitorOpens(currentBeat) {
    this.cancelStagedCaptureMonitorOpens();
    for (const [source, passages] of this.captureMonitorPassages) {
      for (const passage of passages) {
        const { openBeat } = passage;
        if (openBeat <= currentBeat + EPSILON_BEATS) continue;
        const item = this.scheduler.stageTimedCallback(openBeat, (tickTransport) => {
          // H1 (Series H, boot 19): the write's read-back returns ~70 ms after
          // Live applied it, so the pump no longer waits for it — work due on
          // the same tick (another gate, a Set block) starts together. The
          // write is still tracked, so Panic and dispose drain it, and a
          // failure is captured as a timed-tick failure as before.
          const work = (async () => {
            try {
              const survives = (this.captureMonitorPassages.get(source) ?? []).includes(passage);
              if (survives) await this.openCaptureMonitor(source, tickTransport);
            } finally {
              this.stagedCaptureMonitorOpens.delete(passage);
            }
          })();
          void this.trackTransportTick(work, (error) => {
            this.captureRuntimeError(error, tickTransport, 'engine.timed_tick', 'timed action tick failed');
          });
        });
        this.stagedCaptureMonitorOpens.set(passage, item);
      }
    }
  }

  stageCaptureMetronomeEnables(currentBeat) {
    // Live-smoke: the engine frame listener is not guaranteed a tick every
    // beat in real Live — slow adapter awaits starved it for over two beats
    // in the ten-song run, landing the metronome enable AFTER the lead-in
    // downbeat (silent first click). Each future passage therefore stages
    // its enable on the scheduler's timed pump — the independent lane that
    // fires clip launches on their boundaries — targeted half a beat before
    // the lead-in downbeat. A rebuild restages from the surviving passages,
    // so a dropped or merged passage's staged-but-unfired enable never fires.
    for (const item of this.stagedCaptureMetronomeEnables.values()) {
      this.scheduler.cancelTimedCallback(item);
    }
    this.stagedCaptureMetronomeEnables.clear();
    for (const passage of this.capturePassages) {
      if (passage.started || passage.ended) continue;
      const enableBeat = passage.startBeat - CAPTURE_METRONOME_ENABLE_LEAD_BEATS;
      if (enableBeat <= currentBeat + EPSILON_BEATS) continue;
      const item = this.scheduler.stageTimedCallback(enableBeat, async (tickTransport) => {
        // Stay registered until the enable settles: the frame-tick fallback
        // skips passages in this map, so a frame landing while the adapter
        // write is in flight cannot double-enable. On failure the entry is
        // released and the fallback lane retries.
        try {
          await this.enableCaptureMetronome(passage, tickTransport);
        } finally {
          this.stagedCaptureMetronomeEnables.delete(passage);
        }
      });
      this.stagedCaptureMetronomeEnables.set(passage, item);
    }
  }

  async enableCaptureMetronome(passage, transport) {
    if (passage.started || passage.ended) return false;
    if (transport.beats + EPSILON_BEATS >= passage.endBeat) return false;
    let changed = false;
    if (!this.captureMetronomeActive) {
      const enabled = await this.adapter.setMetronome(true);
      if (enabled !== true) {
        throw new AdapterError('metronome.readback', 'metronome did not enable for capture lead-in');
      }
      this.captureMetronomeActive = true;
      this.eventHud.emit('captureMetronomeOn', {
        startBeat: passage.startBeat,
        endBeat: passage.endBeat,
      }, transport.beats);
      changed = true;
    }
    passage.started = true;
    return changed;
  }

  ensureFullCaptureLeadIn(partIndex, currentBeat) {
    const leadInStarts = this.scheduler.events.filter((event) => (
      (event.kind === 'recordLoop' || event.kind === 'overdubLoop')
      && event.partIndex >= partIndex
      && !this.scheduler.completedCaptureActionIds.has(event.actionId)
      && !this.scheduler.skippedParts.has(event.partIndex)
    )).map((event) => this.scheduler.eventTargetBeat(event) - this.scheduler.barBeats);
    if (!leadInStarts.length) return 0;
    const earliest = Math.min(...leadInStarts);
    if (earliest + EPSILON_BEATS >= currentBeat) return 0;
    const bars = Math.ceil((currentBeat - earliest - EPSILON_BEATS) / this.scheduler.barBeats);
    const shift = bars * this.scheduler.barBeats;
    this.scheduler.shiftFrom(partIndex, shift);
    return shift;
  }

  // Monitor focus (maintainer, 2026-09-18): the performer's monitor tap on a MIDI
  // Source Bank id selects that Source's track so Push shows its instrument,
  // not the last capture's. The controller resolves the bank id the rail
  // sends to the same track descriptor the gate write used.
  focusPerformerSource(sourceBankId) {
    if (this.disposed) return;
    const track = this.monitor.sourceDescriptor(sourceBankId).track;
    this.scheduler.focusPerformerSource(sourceBankId, track, Math.max(this.maxObservedBeats, 0));
  }

  observeTransport(transport) {
    const beats = Number(transport?.beats);
    if (Number.isFinite(beats)) {
      this.maxObservedBeats = Math.max(this.maxObservedBeats, beats);
    }
    return this.maxObservedBeats;
  }

  async updateCaptureMetronome(transport) {
    // A stale tick may only ever be LATE, never early: evaluate the
    // disable against the furthest position the show has reached.
    const settledBeats = this.observeTransport(transport);
    let changed = false;
    const due = this.capturePassages.find((passage) => (
      !passage.ended
      && transport.beats + LOOKAHEAD_BEATS + EPSILON_BEATS >= passage.startBeat
      && transport.beats + EPSILON_BEATS < passage.endBeat
    ));
    if (due && !due.started && !this.stagedCaptureMetronomeEnables.has(due)) {
      // Fallback lane: a passage that became due with no staged timed
      // action (created inside its enable window by a late rebuild) is
      // still enabled from the frame tick, so behavior is never worse than
      // the pre-staging engine. A passage with a pending staged enable is
      // left to the timed pump, which fires it inside the half-beat before
      // the lead-in downbeat.
      changed = (await this.enableCaptureMetronome(due, transport)) || changed;
    }
    const completed = this.capturePassages.filter((passage) => (
      passage.started
      && !passage.ended
      && settledBeats + EPSILON_BEATS >= passage.endBeat
    ));
    for (const passage of completed) passage.ended = true;
    const passageActive = this.capturePassages.some((passage) => (
      !passage.ended
      && (
        // A passage whose enable has fired owns the metronome until its end
        // is actually reached — no beat reading can revoke it mid-count.
        passage.started
        || (
          settledBeats + LOOKAHEAD_BEATS + EPSILON_BEATS >= passage.startBeat
          && settledBeats + EPSILON_BEATS < passage.endBeat
        )
      )
    ));
    if (this.captureMetronomeActive && !passageActive) {
      const disabled = await this.adapter.setMetronome(false);
      if (disabled !== false) {
        throw new AdapterError('metronome.readback', 'metronome did not disable after capture passage');
      }
      this.captureMetronomeActive = false;
      this.eventHud.emit('captureMetronomeOff', {}, settledBeats);
      changed = true;
    }
    return changed;
  }

  async updateCaptureMonitor(transport) {
    // F6-1: the performer must hear the live source while its capture window
    // (one-bar lead-in through record end) is active, independent of planned
    // monitor actions. The overlay is per-source; dropping it re-applies the
    // planned state.
    // Each passage carries its open and close beats (rebuildCapturePassages).
    // Closes run before opens.
    //
    // H2 (Series H, boot 19): a stale tick may only ever be LATE (as the
    // capture metronome has always assumed), and one stamped beat 0 across
    // CountIn -> Running closed the first take's gate 180 ms after it opened;
    // it re-opened 0.34 beat later, landing 280 ms after its beat. A close is
    // therefore decided against the furthest beat the show has reached, an
    // open against this tick's own reading (a late tick may open late, never
    // early).
    const settledBeats = this.observeTransport(transport);
    const activeFor = (source, beats) => (this.captureMonitorPassages.get(source) ?? []).some((passage) => (
      beats + EPSILON_BEATS >= passage.openBeat
      && beats + EPSILON_BEATS < passage.closeBeat
    ));
    // H1 (Series H, boot 19): every due switch starts before any read-back is
    // awaited. Closes are issued first, synchronously, so a close and an open
    // on one shared bank still queue in that order on the bank's write chain.
    const writes = [];
    for (const source of [...this.monitor.captureOpen]) {
      if (!activeFor(source, settledBeats)) {
        writes.push(this.closeCaptureMonitor(source, transport).then(() => true));
      }
    }
    for (const source of this.captureMonitorPassages.keys()) {
      if (activeFor(source, transport.beats) && !this.monitor.captureOpen.has(source)) {
        const hasPendingOpen = (this.captureMonitorPassages.get(source) ?? []).some((passage) => (
          this.stagedCaptureMonitorOpens.has(passage)
          && transport.beats + EPSILON_BEATS >= passage.openBeat
        ));
        if (!hasPendingOpen) writes.push(this.openCaptureMonitor(source, transport));
      }
    }
    const settled = await Promise.allSettled(writes);
    const failed = settled.find(({ status }) => status === 'rejected');
    if (failed) throw failed.reason;
    return settled.some(({ value }) => value === true);
  }

  // Series OD (maintainer, 2026-09-30): session record is on exactly while an
  // OVERDUB is active. The spike showed every armed lane takes part — a
  // playing clip takes the notes, an empty one starts a fresh clip and defers
  // the off — so at a window's open the standing recording lanes are
  // disarmed in one call and only the overdubbing lanes are armed; at its
  // close the switch goes off, the lane is disarmed and the standing lanes
  // that the open disarmed are re-armed. The switch is an immediate write
  // thrown OVERDUB_SWITCH_LEAD_BEATS ahead of the bar; every arm and switch
  // reads back. Order at open: disarm others, arm the lane, switch on. At
  // close: switch off, disarm the lane, re-arm the others. ODR fix 3: the
  // selection is parked on the lane while the switch is on (scheduler
  // holdFocus / releaseFocus) — Live implicitly arms the selected track.
  // Review (2026-10-01): a window due to open on the bar another closes keeps
  // the switch on across the downbeat (I1); a write that throws leaves the
  // window's flag unset so the next tick retries it (I3); the lane is read
  // from the bindings at the moment of the write (I4); only the lanes the
  // open actually disarmed come back (M1); Skip and Complete close whatever
  // is open (C1).
  overdubLane(window) {
    return this.bindings?.loops?.[window.source]?.[window.loop]?.track ?? window.track;
  }

  isOverdubOpen(window) {
    return this.overdub.opened.has(window.actionId) && !this.overdub.closed.has(window.actionId);
  }

  async armOverdubLanes(tracks, armed, beats) {
    const unique = [...new Set(tracks.filter(Boolean))];
    if (unique.length === 0) return;
    if (typeof this.adapter.armTracks === 'function') {
      const result = await this.adapter.armTracks(unique, armed);
      if (
        !Array.isArray(result)
        || result.length !== unique.length
        || result.some(({ track, armed: state }, index) => track !== unique[index] || state !== armed)
      ) {
        throw new AdapterError('overdub.arm_readback', `an overdub lane did not read back ${armed ? 'armed' : 'disarmed'}`, { tracks: unique, result });
      }
    } else {
      for (const track of unique) {
        if ((await this.adapter.arm(track, armed)) !== armed) {
          throw new AdapterError('overdub.arm_readback', `an overdub lane did not read back ${armed ? 'armed' : 'disarmed'}`, { track });
        }
      }
    }
    const plan = new Set(this.recordingTracks);
    for (const track of unique) {
      this.eventHud.emit('recordingLaneArm', {
        phase: armed ? 'overdub-arm' : 'overdub-disarm', track, armed, ...(plan.has(track) ? {} : { foreign: true }),
      }, beats);
    }
  }

  // ODR fix (2026-10-01): session record is Set-wide. A track the performer
  // armed outside the plan records a fresh clip when the switch goes on, and
  // Live holds the off to that clip's bar line (proved by
  // harness/live/overdub-engine-probe.mjs --stray-fed). The standing set is
  // therefore every armed track in the Set, not only the plan's lanes.
  // The whole-song print records from Start to the Song's end; it is never
  // disarmed for a window (ODR walk two, 2026-10-01: it was, and the print
  // was cut), whatever the adapter reports.
  async standingArmedTracks() {
    const armed = typeof this.adapter.armedTracks === 'function'
      ? await this.adapter.armedTracks()
      : [];
    return [...new Set([...this.recordingTracks, ...(Array.isArray(armed) ? armed : [])])]
      .filter((track) => track !== SHOW_PRINT_TRACK);
  }

  async setOverdubSwitch(enabled, window, beats, targetBeat) {
    const result = await this.adapter.setSessionRecord(enabled);
    if (result?.enabled !== enabled) {
      throw new AdapterError('overdub.switch_readback', 'session record did not read back', {
        enabled, result, track: this.overdubLane(window), actionId: window.actionId,
      });
    }
    this.overdub.switchedOn = enabled;
    this.eventHud.emit('overdubSwitch', {
      enabled,
      actionId: window.actionId,
      source: window.source,
      loop: window.loop,
      targetBeat,
      settleMs: result.settleMs ?? 0,
    }, beats);
  }

  // 2026-10-01 night (the maintainer's rig, 3 runs in 10): Live holds the off to the
  // bar line while some track records a fresh clip under the switch — an
  // armed empty track with MIDI arriving, or the selected track Live arms
  // implicitly (pinned in conformance, `sessionRecordHold`). That refusal is
  // not a fault to retry every tick: the window closes — its lane disarmed,
  // which ends its overdub while the clip plays on — the HUD is told once
  // what held it, and the switch is read until it lets go. Focus and the
  // standing lanes stay put until then: re-arming under the switch records.
  async switchOverdubOff(window, beats) {
    try {
      await this.setOverdubSwitch(false, window, beats, window.endBeat);
    } catch (error) {
      if (error?.code !== 'session_record.readback') throw error;
      const own = new Set(this.overdubWindows.map((other) => this.overdubLane(other)));
      const tracks = (Array.isArray(error.details?.recording) ? error.details.recording : [])
        .filter((track) => !own.has(track));
      this.overdub.offHeld = { window, deadline: window.endBeat + 2 * this.scheduler.barBeats, rewriteAt: beats + this.scheduler.barBeats };
      this.eventHud.emit('overdubOffHeld', {
        actionId: window.actionId, source: window.source, loop: window.loop, tracks,
      }, beats);
    }
  }

  async settleHeldOverdubOff(beats) {
    const held = this.overdub.offHeld;
    if (!held) return;
    if ((await this.adapter.getSessionRecord()) === false) {
      this.overdub.offHeld = null;
      this.overdub.switchedOn = false;
      this.eventHud.emit('overdubSwitch', {
        enabled: false,
        actionId: held.window.actionId,
        source: held.window.source,
        loop: held.window.loop,
        targetBeat: held.window.endBeat,
        held: true,
      }, beats);
      this.scheduler.releaseFocus(beats);
      await this.restoreStandingLanes(beats);
      return;
    }
    // Live applies a held off at the bar line by itself; a refusal it never
    // applies (a write lost on the way) is written again, once a bar — each
    // refused write costs the bridge its 250 ms of read-back polls.
    if (beats + EPSILON_BEATS >= held.rewriteAt) {
      held.rewriteAt = beats + this.scheduler.barBeats;
      try {
        await this.setOverdubSwitch(false, held.window, beats, held.window.endBeat);
        this.overdub.offHeld = null;
        this.scheduler.releaseFocus(beats);
        await this.restoreStandingLanes(beats);
        return;
      } catch (error) {
        if (error?.code !== 'session_record.readback') throw error;
      }
    }
    if (beats + EPSILON_BEATS < held.deadline) return;
    // Two bars and still on: that is a fault. Said once; the read goes on.
    held.deadline = Number.POSITIVE_INFINITY;
    throw new AdapterError('overdub.switch_held', 'Live kept session record on two bars past the overdub', {
      actionId: held.window.actionId, track: this.overdubLane(held.window),
    });
  }

  // The standing lanes the open disarmed come back; a lane an earlier stop
  // had already disarmed stays as it was.
  async restoreStandingLanes(beats) {
    if (!this.overdub.standingDisarmed) return;
    const lanes = this.overdub.disarmedStanding;
    this.overdub.standingDisarmed = false;
    this.overdub.disarmedStanding = [];
    await this.armOverdubLanes(lanes, true, beats);
  }

  // Close every open window now: Skip, Complete, and a rebuild that drops an
  // open window. Best effort in order — the switch off is what matters most.
  async closeOpenOverdubWindows(beats) {
    const open = this.overdubWindows.filter((window) => this.isOverdubOpen(window));
    if (open.length === 0 && !this.overdub.switchedOn && !this.overdub.standingDisarmed) return;
    for (const window of open) this.overdub.closed.add(window.actionId);
    let failure = null;
    const attempt = async (work) => {
      try { await work(); } catch (error) { failure ??= error; }
    };
    if (this.overdub.switchedOn) {
      await attempt(() => this.setOverdubSwitch(false, open[0] ?? { actionId: null, source: null, loop: null }, beats, beats));
    }
    if (!this.overdub.switchedOn) this.scheduler.releaseFocus(beats);
    await attempt(() => this.armOverdubLanes(open.map((window) => this.overdubLane(window)), false, beats));
    await attempt(() => this.restoreStandingLanes(beats));
    if (failure) throw failure;
  }

  async updateOverdubWindows(transport) {
    if (this.overdub.offHeld) await this.settleHeldOverdubOff(transport.beats);
    if (this.overdubWindows.length === 0) return;
    const beats = transport.beats;
    const lead = OVERDUB_SWITCH_LEAD_BEATS;
    const targetOf = (window) => window.startBeat + this.scheduler.barBeats;
    const dueToOpen = this.overdubWindows.filter((window) => (
      !this.overdub.opened.has(window.actionId)
      && beats + EPSILON_BEATS >= targetOf(window) - lead
      && beats + EPSILON_BEATS < window.endBeat
    ));
    const dueTracks = new Set(dueToOpen.map((window) => this.overdubLane(window)));
    const openTracks = () => new Set(this.overdubWindows.filter((window) => this.isOverdubOpen(window)).map((window) => this.overdubLane(window)));

    // Closes first. A window due to open on this tick counts as open, so the
    // switch and the standing lanes hand over without a gap at the downbeat.
    const keptArmed = new Set();
    for (const window of this.overdubWindows) {
      if (!this.isOverdubOpen(window) || beats + EPSILON_BEATS < window.endBeat - lead) continue;
      const lane = this.overdubLane(window);
      // The lanes every OTHER open or due window uses: a joined OVERDUB of
      // the same loop keeps its lane armed across the boundary.
      const otherLanes = new Set([
        ...this.overdubWindows.filter((other) => other !== window && this.isOverdubOpen(other)).map((other) => this.overdubLane(other)),
        ...dueTracks,
      ]);
      const stillOpen = this.overdubWindows.some((other) => other !== window && this.isOverdubOpen(other)) || dueToOpen.length > 0;
      if (!stillOpen && this.overdub.switchedOn && !this.overdub.offHeld) await this.switchOverdubOff(window, beats);
      if (!stillOpen && !this.overdub.switchedOn) this.scheduler.releaseFocus(beats);
      if (!otherLanes.has(lane)) await this.armOverdubLanes([lane], false, beats);
      else keptArmed.add(lane);
      this.overdub.closed.add(window.actionId);
      if (!stillOpen && !this.overdub.switchedOn) await this.restoreStandingLanes(beats);
    }
    for (const window of dueToOpen) {
      const lane = this.overdubLane(window);
      if (!this.overdub.standingDisarmed) {
        const open = new Set([...openTracks(), ...dueTracks]);
        const standing = (await this.standingArmedTracks()).filter((track) => !open.has(track));
        await this.armOverdubLanes(standing, false, beats);
        this.overdub.standingDisarmed = true;
        this.overdub.disarmedStanding = standing;
      }
      if (!keptArmed.has(lane)) await this.armOverdubLanes([lane], true, beats);
      // ODR fix 3: the selection moves to the armed lane before the switch
      // goes on, and again at a handover so a lane the close disarms is never
      // the implicitly armed one.
      await this.scheduler.holdFocus(window.source, lane, this.bindings?.sources?.[window.source]?.track);
      // A held off would apply itself at this very bar line: write the on again.
      if (!this.overdub.switchedOn || this.overdub.offHeld) {
        await this.setOverdubSwitch(true, window, beats, targetOf(window));
        this.overdub.offHeld = null;
      }
      this.overdub.opened.add(window.actionId);
    }
    for (const window of this.overdubWindows) {
      if (this.overdub.completed.has(window.actionId) || beats + EPSILON_BEATS < window.endBeat) continue;
      if (!this.overdub.opened.has(window.actionId)) {
        // Never opened (already past when first seen): mark it so it is not retried.
        this.overdub.opened.add(window.actionId);
        this.overdub.closed.add(window.actionId);
      }
      this.overdub.completed.add(window.actionId);
      this.eventHud.emit('overdubComplete', {
        actionId: window.actionId, source: window.source, loop: window.loop,
      }, beats);
      this.variants.register(window.source, window.loop);
    }
  }

  emitCaptureCompletions(transport) {
    // Live-smoke Finding B: the scheduler has no event at a fixed-length
    // capture window's END, so the HUD would show RECORDING to the end of
    // the song. Emit captureComplete exactly where the capture window
    // physically ends — the same boundary that silences the capture click —
    // independent of the captureMetronome setting.
    let changed = false;
    for (const window of this.captureWindows) {
      // Key on the window, not the action: a repeated Part re-runs the same
      // actionId with a later window, and its completion must still fire.
      const key = `${window.actionId}@${window.endBeat}`;
      if (this.emittedCaptureCompletions.has(key)) continue;
      if (transport.beats + EPSILON_BEATS < window.endBeat) continue;
      this.emittedCaptureCompletions.add(key);
      this.eventHud.emit('captureComplete', {
        actionId: window.actionId,
        source: window.source,
        loop: window.loop,
        onFinish: window.onFinish,
      }, transport.beats);
      // Series TV, decision 8: the build starts once the lane reads back
      // that the take has stopped recording (VariantBuilder.update).
      this.variants.register(window.source, window.loop);
      changed = true;
    }
    return changed;
  }

  partHasHold(index) {
    return this.compiled.parts[index]?.events.some((event) => event.kind === 'holdAtEnd') ?? false;
  }

  queueFinalBoundaryStop(currentTransport) {
    const finalPartIndex = this.compiled.parts.length - 1;
    const finalBoundaryBeat = this.scheduler.partEndBeat(finalPartIndex);
    const finalLookaheadBeats = Math.max(0.125, this.scheduler.barBeats - 0.25);
    if (
      this.finalBoundaryStopQueued
      || ['Idle', 'Ready', 'Complete', 'Panic', 'Holding'].includes(this.state)
      || this.holdRequested
      || this.partHasHold(this.currentPartIndex)
      || currentTransport.beats + EPSILON_BEATS < finalBoundaryBeat - finalLookaheadBeats
      || currentTransport.beats + EPSILON_BEATS >= finalBoundaryBeat
    ) return false;
    this.finalBoundaryStopQueued = true;
    const pending = Promise.resolve().then(() => this.onFinalBoundaryApproach({
      beat: currentTransport.beats,
      boundaryBeat: finalBoundaryBeat,
      engine: this,
    }));
    void pending.catch((error) => {
      this.captureRuntimeError(
        error,
        currentTransport,
        'engine.final_stop',
        'final-boundary Stop Buttons failed to queue',
      );
    });
    return true;
  }

  async tick(transport) {
    const currentTransport = transport ?? await this.adapter.getTransport();
    this.observeTransport(currentTransport);
    if (['Idle', 'Ready', 'Complete', 'Panic'].includes(this.state)) return;
    this.queueFinalBoundaryStop(currentTransport);
    if (this.holdRequested || this.partHasHold(this.currentPartIndex)) {
      const blockedFrom = this.currentPartIndex + 1;
      if (this.scheduler.blockedFrom !== blockedFrom) {
        this.scheduler.blockFrom(blockedFrom);
        this.rebuildCapturePassages(currentTransport.beats);
      }
    }
    await this.scheduler.tick(currentTransport);
    await this.recovery.update(currentTransport);
    await this.updateCaptureMetronome(currentTransport);
    await this.updateCaptureMonitor(currentTransport);
    await this.updateOverdubWindows(currentTransport);
    this.emitCaptureCompletions(currentTransport);
    this.variants.update(currentTransport);
    this.emitHudPosition(currentTransport);
    if (this.state === 'CountIn' && currentTransport.beats + EPSILON_BEATS >= this.scheduler.partStartBeat(0)) {
      await this.scheduler.processTimed(currentTransport);
      await this.setState('Running', { partId: this.compiled.parts[0].id });
    }
    if (this.state !== 'Running') return;
    if (currentTransport.beats + EPSILON_BEATS < this.scheduler.partEndBeat(this.currentPartIndex)) return;
    await this.scheduler.processTimed(currentTransport);
    const part = this.compiled.parts[this.currentPartIndex];
    const disposition = await this.onPartComplete({
      partId: part.id,
      partIndex: this.currentPartIndex,
      isFinal: this.currentPartIndex >= this.compiled.parts.length - 1,
      beat: currentTransport.beats,
      engine: this,
    });
    if (disposition === 'complete') {
      await this.complete({ afterPart: part.id });
      return;
    }
    if (this.holdRequested || this.partHasHold(this.currentPartIndex)) {
      this.holdRequested = false;
      await this.setState('Holding', { partId: this.compiled.parts[this.currentPartIndex].id });
      return;
    }
    if (this.currentPartIndex >= this.compiled.parts.length - 1) {
      await this.complete();
      return;
    }
    await this.setState('Transitioning', {
      from: this.compiled.parts[this.currentPartIndex].id,
      to: this.compiled.parts[this.currentPartIndex + 1].id,
    });
    this.currentPartIndex += 1;
    await this.setState('Running', { partId: this.compiled.parts[this.currentPartIndex].id });
  }

  async hold() {
    if (this.state !== 'Running') throw new AdapterError('engine.hold_state', 'Hold requires Running');
    this.holdRequested = true;
    this.scheduler.blockFrom(this.currentPartIndex + 1);
    const transport = await this.adapter.getTransport();
    this.rebuildCapturePassages(transport.beats);
    await this.updateCaptureMetronome(transport);
    await this.updateCaptureMonitor(transport);
    return true;
  }

  async continue() {
    if (this.state !== 'Holding') throw new AdapterError('engine.continue_state', 'Continue requires Holding');
    if (this.currentPartIndex >= this.compiled.parts.length - 1) {
      return this.complete();
    }
    const transport = await this.adapter.getTransport();
    const nextIndex = this.currentPartIndex + 1;
    const nextBoundary = nextBarBeat(transport);
    this.scheduler.shiftFrom(nextIndex, nextBoundary - this.scheduler.partStartBeat(nextIndex));
    this.ensureFullCaptureLeadIn(nextIndex, transport.beats);
    this.currentPartIndex = nextIndex;
    this.scheduler.unblock();
    this.rebuildCapturePassages(transport.beats);
    await this.setState('Running', { partId: this.compiled.parts[nextIndex].id });
    await this.updateCaptureMetronome(transport);
    await this.updateCaptureMonitor(transport);
    await this.scheduler.tick(transport);
    return this.state;
  }

  async skip() {
    if (!['Running', 'Holding'].includes(this.state)) {
      throw new AdapterError('engine.skip_state', 'Skip requires Running or Holding');
    }
    if (this.currentPartIndex >= this.compiled.parts.length - 1) {
      await this.complete();
      return { missingLoops: [] };
    }
    const transport = await this.adapter.getTransport();
    const nextIndex = this.currentPartIndex + 1;
    const nextBoundary = nextBarBeat(transport);
    // Review C1: a window open in the skipped Part must not outlive it.
    await this.closeOpenOverdubWindows(transport.beats);
    this.scheduler.skipPart(this.currentPartIndex);
    this.scheduler.shiftFrom(nextIndex, nextBoundary - this.scheduler.partStartBeat(nextIndex));
    this.ensureFullCaptureLeadIn(nextIndex, transport.beats);
    this.scheduler.unblock();
    this.rebuildCapturePassages(transport.beats);
    await this.setState('Transitioning', { control: 'skip' });
    await this.updateCaptureMetronome(transport);
    await this.updateCaptureMonitor(transport);
    // Reconcile through the engine's live controller so an active capture
    // overlay spanning the skip target keeps its gate open.
    const result = await reconcileState(
      this.adapter,
      this.bindings,
      this.compiled.parts[nextIndex].entryState,
      { monitor: this.monitor },
    );
    for (const missing of result.missingLoops) this.eventHud.emit('missingLoop', missing, transport.beats);
    this.currentPartIndex = nextIndex;
    await this.setState('Running', { partId: this.compiled.parts[nextIndex].id });
    return result;
  }

  async cancelRecording() {
    return this.recovery.cancelCurrentRecording();
  }

  async reRecordLast() {
    return this.recovery.reRecordLast();
  }

  async manualParamChange(target, value) {
    return this.scheduler.manualParamChange(target, value);
  }

  async triggerAsset(alias) {
    return this.assets.fireManual(alias);
  }

  async panic() {
    // C11 F2: stop scheduling FIRST and let in-flight bar-queue work land
    // before the lane stops, so nothing can relaunch after Panic returns.
    this.stopTransportTicks();
    this.cancelStagedCaptureMonitorOpens();
    this.variants.cancel();
    this.scheduler.cancelAll();
    await this.drainTransportTicks();
    const result = await this.recovery.panic();
    if (this.captureMetronomeActive) {
      await this.adapter.setMetronome(false);
      this.captureMetronomeActive = false;
    }
    // Gates close with the show: a capture-opened input must not stay
    // routed hot after an emergency stop. Best-effort — panic never blocks
    // on a failing bridge, and there is no HUD restore ceremony.
    const openCaptureSources = [...this.monitor.captureOpen];
    this.monitor.clearCaptureOverlays();
    for (const source of openCaptureSources) {
      try {
        await this.monitor.apply(source, this.monitor.desired.get(source) ?? false);
      } catch {
        // Best-effort during panic; provisioning resets routing on restart.
      }
    }
    await this.setState('Panic');
    return result;
  }
}
