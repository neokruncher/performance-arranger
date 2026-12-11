import { ManualOverrideRegistry } from '../automation/override.js';
import { AdapterError } from '../adapter/adapter.js';
import { createRamp, rampComplete, sampleRamp } from '../automation/ramps.js';
import { EPSILON_BEATS, LOOKAHEAD_BEATS } from './constants.js';

const TIMED_KINDS = new Set([
  'cue',
  'monitorOff',
  'monitorOn',
  'rampParam',
  'setKey',
  'setParam',
]);

const BAR_QUEUED_KINDS = new Set([
  'launchClip',
  'playLoop',
  // Series OD: an OVERDUB launches its loop like a PLAY; the window is the
  // engine's (core/sched/state-machine.js updateOverdubWindows).
  'overdubLoop',
  'recordLoop',
  'stopAsset',
  'stopLoop',
  'triggerOneShot',
]);

// Maintainer, 2026-09-18: a CLICK block is the engine's (core/sched/state-machine.js
// drives Live's metronome from it); the scheduler stages nothing for it and
// only keeps its warning.
const ENGINE_KINDS = new Set(['metronome']);

const TRACK_LAUNCH_KINDS = new Set([
  'launchClip',
  'playLoop',
  'overdubLoop',
  'recordLoop',
  'triggerOneShot',
]);

const TRACK_STOP_KINDS = new Set([
  'stopAsset',
  'stopLoop',
]);

// S3b: a launch joined to the block before it (core/compile/compile.js
// markJoins) must not restart what is already sounding. A Play is always
// fired idempotently; a joined Asset launch is too.
function joinedLaunchGuard(event, launchGuard = {}) {
  return event.joined ? { ...launchGuard, idempotentIfPlaying: true } : launchGuard;
}

const MIN_POST_BOUNDARY_CLEARANCE_MS = 150;
const DEFERRED_RECORD_COMMAND_LEAD_BARS = 4;
const DEFERRED_RECORD_DELIVERY_HEADROOM_SECONDS = 8;

const DECISION_BIN_WIDTH_MS = 0.01;
const DECISION_BIN_COUNT = 500;

function createDecisionMetrics() {
  return {
    count: 0,
    binWidthMs: DECISION_BIN_WIDTH_MS,
    bins: Array(DECISION_BIN_COUNT).fill(0),
    overflow: 0,
    maxMs: 0,
  };
}

function eventKey(event) {
  return `${event.partId}:${event.occurrence}:${event.actionId}`;
}

function nowMilliseconds() {
  return globalThis.performance?.now?.() ?? Date.now();
}

export class Scheduler {
  constructor({ adapter, compiled, bindings, hud, assets, monitor, completedCaptureActionIds = [] }) {
    this.adapter = adapter;
    this.compiled = compiled;
    this.bindings = bindings;
    this.hud = hud;
    this.assets = assets;
    this.monitor = monitor;
    this.barBeats = compiled.song.timeSig.num * 4 / compiled.song.timeSig.den;
    this.captureTakes = new Map();
    this.pendingCaptureNames = [];
    this.captureNameFailures = [];
    this.partOffsets = compiled.parts.map(() => 0);
    this.events = compiled.parts.flatMap((part, partIndex) => (
      part.events.map((event) => ({ ...event, partIndex }))
    ));
    let warningIndex = 0;
    this.warnings = compiled.parts.flatMap((part, partIndex) => part.events.map(() => ({
      ...compiled.warnings[warningIndex++],
      partIndex,
    })));
    const completed = new Set(completedCaptureActionIds);
    this.dispatched = new Set(this.events.filter((event) => (
      event.kind === 'recordLoop' && completed.has(event.actionId)
    )).map(eventKey));
    this.completedCaptureActionIds = completed;
    this.emittedWarnings = new Set();
    this.skippedParts = new Set();
    this.blockedFrom = null;
    this.errors = [];
    this.timed = [];
    this.timedWork = Promise.resolve();
    this.activeRamps = [];
    this.manualOverrides = new ManualOverrideRegistry();
    this.lastRecord = null;
    this.currentRunRecordingKeys = new Set();
    this.cancelled = false;
    this.decisionMetrics = createDecisionMetrics();
    this.recordPreparations = new Map();
    this.lastTrackLaunch = new Map();
    this.supersededStopsByLaunch = new WeakMap();
    // Series TV: the engine's variant builder (core/sched/variants.js) and the
    // transposed PLAYs held for a variant that was not ready at their bar.
    this.variants = null;
    this.heldVariantPlays = [];
  }

  // Series TV: a transposed PLAY launches its variant's slot on the loop's
  // lane; the binding carries the rest of the lane unchanged.
  playAssignment(event) {
    const base = this.bindings.loops[event.source]?.[event.loop];
    if (!event.variantKey || !base) return base;
    const variant = base.variants?.[event.variantKey];
    if (!variant) return base;
    return { ...base, slot: variant.slot, localSlot: variant.localSlot, variant: event.variantKey, variantName: variant.name };
  }

  variantReady(event) {
    if (!event.variantKey) return true;
    const assignment = this.playAssignment(event);
    return Boolean(this.variants?.isReady(assignment.track, assignment.slot));
  }

  // Decision 4 (maintainer, 2026-09-19: "if we miss bar 1, play it on the next 1,
  // or 2 if a two-bar loop"): a PLAY whose variant is not ready is held out
  // of the batch - its lane stays silent, and a same-bar stop on that lane
  // still goes out - and rejoins at the next bar line a whole number of loop
  // lengths after its start, while its block still runs.
  holdLateVariants(ready, transport) {
    return ready.filter((item) => {
      const { event } = item;
      if (event.kind !== 'playLoop' || !event.variantKey || this.variantReady(event)) return true;
      const assignment = this.playAssignment(event);
      const endBeat = item.targetBeat + (event.durationBars ?? 1) * this.barBeats;
      this.heldVariantPlays.push({ event, dueBeat: item.targetBeat, endBeat, partIndex: event.partIndex });
      this.hud.emit('variantLate', {
        actionId: event.actionId,
        partId: event.partId,
        name: assignment.variantName,
        dueBeat: item.targetBeat,
        ...this.hudAssignment(event, assignment),
      }, transport.beats);
      return false;
    });
  }

  async rejoinHeldVariants(transport) {
    if (this.cancelled || this.heldVariantPlays.length === 0) return;
    const due = [];
    this.heldVariantPlays = this.heldVariantPlays.filter((held) => {
      const { event } = held;
      if (this.skippedParts.has(held.partIndex)) return false;
      const assignment = this.playAssignment(event);
      const info = this.variants?.readyInfo(assignment.track, assignment.slot);
      const now = transport.beats;
      const blockOver = now + EPSILON_BEATS >= held.endBeat;
      if (!info && !blockOver) return true;
      const cycle = info?.lengthBeats > 0 ? info.lengthBeats : this.barBeats;
      let atBeat = held.dueBeat;
      while (atBeat <= now + EPSILON_BEATS) atBeat += cycle;
      if (!info || atBeat + EPSILON_BEATS >= held.endBeat) {
        this.hud.emit('variantMissed', {
          actionId: event.actionId,
          partId: event.partId,
          name: assignment.variantName,
          dueBeat: held.dueBeat,
          endBeat: held.endBeat,
          ...this.hudAssignment(event, assignment),
        }, now);
        return false;
      }
      if (now + EPSILON_BEATS < atBeat - this.eventLookaheadBeats(event)) return true;
      due.push({ held, atBeat, assignment });
      return false;
    });
    for (const { held, atBeat, assignment } of due) {
      this.hud.emit('variantRejoined', {
        actionId: held.event.actionId,
        partId: held.event.partId,
        name: assignment.variantName,
        dueBeat: held.dueBeat,
        atBeat,
        ...this.hudAssignment(held.event, assignment),
      }, transport.beats);
      await this.dispatchPlayBatch([{
        event: { ...held.event, rejoinOf: held.dueBeat },
        targetBeat: atBeat,
        queuedBeat: transport.beats,
      }]);
    }
  }

  partStartBeat(index) {
    return this.compiled.parts[index].startBar * this.barBeats + this.partOffsets[index];
  }

  partEndBeat(index) {
    const part = this.compiled.parts[index];
    return (part.startBar + part.bars) * this.barBeats + this.partOffsets[index];
  }

  eventTargetBeat(event) {
    return event.songBar * this.barBeats + this.partOffsets[event.partIndex];
  }

  isAutoPlayHandoff(event, targetBeat) {
    if (event.kind !== 'playLoop' && event.kind !== 'overdubLoop') return false;
    return this.events.some((recording) => (
      recording.kind === 'recordLoop'
      && recording.onFinish === 'play'
      && recording.source === event.source
      && recording.loop === event.loop
      && this.currentRunRecordingKeys.has(eventKey(recording))
      && Math.abs(
        this.eventTargetBeat(recording) + recording.durationBars * this.barBeats - targetBeat,
      ) <= EPSILON_BEATS
    ));
  }

  prepareRecordings(transport) {
    // The Live adapter's atomic operation sets arm and calls fire before it
    // performs either read-back. Dispatch that operation on the first safe
    // lookahead observation: waiting for a separate arm read-back can consume
    // the entire initial bar at high tempo and miss the first capture boundary.
    if (typeof this.adapter.armAndFireSlot === 'function') return;
    for (const event of this.events) {
      if (event.kind !== 'recordLoop') continue;
      const key = eventKey(event);
      if (this.dispatched.has(key)) continue;
      if (this.blockedFrom !== null && event.partIndex >= this.blockedFrom) continue;
      if (this.skippedParts.has(event.partIndex)) continue;
      if (typeof this.recordHold === 'function' && this.recordHold()) continue; // see the tick's record branch
      const targetBeat = this.eventTargetBeat(event);
      if (
        transport.beats + EPSILON_BEATS < targetBeat - this.eventLookaheadBeats(event)
        || transport.beats + EPSILON_BEATS >= targetBeat
      ) continue;
      const existing = this.recordPreparations.get(key);
      if (existing?.status === 'error') throw existing.error;
      if (existing) continue;
      const track = this.eventTrack(event);
      const preparation = {
        status: 'pending',
        observedBeat: transport.beats,
        track,
      };
      this.recordPreparations.set(key, preparation);
      void Promise.resolve().then(async () => {
        const armed = await this.adapter.arm(track, true);
        preparation.status = 'ready';
        this.hud.emit('recordingLaneArm', {
          phase: 'prepare',
          actionId: event.actionId,
          partId: event.partId,
          track,
          targetBeat,
          armed,
        }, transport.beats);
      }).catch((error) => {
        preparation.status = 'error';
        preparation.error = error;
      });
    }
  }

  warningTargetBeat(warning) {
    return warning.bar * this.barBeats + this.partOffsets[warning.partIndex];
  }

  eventLookaheadBeats(event) {
    if (!BAR_QUEUED_KINDS.has(event.kind) && !TIMED_KINDS.has(event.kind)) {
      return LOOKAHEAD_BEATS;
    }
    // A bar-quantized adapter action may be queued throughout the bar before
    // its target. Keep at least 150 ms clear of the previous boundary at the
    // Song tempo so a prior same-track launch can begin before another launch
    // becomes eligible. The remaining bar is still latency headroom for Live
    // mutations and independent read-backs. Timed actions use the same staging
    // window but remain dormant until targetBeat.
    const tempoClearanceBeats = this.compiled.song.bpm * MIN_POST_BOUNDARY_CLEARANCE_MS / 60_000;
    const clearanceBeats = Math.min(
      this.barBeats - 0.125,
      Math.max(0.25, tempoClearanceBeats),
    );
    if (
      event.kind === 'recordLoop'
      && this.adapter.capabilities?.deferredBarRecordLaunch === true
    ) {
      // The Live bridge can accept a finite-record request before the bar in
      // which it must be queued, then hold it locally until that proven launch
      // window. Give the Node-to-Max path extra delivery headroom so a prior
      // slow Live read-back cannot prevent the request from reaching Max; the
      // bridge still calls fire only in the ordinary preceding bar. The
      // headroom is a wall-clock guarantee: bars shrink with tempo, and the
      // ten-song run proved a congested delivery can exceed four fast bars.
      const headroomBeats = Math.max(
        DEFERRED_RECORD_COMMAND_LEAD_BARS * this.barBeats,
        DEFERRED_RECORD_DELIVERY_HEADROOM_SECONDS * this.compiled.song.bpm / 60,
      );
      return Math.max(0.125, headroomBeats - clearanceBeats);
    }
    return Math.max(0.125, this.barBeats - clearanceBeats);
  }

  shiftFrom(partIndex, deltaBeats) {
    for (let index = partIndex; index < this.partOffsets.length; index += 1) {
      this.partOffsets[index] += deltaBeats;
    }
  }

  blockFrom(partIndex) {
    this.blockedFrom = partIndex;
  }

  unblock() {
    this.blockedFrom = null;
  }

  skipPart(partIndex) {
    this.skippedParts.add(partIndex);
  }

  cancelAll() {
    this.cancelled = true;
    this.timed = [];
    this.activeRamps = [];
    this.lastTrackLaunch.clear();
    this.heldVariantPlays = [];
  }

  parameterTarget(target) {
    return this.bindings.params?.[target] ?? target;
  }

  async runTimed(transport) {
    if (this.cancelled) return;
    const ready = this.timed.filter((item) => item.at <= transport.beats + EPSILON_BEATS);
    this.timed = this.timed.filter((item) => item.at > transport.beats + EPSILON_BEATS);
    for (const item of ready) {
      if (item.run) {
        await item.run(transport);
        continue;
      }
      const { event } = item;
      if (event.kind === 'monitorOn') {
        await this.monitor.set(event.source, true);
        // The maintainer's rig walk (2026-09-19): his Set's authored Monitor On brought
        // the piano back after the drum take, audibly, while the pads stayed
        // on the kit. A planned Monitor On on a MIDI Source moves the focus
        // like a rail pick does — the last command wins.
        if (this.sourceType(event.source) === 'midi') {
          this.focusPerformerSource(event.source, this.bindings.sources?.[event.source]?.track, transport.beats);
        }
      } else if (event.kind === 'monitorOff') await this.monitor.set(event.source, false);
      else if (event.kind === 'setParam') {
        const target = this.parameterTarget(event.target);
        this.manualOverrides.clear(target);
        await this.adapter.setParam(target, event.value);
      }
      // S2d: a Part's key override rides the Part boundary as a scheduled
      // write, first in the Part's events (core/compile/compile.js
      // addPartKeyWrites); the adapter reads root and scale back or throws.
      else if (event.kind === 'setKey') await this.adapter.setSetScale(event.key);
      else if (event.kind === 'rampParam') {
        const target = this.parameterTarget(event.target);
        this.manualOverrides.clear(target);
        const from = event.from ?? await this.adapter.getParam(target);
        this.activeRamps = this.activeRamps.filter((ramp) => ramp.target !== target);
        this.activeRamps.push(createRamp({
          target,
          from,
          to: event.to,
          startBeat: item.at,
          endBeat: item.at + event.durationBars * this.barBeats,
        }));
      } else if (event.kind === 'cue') {
        this.hud.emit('cue', { text: event.text, partId: event.partId }, transport.beats);
      }
    }
    const stillActive = [];
    for (const ramp of this.activeRamps) {
      const value = Math.round(sampleRamp(ramp, transport.beats) * 1_000_000) / 1_000_000;
      await this.adapter.setParam(ramp.target, value);
      if (!rampComplete(ramp, transport.beats, EPSILON_BEATS)) stillActive.push(ramp);
    }
    this.activeRamps = stillActive;
  }

  processTimed(transport) {
    const run = () => {
      this.stageTimedReady(transport);
      return this.runTimed(transport);
    };
    this.timedWork = this.timedWork.then(run, run);
    return this.timedWork;
  }

  // The timed pump rides its own transport-tick subscription, so it keeps
  // firing at full tick cadence even while the engine's frame listener is
  // starved by a slow adapter await. stageTimedCallback lets the engine
  // place adapter work that must land at an exact beat (capture metronome
  // enables and early capture-monitor gates) on that proven lane without
  // becoming a compiled event; a thrown error propagates to the pump caller
  // like any timed action. cancelTimedCallback drops a staged-but-unfired item.
  stageTimedCallback(at, run) {
    const item = { at, run };
    if (!this.cancelled) this.timed.push(item);
    return item;
  }

  cancelTimedCallback(item) {
    this.timed = this.timed.filter((entry) => entry !== item);
  }

  stageTimed({ event, targetBeat }, queuedBeat) {
    this.timed.push({ at: targetBeat, event });
    this.hud.emit('actionQueued', {
      actionId: event.actionId,
      kind: event.kind,
      partId: event.partId,
      targetBeat,
      ...this.hudAssignment(event),
    }, queuedBeat);
  }

  stageTimedReady(transport) {
    if (this.cancelled) return;
    for (const event of this.events) {
      if (!TIMED_KINDS.has(event.kind)) continue;
      const key = eventKey(event);
      if (this.dispatched.has(key)) continue;
      if (this.blockedFrom !== null && event.partIndex >= this.blockedFrom) continue;
      if (this.skippedParts.has(event.partIndex)) continue;
      const targetBeat = this.eventTargetBeat(event);
      if (transport.beats + EPSILON_BEATS < targetBeat - this.eventLookaheadBeats(event)) continue;
      this.dispatched.add(key);
      if (transport.beats + EPSILON_BEATS >= targetBeat) {
        this.errors.push({
          code: 'scheduler.missed_lookahead',
          actionId: event.actionId,
          targetBeat,
          observedBeat: transport.beats,
        });
        continue;
      }
      this.stageTimed({ event, targetBeat }, transport.beats);
    }
  }

  async manualParamChange(target, value) {
    const resolved = this.parameterTarget(target);
    this.activeRamps = this.activeRamps.filter((ramp) => ramp.target !== resolved);
    const readback = await this.adapter.setParam(resolved, value);
    this.manualOverrides.mark(resolved, readback);
    this.hud.emit('manualOverride', {
      target,
      resolvedTarget: resolved,
      value: readback,
    }, (await this.adapter.getTransport()).beats);
    return readback;
  }

  async dispatch(event, targetBeat, queuedBeat) {
    const assignment = event.loop ? this.bindings.loops[event.source]?.[event.loop] : undefined;
    const assetAssignment = event.asset ? this.bindings.assets?.[event.asset] : undefined;
    let readback;
    try {
      if (['launchClip', 'triggerOneShot'].includes(event.kind)) {
        [readback] = await this.dispatchGuardedLaunches([{
          event,
          targetBeat,
          track: assetAssignment.track,
          slot: assetAssignment.slot,
        }], async ([launchGuard]) => [await this.assets.firePlanned(event.asset, {
          launchGuard: joinedLaunchGuard(event, launchGuard),
        })]);
      } else if (event.kind === 'stopAsset') {
        const stopWork = this.assets.stop(event.asset);
        this.clearTrackLaunchThrough(assetAssignment.track, targetBeat);
        readback = await stopWork;
      }
    } catch (error) {
      let trackReadback;
      const failedTrack = assignment?.track ?? assetAssignment?.track;
      if (failedTrack && typeof this.adapter.inspectTrack === 'function') {
        try { trackReadback = await this.adapter.inspectTrack(failedTrack); } catch {}
      }
      error.details = {
        ...error.details,
        actionId: event.actionId,
        kind: event.kind,
        targetBeat,
        ...(trackReadback ? { trackReadbackJson: JSON.stringify(trackReadback) } : {}),
      };
      throw error;
    }
    this.hud.emit('actionQueued', {
      actionId: event.actionId,
      kind: event.kind,
      partId: event.partId,
      targetBeat,
      ...this.hudAssignment(event, assignment),
      ...(readback === undefined ? {} : { readback }),
    }, readback?.requestedAtBeat ?? queuedBeat);
  }

  // C11 F4: reserved Stop Button rows are unrecordable and unfireable, even
  // when a mis-bound bank resolves onto one.
  assertNotStopRow(prepared, verb) {
    for (const { assignment, event } of prepared) {
      if (!assignment) continue;
      if (Number.isInteger(assignment.stopSlot) && assignment.slot === assignment.stopSlot) {
        throw new AdapterError('slot.stop_button', `refusing to ${verb} into a reserved Stop Button row`, {
          track: assignment.track,
          slot: assignment.slot,
          source: event.source,
          loop: event.loop,
        });
      }
    }
  }

  // V3: read the play targets once, batched where the adapter supports it, and
  // mark the empty ones. This costs one slot read per scheduled Play batch, and
  // a Play is dispatched at queue time — bars ahead of its target beat — so the
  // read is nowhere near the bar line it has to hit.
  async markEmptyLoopSkips(prepared) {
    const candidates = prepared.filter(
      ({ assignment, autoPlayHandoff }) => assignment && !autoPlayHandoff,
    );
    if (candidates.length === 0) return;
    const requests = candidates.map(({ assignment }) => ({
      track: assignment.track,
      slot: assignment.slot,
    }));
    const slots = typeof this.adapter.getSlots === 'function'
      ? await this.adapter.getSlots(requests)
      : await Promise.all(requests.map(({ track, slot }) => this.adapter.getSlot(track, slot)));
    for (const [index, item] of candidates.entries()) {
      if (slots[index]?.hasClip) continue;
      item.skippedEmptyLoop = true;
      this.hud.emit(
        'missingLoop',
        { source: item.event.source, loop: item.event.loop },
        item.queuedBeat,
      );
    }
  }

  // C11 F5: when a capture arms, focus Live's selection on the capture's
  // Source track so Push follows the instrument being recorded. Fired once
  // per capture dispatch; the performer's own selection is otherwise left
  // alone.
  //
  // H8 (2026-09-08): a failure here is REPORTED. At the rig, Push did not follow
  // to the Keys Source, the pads stayed dim, and the keys take could not be
  // played - and this method ended in `.catch(() => {})`, so nothing anywhere
  // recorded whether the call even reached Live. Three candidate causes were
  // left standing with no way to separate them. Selection stays fire-and-forget
  // (UI work must never delay a launch), but its failure lands in the
  // scheduler's errors, which every gate reads, and on the HUD, where a
  // performer can select the track by hand instead of finding out from dim pads.
  //
  // KR walk (maintainer at the rig, 2026-09-15): a record request leaves bars ahead
  // of its boundary, so a later capture's focus took Push off a MIDI take that
  // had not finished (or begun). A focus now waits until every MIDI take on
  // another Source track that runs before this capture starts has ended; with
  // none in the way it still moves at queue time, because a late focus leaves
  // the pads dim (H8). Back-to-back MIDI takes hand over at the bar line.
  focusCaptureSource(source, queuedBeat, targetBeat = queuedBeat) {
    if (typeof this.adapter.selectTrack !== 'function') return;
    const sourceTrack = this.bindings.sources?.[source]?.track;
    if (!sourceTrack) return;
    const busyUntil = this.midiTakeEndBefore(sourceTrack, queuedBeat, targetBeat);
    if (busyUntil === null) {
      this.selectCaptureSource(source, sourceTrack, queuedBeat);
      return;
    }
    this.stageTimedCallback(busyUntil, (transport) => {
      this.selectCaptureSource(source, sourceTrack, transport.beats);
    });
  }

  sourceType(source) {
    return (this.compiled.song.sources ?? []).find(({ alias }) => alias === source)?.type;
  }

  /** The latest end of a MIDI take on another track that is recording between `fromBeat` and `beforeBeat`. */
  midiTakeEndBefore(sourceTrack, fromBeat, beforeBeat) {
    const types = new Map((this.compiled.song.sources ?? []).map(({ alias, type }) => [alias, type]));
    let end = null;
    for (const event of this.events) {
      if (event.kind !== 'recordLoop' || types.get(event.source) !== 'midi') continue;
      if (this.skippedParts.has(event.partIndex)) continue;
      if (this.bindings.sources?.[event.source]?.track === sourceTrack) continue;
      const start = this.eventTargetBeat(event);
      const takeEnd = start + event.durationBars * this.barBeats;
      if (start >= beforeBeat - EPSILON_BEATS || takeEnd <= fromBeat + EPSILON_BEATS) continue;
      end = Math.max(end ?? takeEnd, takeEnd);
    }
    return end;
  }

  selectCaptureSource(source, sourceTrack, queuedBeat) {
    if (this.cancelled || this.lastFocusedSource === sourceTrack) return;
    this.focusTrack(source, sourceTrack, queuedBeat);
  }

  // Monitor focus (maintainer at the rig, 2026-09-18: "the focus is left on drums
  // so when i go back to solo piano over it it still looks like a drum pad").
  // A performer's monitor tap on a MIDI Source moves Live's selection to that
  // Source's track, and the last command wins: it moves even mid-take, and a
  // capture's focus of the same track afterwards is a no-op while a capture
  // on another track still moves. The engine resolves the bank id to its
  // track and passes the beat it happened at.
  focusPerformerSource(source, sourceTrack, beat) {
    if (this.cancelled || typeof this.adapter.selectTrack !== 'function' || !sourceTrack) return;
    this.focusTrack(source, sourceTrack, beat);
  }

  // ODR fix 3 (the maintainer's rig, 2026-10-01): Live implicitly arms the selected
  // MIDI track and session record records into it, while the LOM `arm`
  // reads false — the Source the capture focus had put on Push grew a ghost
  // clip of the take's own playback. While the switch is on, the selection
  // is parked on an overdubbing lane (armed already, so nothing changes for
  // it) and every focus request waits; when the switch goes off the last
  // request wins, the focus the hold interrupted by default.
  async holdFocus(source, laneTrack, sourceTrack) {
    if (typeof this.adapter.selectTrack !== 'function') return;
    this.focusHold ??= { source, track: this.lastFocusedSource ?? sourceTrack };
    await this.adapter.selectTrack(laneTrack);
  }

  releaseFocus(beat) {
    const hold = this.focusHold;
    if (!hold) return;
    this.focusHold = null;
    this.lastFocusedSource = null;
    if (hold.track) this.focusTrack(hold.source, hold.track, beat);
  }

  focusTrack(source, sourceTrack, beat) {
    this.lastFocusedSource = sourceTrack;
    if (this.focusHold) {
      this.focusHold = { source, track: sourceTrack };
      return;
    }
    void Promise.resolve(this.adapter.selectTrack(sourceTrack)).catch((error) => {
      const message = error?.message ?? String(error);
      // PF5: H8 kept only the message, and the ids had to be inferred from the
      // Set file. Keep the adapter's code and details (expected / actual ids).
      const failure = {
        source,
        track: sourceTrack,
        message,
        cause: error?.code ?? null,
        details: error?.details && typeof error.details === 'object' ? { ...error.details } : {},
      };
      this.errors.push({ code: 'scheduler.focus_failed', ...failure });
      this.hud.emit('focusFailed', failure, beat);
    });
  }

  async dispatchRecordBatch(items) {
    const prepared = items.map(({ event, targetBeat, queuedBeat }) => ({
      assignment: this.bindings.loops[event.source]?.[event.loop],
      event,
      targetBeat,
      queuedBeat,
    }));
    this.assertNotStopRow(prepared, 'record');
    const requests = prepared.map(({ assignment, event }) => ({
      track: assignment.track,
      slot: assignment.slot,
      options: {
        recordLengthBeats: event.durationBars * this.barBeats,
        quantization: 'bar',
        ...(this.adapter.capabilities?.deferredBarRecordLaunch === true
          ? { deferToBarWindow: true }
          : {}),
      },
    }));
    let armedReadbacks;
    const readbacks = await this.dispatchGuardedLaunches(
      prepared.map(({ assignment, event, targetBeat }) => ({
        event,
        targetBeat,
        track: assignment.track,
        slot: assignment.slot,
      })),
      async (launchGuards) => {
        const guardedRequests = requests.map((request, index) => ({
          ...request,
          options: { ...request.options, ...launchGuards[index] },
        }));
        if (typeof this.adapter.armAndFireSlots === 'function') {
          const results = await this.adapter.armAndFireSlots(guardedRequests);
          armedReadbacks = results.map(({ armed }) => armed);
          return results;
        }
        armedReadbacks = await Promise.all(
          prepared.map(({ assignment }) => this.adapter.arm(assignment.track, true)),
        );
        return Promise.all(guardedRequests.map(({ track, slot, options }) => (
          this.adapter.fireSlot(track, slot, options)
        )));
      },
    );
    // C11 F5: Push focus follows the capture AFTER the launches are on the
    // wire — selection is UI work and must never queue ahead of a launch.
    for (const { event, queuedBeat, targetBeat } of prepared) {
      this.focusCaptureSource(event.source, queuedBeat, targetBeat);
    }
    for (const [index, {
      assignment, event, targetBeat, queuedBeat,
    }] of prepared.entries()) {
      this.currentRunRecordingKeys.add(eventKey(event));
      this.lastRecord = { ...event, track: assignment.track, slot: assignment.slot };
      // C11 F4: name the capture "<loop alias> · take N" as soon as the clip
      // exists, so a performer can tell takes apart in Live.
      this.captureTakes ??= new Map();
      this.pendingCaptureNames ??= [];
      const takeKey = `${event.source}\u0000${event.loop}`;
      const take = (this.captureTakes.get(takeKey) ?? 0) + 1;
      this.captureTakes.set(takeKey, take);
      this.pendingCaptureNames.push({
        track: assignment.track,
        slot: assignment.slot,
        name: `${event.loop} · take ${take}`,
        attempts: 0,
      });
      this.hud.emit('recordingLaneArm', {
        phase: 'dispatch',
        actionId: event.actionId,
        partId: event.partId,
        track: assignment.track,
        targetBeat,
        armed: armedReadbacks[index],
      }, targetBeat - this.eventLookaheadBeats(event));
      this.hud.emit('actionQueued', {
        actionId: event.actionId,
        kind: event.kind,
        partId: event.partId,
        targetBeat,
        ...this.hudAssignment(event, assignment),
        readback: readbacks[index],
      }, readbacks[index]?.requestedAtBeat ?? queuedBeat);
    }
  }

  async dispatchStopBatch(items) {
    const prepared = items.map(({ event, targetBeat, queuedBeat }) => ({
      assignment: this.bindings.loops[event.source]?.[event.loop],
      event,
      targetBeat,
      queuedBeat,
    }));
    // Series OD: an OVERDUB's own end stop is queued up to a bar ahead; its
    // lane must stay armed until the window closes, which disarms it itself.
    const disarming = prepared.filter(({ event }) => event.synthetic !== 'overdubStop');
    await Promise.all(disarming.map(({ assignment }) => this.adapter.arm(assignment.track, false)));
    for (const { assignment, event, targetBeat } of disarming) {
      this.hud.emit('recordingLaneArm', {
        phase: 'disarm',
        actionId: event.actionId,
        partId: event.partId,
        track: assignment.track,
        targetBeat,
        armed: false,
      }, targetBeat - this.eventLookaheadBeats(event));
    }
    const stopWork = Promise.all(prepared.map(({ assignment }) => (
      this.adapter.queueStopTrack(assignment.track, assignment.stopSlot ?? 0, { quantization: 'bar' })
    )));
    for (const { assignment, targetBeat } of prepared) {
      this.clearTrackLaunchThrough(assignment.track, targetBeat);
    }
    const readbacks = await stopWork;
    for (const [index, {
      assignment, event, targetBeat, queuedBeat,
    }] of prepared.entries()) {
      this.hud.emit('actionQueued', {
        actionId: event.actionId,
        kind: event.kind,
        partId: event.partId,
        targetBeat,
        ...this.hudAssignment(event, assignment),
        readback: readbacks[index],
      }, readbacks[index]?.requestedAtBeat ?? queuedBeat);
    }
  }

  async dispatchPlayBatch(items) {
    const prepared = items.map(({ event, targetBeat, queuedBeat }) => ({
      assignment: this.playAssignment(event),
      event,
      targetBeat,
      queuedBeat,
      autoPlayHandoff: this.isAutoPlayHandoff(event, targetBeat),
    }));
    this.assertNotStopRow(prepared, 'launch');
    // V3: a Loop whose take was removed after the plan compiled is a skip, not
    // a failure. On 2026-09-04 the bulk launch met an empty slot and
    // `slot.empty` ("bulk slot launch requires an existing clip") took a queued
    // recovery down with it, mid-show. The compiler already refuses a Play that
    // statically precedes its record, so reaching here means something emptied
    // the slot at runtime — Cancel then, V2's Restart Song now. reconcileState
    // has always answered this by reporting `missingLoop` and firing nothing;
    // a scheduled Play now answers it the same way.
    await this.markEmptyLoopSkips(prepared);
    const launches = prepared.filter(
      ({ autoPlayHandoff, skippedEmptyLoop }) => !autoPlayHandoff && !skippedEmptyLoop,
    );
    const launchReadbacks = launches.length === 0
      ? []
      : await this.dispatchGuardedLaunches(
        launches.map(({ assignment, event, targetBeat }) => ({
          event,
          targetBeat,
          track: assignment.track,
          slot: assignment.slot,
        })),
        async (launchGuards) => (typeof this.adapter.fireSlots === 'function'
          ? this.adapter.fireSlots(launches.map(({ assignment }, index) => ({
            track: assignment.track,
            slot: assignment.slot,
            options: {
              quantization: 'bar',
              idempotentIfPlaying: true,
              ...launchGuards[index],
            },
          })))
          : Promise.all(launches.map(({ assignment }, index) => (
            this.adapter.fireSlot(assignment.track, assignment.slot, {
              quantization: 'bar',
              idempotentIfPlaying: true,
              ...launchGuards[index],
            })
          )))),
      );
    let launchIndex = 0;
    const readbacks = prepared.map(({ autoPlayHandoff, skippedEmptyLoop }) => {
      if (autoPlayHandoff) return { autoPlayHandoff: true };
      if (skippedEmptyLoop) return { skippedEmptyLoop: true };
      return launchReadbacks[launchIndex++];
    });
    for (const [index, {
      assignment, event, targetBeat, queuedBeat,
    }] of prepared.entries()) {
      this.hud.emit('actionQueued', {
        actionId: event.actionId,
        kind: event.kind,
        partId: event.partId,
        targetBeat,
        ...this.hudAssignment(event, assignment),
        readback: readbacks[index],
      }, readbacks[index]?.requestedAtBeat ?? queuedBeat);
    }
  }

  eventTrack(event) {
    if (event.loop) return this.bindings.loops[event.source]?.[event.loop]?.track;
    if (['monitorOn', 'monitorOff'].includes(event.kind)) {
      const source = this.bindings.sources?.[event.source];
      return source?.track ?? source;
    }
    if (['launchClip', 'stopAsset', 'triggerOneShot'].includes(event.kind)) {
      return this.bindings.assets?.[event.asset]?.track;
    }
    return undefined;
  }

  reserveTrackLaunches(items) {
    const reservations = items.map(({ event, targetBeat, track, slot }) => {
      if (!TRACK_LAUNCH_KINDS.has(event.kind) || !track || !Number.isInteger(slot)) {
        throw new AdapterError('scheduler.launch_binding', 'track launch lacks an exact binding', {
          actionId: event.actionId,
          kind: event.kind,
          track,
          slot,
        });
      }
      return {
        previous: this.lastTrackLaunch.get(track),
        current: {
          actionId: event.actionId,
          kind: event.kind,
          partId: event.partId,
          targetBeat,
          track,
          slot,
          status: 'reserved',
          supersededStop: this.supersededStopsByLaunch.get(event),
        },
      };
    });
    const tracks = reservations.map(({ current }) => current.track);
    if (new Set(tracks).size !== tracks.length) {
      throw new AdapterError('scheduler.launch_duplicate_track', 'launch batch repeats a physical track', {
        tracks,
      });
    }
    for (const { current } of reservations) {
      // A deferred record can reserve bars ahead; an earlier ordinary launch
      // arriving afterwards must not clobber the later reservation, so the
      // track always keeps its latest-boundary reservation.
      const existing = this.lastTrackLaunch.get(current.track);
      if (!existing || existing.targetBeat < current.targetBeat + EPSILON_BEATS) {
        this.lastTrackLaunch.set(current.track, current);
      }
    }
    return reservations;
  }

  eventStopTracks(event) {
    const track = this.eventTrack(event);
    return track ? [track] : [];
  }

  declaredInterveningStop(track, previousTargetBeat, currentTargetBeat) {
    let declared;
    for (const event of this.events) {
      if (!TRACK_STOP_KINDS.has(event.kind)) continue;
      if (this.skippedParts.has(event.partIndex)) continue;
      if (this.blockedFrom !== null && event.partIndex >= this.blockedFrom) continue;
      if (!this.eventStopTracks(event).includes(track)) continue;
      const targetBeat = this.eventTargetBeat(event);
      if (targetBeat <= previousTargetBeat + EPSILON_BEATS) continue;
      if (targetBeat >= currentTargetBeat - EPSILON_BEATS) continue;
      // A same-track launch on the stop's own boundary collapses that stop
      // before dispatch, so it cannot make the predecessor slot inactive.
      const superseded = this.events.some((launch) => (
        TRACK_LAUNCH_KINDS.has(launch.kind)
        && !this.skippedParts.has(launch.partIndex)
        && (this.blockedFrom === null || launch.partIndex < this.blockedFrom)
        && this.eventTrack(launch) === track
        && Math.abs(this.eventTargetBeat(launch) - targetBeat) <= EPSILON_BEATS
      ));
      if (superseded) continue;
      if (!declared || targetBeat > declared.targetBeat) {
        declared = { actionId: event.actionId, kind: event.kind, targetBeat };
      }
    }
    return declared;
  }

  launchGuards(reservations) {
    return reservations.map(({ current, previous }) => {
      if (!previous) return { targetBeat: current.targetBeat };
      if (previous.targetBeat >= current.targetBeat - EPSILON_BEATS) {
        // The delivery headroom lets a deferred record reserve before an
        // earlier ordinary launch dispatches. That earlier launch is
        // legitimate and simply runs without a same-track guard; anything
        // else out of order remains a scheduler failure.
        if (
          previous.kind === 'recordLoop'
          && ['reserved', 'requesting'].includes(previous.status)
        ) {
          return { targetBeat: current.targetBeat };
        }
        throw new AdapterError(
          'scheduler.launch_order',
          'same-track launches do not have a strictly increasing target boundary',
          { current, previous },
        );
      }
      if (previous.status === 'failed') {
        throw new AdapterError(
          'scheduler.previous_launch_failed',
          'a prior same-track launch failed before the next launch window',
          { current, previous },
        );
      }
      const interveningStop = this.declaredInterveningStop(
        current.track,
        previous.targetBeat,
        current.targetBeat,
      );
      return {
        targetBeat: current.targetBeat,
        previousLaunch: {
          actionId: previous.actionId,
          kind: previous.kind,
          slot: previous.slot,
          targetBeat: previous.targetBeat,
          ...(interveningStop ? { interveningStop } : {}),
        },
      };
    });
  }

  async dispatchGuardedLaunches(items, launch) {
    const reservations = this.reserveTrackLaunches(items);
    try {
      const launchGuards = this.launchGuards(reservations);
      for (const { current } of reservations) current.status = 'requesting';
      const readbacks = await launch(launchGuards);
      if (!Array.isArray(readbacks) || readbacks.length !== reservations.length) {
        throw new AdapterError('scheduler.launch_readback', 'launch batch read-back is incomplete', {
          requested: reservations.length,
          actual: Array.isArray(readbacks) ? readbacks.length : undefined,
        });
      }
      for (const [index, { current }] of reservations.entries()) {
        current.status = 'accepted';
        current.readback = readbacks[index];
      }
      return readbacks;
    } catch (error) {
      for (const { current } of reservations) {
        current.status = 'failed';
        current.errorCode = error?.code ?? 'adapter.failed';
      }
      await this.reinstateSupersededStops(reservations, error);
      throw error;
    }
  }

  async reinstateSupersededStops(reservations, launchError) {
    const recoveries = reservations.filter(({ current }) => current.supersededStop);
    if (recoveries.length === 0) return;
    let transport;
    try {
      transport = await this.adapter.getTransport();
    } catch (error) {
      launchError.details = {
        ...launchError.details,
        supersededStopRecovery: [{
          status: 'rejected',
          code: error?.code ?? 'adapter.failed',
          message: error?.message ?? String(error),
        }],
      };
      return;
    }
    const settled = await Promise.allSettled(recoveries.map(async ({ current }) => {
      const stop = current.supersededStop;
      let readback;
      let mode;
      if (transport.beats + EPSILON_BEATS < stop.targetBeat) {
        if (stop.kind === 'stopLoop') {
          await this.adapter.arm(current.track, false);
        }
        readback = await this.adapter.queueStopTrack(current.track, stop.stopSlot, {
          quantization: 'bar',
        });
        mode = 'requeued';
      } else {
        readback = await this.adapter.stopTrackNow(current.track);
        mode = 'immediate';
      }
      this.clearTrackLaunchThrough(current.track, current.targetBeat);
      return {
        actionId: stop.actionId,
        launchActionId: current.actionId,
        mode,
        observedBeat: transport.beats,
        readback,
      };
    }));
    launchError.details = {
      ...launchError.details,
      supersededStopRecovery: settled.map((result, index) => (
        result.status === 'fulfilled'
          ? { status: 'fulfilled', ...result.value }
          : {
            status: 'rejected',
            actionId: recoveries[index].current.supersededStop.actionId,
            launchActionId: recoveries[index].current.actionId,
            code: result.reason?.code ?? 'adapter.failed',
            message: result.reason?.message ?? String(result.reason),
          }
      )),
    };
  }

  clearTrackLaunchThrough(track, targetBeat) {
    const launch = this.lastTrackLaunch.get(track);
    if (launch && launch.targetBeat <= targetBeat + EPSILON_BEATS) {
      this.lastTrackLaunch.delete(track);
    }
  }

  hudAssignment(event, assignment) {
    const asset = ['launchClip', 'stopAsset', 'triggerOneShot'].includes(event.kind)
      ? this.bindings.assets?.[event.asset]
      : undefined;
    const source = event.source ? this.bindings.sources?.[event.source] : undefined;
    const assetLabel = event.label ?? asset?.label;
    const sourceBankLabel = source?.sourceBankLabel ?? source?.preparedState;
    return {
      ...(event.source ? { source: event.source } : {}),
      ...(event.loop ? { loop: event.loop } : {}),
      ...(event.asset ? { asset: event.asset } : {}),
      ...(assetLabel ? { assetLabel } : {}),
      ...(sourceBankLabel ? { sourceBankLabel } : {}),
      ...(event.source || event.asset ? {
        laneLabel: event.source
          ? `${event.source}${sourceBankLabel ? ` · ${sourceBankLabel}` : ''}`
          : assetLabel ?? event.asset,
      } : {}),
      ...(event.durationBars ? { durationBars: event.durationBars } : {}),
      ...(assignment?.track || asset?.track || this.eventTrack(event)
        ? { track: assignment?.track ?? asset?.track ?? this.eventTrack(event) }
        : {}),
      ...(assignment?.slot !== undefined || asset?.slot !== undefined
        ? { slot: assignment?.slot ?? asset?.slot }
        : {}),
    };
  }

  // The maintainer's rig walk, 2026-09-18 (stall meter, harness/out journal): a deferred
  // record is SENT up to eight seconds early and the bridge holds it until
  // the bar before its target — by design, so a congested delivery still
  // lands. But the engine's frame tick awaited that reply through this pass,
  // so for the whole hold (6 s at 120 BPM) the engine lane was frozen and
  // everything it owns landed a bar late: the previous take's completion,
  // its input-gate close, the click turning off, a Part boundary. The
  // dispatch is therefore handed to the engine to track on its own
  // (`detachWork`): the pass returns at once, the reply still does its
  // post-launch work when it comes, a failure still reaches the HUD, and a
  // panic still drains it. Without an engine (scheduler tests) or without
  // the deferred capability, nothing changes.
  dispatchRecordBatchDetached(batch) {
    const work = this.dispatchRecordBatch(batch);
    if (
      this.adapter?.capabilities?.deferredBarRecordLaunch !== true
      || typeof this.detachWork !== 'function'
    ) return work;
    this.detachWork(work, batch.map(({ event }) => event.actionId));
    return Promise.resolve();
  }

  async dispatchKindBatch(batch) {
    if (batch[0].event.kind === 'recordLoop') return this.dispatchRecordBatchDetached(batch);
    if (batch[0].event.kind === 'stopLoop') return this.dispatchStopBatch(batch);
    if (batch[0].event.kind === 'playLoop' || batch[0].event.kind === 'overdubLoop') return this.dispatchPlayBatch(batch);
    if (batch.length === 1) {
      return this.dispatch(batch[0].event, batch[0].targetBeat, batch[0].queuedBeat);
    }
    if (
      ['launchClip', 'triggerOneShot'].includes(batch[0].event.kind)
      && typeof this.assets.firePlannedBatch === 'function'
    ) return this.dispatchAssetBatch(batch);
    return Promise.all(batch.map(({ event, targetBeat, queuedBeat }) => (
      this.dispatch(event, targetBeat, queuedBeat)
    )));
  }

  async dispatchAssetBatch(items) {
    const readbacks = await this.dispatchGuardedLaunches(items.map(({ event, targetBeat }) => {
      const assignment = this.bindings.assets?.[event.asset];
      return {
        event,
        targetBeat,
        track: assignment?.track,
        slot: assignment?.slot,
      };
    }), async (launchGuards) => this.assets.firePlannedBatch(
      items.map(({ event }) => event.asset),
      { launchGuards: launchGuards.map((guard, index) => joinedLaunchGuard(items[index].event, guard)) },
    ));
    for (const [index, { event, targetBeat, queuedBeat }] of items.entries()) {
      const assignment = this.bindings.assets?.[event.asset];
      this.hud.emit('actionQueued', {
        actionId: event.actionId,
        kind: event.kind,
        partId: event.partId,
        targetBeat,
        ...this.hudAssignment(event, assignment),
        readback: readbacks[index],
      }, readbacks[index]?.requestedAtBeat ?? queuedBeat);
    }
  }

  // A cosmetic name must never fail the performance, but it must never
  // vanish without a trace either: the F8R smoke left a take called
  // "ARR-L1-Audio 3" in Live and nothing anywhere said why.
  recordCaptureNameFailure(pending, code, reason) {
    this.captureNameFailures ??= [];
    this.captureNameFailures.push({
      code,
      reason,
      track: pending.track,
      slot: pending.slot,
      name: pending.name,
      attempts: pending.attempts,
    });
  }

  async nameCapture(pending) {
    try {
      await this.adapter.setClipName(pending.track, pending.slot, pending.name);
      return true;
    } catch (error) {
      this.recordCaptureNameFailure(pending, error?.code ?? 'clip.name', error?.message ?? 'naming failed');
      return false;
    }
  }

  // Apply at most one pending capture name per tick; a clip appears once
  // its fixed-length recording completes.
  async applyPendingCaptureName() {
    const pending = this.pendingCaptureNames?.[0];
    if (!pending || typeof this.adapter.setClipName !== 'function') return;
    pending.attempts += 1;
    const slot = await this.adapter.getSlot(pending.track, pending.slot);
    if (slot.hasClip && !slot.isRecording) {
      this.pendingCaptureNames.shift();
      await this.nameCapture(pending);
      return;
    }
    if (pending.attempts > 400 || (!slot.hasClip && !slot.isRecording && !slot.isTriggered
      && pending.attempts > 20)) {
      this.pendingCaptureNames.shift();
      this.recordCaptureNameFailure(pending, 'capture.name_abandoned', 'the recorded clip never appeared');
    }
  }

  // The naming poll rides the engine's frame lane, and real Live starves
  // that lane (the ten-song run lost it for over two beats). A song that
  // ends with a name still pending would silence the poll with cancelAll and
  // leave the take called after its track. Completion drains what is left:
  // the capture window is long over, so these reads contend with nothing.
  async flushPendingCaptureNames() {
    if (typeof this.adapter.setClipName !== 'function') return;
    const pending = this.pendingCaptureNames ?? [];
    this.pendingCaptureNames = [];
    for (const item of pending) {
      item.attempts += 1;
      let slot;
      try {
        slot = await this.adapter.getSlot(item.track, item.slot);
      } catch (error) {
        this.recordCaptureNameFailure(item, error?.code ?? 'slot.readback', error?.message ?? 'slot read failed');
        continue;
      }
      if (slot.hasClip && !slot.isRecording) {
        await this.nameCapture(item);
      } else {
        this.recordCaptureNameFailure(item, 'capture.name_abandoned', 'the recorded clip never appeared');
      }
    }
  }

  async tick(transport) {
    const decisionStartedAt = nowMilliseconds();
    const currentTransport = transport ?? await this.adapter.getTransport();
    if (this.cancelled) {
      this.recordDecision(nowMilliseconds() - decisionStartedAt);
      return;
    }
    this.prepareRecordings(currentTransport);
    // C11 FR repair: the naming poll must never flood the serial bridge —
    // at most one non-blocking getSlot per beat while names are pending.
    if (
      this.pendingCaptureNames?.length
      && !this.captureNamePollBusy
      && currentTransport.beats >= (this.nextCaptureNamePollBeat ?? -Infinity)
    ) {
      this.captureNamePollBusy = true;
      this.nextCaptureNamePollBeat = currentTransport.beats + 1;
      void this.applyPendingCaptureName()
        .catch(() => {})
        .finally(() => { this.captureNamePollBusy = false; });
    }
    for (let index = 0; index < this.warnings.length; index += 1) {
      const warning = this.warnings[index];
      if (this.emittedWarnings.has(index)) continue;
      if (this.blockedFrom !== null && warning.partIndex >= this.blockedFrom) continue;
      if (this.skippedParts.has(warning.partIndex)) continue;
      if (currentTransport.beats + EPSILON_BEATS >= this.warningTargetBeat(warning)) {
        this.emittedWarnings.add(index);
        this.hud.emit('warning', {
          text: warning.text,
          partId: warning.partId,
          actionId: warning.actionId,
          warningBars: this.events[index].warningBars,
        }, currentTransport.beats);
      }
    }
    this.stageTimedReady(currentTransport);
    const ready = [];
    for (const event of this.events) {
      if (TIMED_KINDS.has(event.kind) || ENGINE_KINDS.has(event.kind)) continue;
      const key = eventKey(event);
      if (this.dispatched.has(key)) continue;
      if (this.blockedFrom !== null && event.partIndex >= this.blockedFrom) continue;
      if (this.skippedParts.has(event.partIndex)) continue;
      const targetBeat = this.eventTargetBeat(event);
      if (currentTransport.beats + EPSILON_BEATS < targetBeat - this.eventLookaheadBeats(event)) {
        continue;
      }
      if (currentTransport.beats + EPSILON_BEATS >= targetBeat) {
        this.dispatched.add(key);
        this.errors.push({
          code: 'scheduler.missed_lookahead',
          actionId: event.actionId,
          targetBeat,
          observedBeat: currentTransport.beats,
        });
        continue;
      }
      if (event.kind === 'recordLoop') {
        // ODR (2026-10-01, overdub-engine-probe --joined, boot two): a REC
        // fired while session record is still on starts its take UNDER the
        // switch, and Live then holds the OFF until that take ends (two bars,
        // fourteen refused writes, for a REC one bar after the window). The
        // state machine owns the switch and says whether it is on
        // (`recordHold`); a REC inside its lookahead waits for the off to
        // land — its bar-quantized fire still reaches its bar.
        if (typeof this.recordHold === 'function' && this.recordHold()) continue;
        if (typeof this.adapter.armAndFireSlot !== 'function') {
          const preparation = this.recordPreparations.get(key);
          if (
            preparation?.status !== 'ready'
            || currentTransport.beats <= preparation.observedBeat + EPSILON_BEATS
          ) continue;
        }
      }
      ready.push({ event, key, targetBeat, queuedBeat: currentTransport.beats });
    }
    this.recordDecision(nowMilliseconds() - decisionStartedAt);
    // Claim the whole ready set before the first adapter await. PerformanceEngine
    // has an independent transport listener so future bar work can advance while
    // the full state-machine tick is waiting on a prior Live read-back.
    for (const item of ready) this.dispatched.add(item.key);
    await this.rejoinHeldVariants(currentTransport);
    const handled = new Set();
    const adapterReady = this.holdLateVariants(ready, currentTransport).filter(({ key }) => !handled.has(key));
    // A clip launch on a Live track already stops the clip currently playing
    // on that same track. When a Part boundary says "stop B, play A" on one
    // shared physical lane, sending the Stop Button first is not only
    // redundant: its read-back can delay the play command until after the
    // outgoing song has completed. Collapse the pair to the final desired
    // launch while retaining an auditable HUD event for the declared stop.
    for (const stop of adapterReady.filter(({ event }) => (
      ['stopLoop', 'stopAsset'].includes(event.kind)
    ))) {
      const stopTrack = this.eventTrack(stop.event);
      const supersedingPlay = adapterReady.find(({ event, targetBeat }) => (
        ['playLoop', 'recordLoop', 'launchClip', 'triggerOneShot'].includes(event.kind)
        && targetBeat === stop.targetBeat
        && this.eventTrack(event) === stopTrack
      ));
      // A deferred record can dispatch bars before its same-boundary stop
      // becomes ready, so the collapse must also recognize a same-track
      // launch that already left this batch through an earlier tick.
      const dispatchedLaunch = supersedingPlay ? undefined : (() => {
        const launch = this.lastTrackLaunch.get(stopTrack);
        return launch
          && launch.targetBeat === stop.targetBeat
          && launch.status !== 'failed'
          ? launch
          : undefined;
      })();
      if (!supersedingPlay && !dispatchedLaunch) continue;
      handled.add(stop.key);
      const assignment = stop.event.kind === 'stopAsset'
        ? this.bindings.assets?.[stop.event.asset]
        : this.bindings.loops[stop.event.source]?.[stop.event.loop];
      const supersededStop = {
        actionId: stop.event.actionId,
        kind: stop.event.kind,
        targetBeat: stop.targetBeat,
        track: stopTrack,
        stopSlot: assignment?.stopSlot ?? 0,
      };
      if (supersedingPlay) {
        this.supersededStopsByLaunch.set(supersedingPlay.event, supersededStop);
      } else {
        dispatchedLaunch.supersededStop = supersededStop;
      }
      this.hud.emit('actionQueued', {
        actionId: stop.event.actionId,
        kind: stop.event.kind,
        partId: stop.event.partId,
        targetBeat: stop.targetBeat,
        ...this.hudAssignment(stop.event, assignment),
        readback: {
          supersededBySameTrackPlay: true,
          supersededBySameTrackLaunch: true,
          actionId: supersedingPlay?.event.actionId ?? dispatchedLaunch.actionId,
        },
      }, currentTransport.beats);
    }
    for (const item of adapterReady) {
      if (handled.has(item.key)) continue;
      const sameTarget = adapterReady.filter(({ key, targetBeat }) => (
        !handled.has(key) && targetBeat === item.targetBeat
      ));
      const targetTracks = sameTarget.map(({ event }) => this.eventTrack(event));
      if (
        sameTarget.length > 1
        && targetTracks.every(Boolean)
        && new Set(targetTracks).size === targetTracks.length
      ) {
        const byKind = new Map();
        for (const targetItem of sameTarget) {
          const kind = targetItem.event.kind;
          if (!byKind.has(kind)) byKind.set(kind, []);
          byKind.get(kind).push(targetItem);
        }
        const priority = {
          launchClip: -1,
          triggerOneShot: -1,
          playLoop: 0,
          overdubLoop: 0,
          recordLoop: 1,
          stopAsset: 2,
          stopLoop: 2,
        };
        const batches = [...byKind.values()].sort((left, right) => (
          (priority[left[0].event.kind] ?? 1) - (priority[right[0].event.kind] ?? 1)
        ));
        await Promise.all(batches.map((batch) => this.dispatchKindBatch(batch)));
        for (const completed of sameTarget) {
          handled.add(completed.key);
        }
        continue;
      }
      const batchable = ['playLoop', 'recordLoop', 'stopLoop'].includes(item.event.kind);
      const batch = batchable
        ? adapterReady.filter(({ event, key, targetBeat }) => (
          !handled.has(key)
          && event.kind === item.event.kind
          && targetBeat === item.targetBeat
        ))
        : [item];
      await this.dispatchKindBatch(batch);
      for (const completed of batch) {
        handled.add(completed.key);
      }
    }
  }

  recordDecision(durationMs) {
    if (!Number.isFinite(durationMs) || durationMs < 0) return;
    const metrics = this.decisionMetrics;
    metrics.count += 1;
    metrics.maxMs = Math.max(metrics.maxMs, durationMs);
    const bin = Math.floor(durationMs / metrics.binWidthMs);
    if (bin >= metrics.bins.length) {
      metrics.overflow += 1;
      return;
    }
    metrics.bins[bin] += 1;
  }

  diagnostics() {
    return {
      decisionMetrics: {
        ...this.decisionMetrics,
        bins: [...this.decisionMetrics.bins],
      },
      dispatchedCount: this.dispatched.size,
      errors: this.errors.map((error) => ({ ...error })),
      captureNameFailures: (this.captureNameFailures ?? []).map((failure) => ({ ...failure })),
    };
  }
}
