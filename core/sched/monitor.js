import { AdapterError } from '../adapter/adapter.js';

function descriptor(value, fallback) {
  if (typeof value === 'string') return { track: value, sourceBankId: value };
  if (value && typeof value === 'object') {
    return {
      ...value,
      track: value.track ?? fallback,
      sourceBankId: value.sourceBankId ?? value.track ?? fallback,
    };
  }
  return { track: fallback, sourceBankId: fallback };
}

export class MonitorController {
  constructor({
    adapter,
    sourceInputs = {},
    sourceTracks = {},
    initialStates = {},
    // The Sources the current Song binds. The transition's routing pass
    // leaves exactly these unmuted (`muted: !active`); every other Source
    // Bank track sits muted, so an overlay gate opened on one would read
    // back fine and sound nothing (maintainer at the rig, 2026-09-09).
    activeSources = [],
    now = () => performance.now(),
  }) {
    this.adapter = adapter;
    this.now = now;
    const sources = new Set([...Object.keys(sourceTracks), ...Object.keys(sourceInputs)]);
    this.sourceInputs = Object.fromEntries([...sources].map((source) => [
      source,
      descriptor(sourceInputs[source] ?? sourceTracks[source], source),
    ]));
    this.desired = new Map(Object.entries(initialStates).map(([source, enabled]) => (
      [source, Boolean(enabled)]
    )));
    // Capture overlay: sources whose gate is held open for an active capture
    // window. Planned actions never touch this set, so dropping an overlay
    // simply re-applies the planned state — there is no snapshot to go stale.
    this.captureOpen = new Set();
    // S2e performer overlay: the Sources the performer chose to hear on the
    // HUD's monitor rail — one MIDI Source at most (a radio), any audio
    // Sources (toggles). Like the capture overlay it is ORed with the plan
    // and never closes a gate the plan opened; a selection replaces the set
    // atomically and re-applies only the banks whose effective state changed.
    this.performerOpen = new Set();
    this.activeSources = new Set(activeSources);
    // Last effective gate value written per physical Source Bank; redundant
    // applies skip the adapter entirely (spares real bridge traffic).
    this.appliedBanks = new Map();
    // Last effective mute written per bank. Effective mute = NOT (planned
    // active OR performer open); a bank with no entry sits at the plan's
    // mute, which the transition wrote, so only the overlay ever changes it
    // and only those changes reach the adapter.
    this.appliedMutes = new Map();
    // Writes serialize per physical bank: a caller deduping against an
    // in-flight write must wait for its outcome, never report success off
    // a write that then fails.
    this.bankWriteChains = new Map();
  }

  sourceDescriptor(source) {
    return this.sourceInputs[source] ?? descriptor(undefined, source);
  }

  bankEnabled(sourceBankId) {
    for (const [source, enabled] of this.desired) {
      if (enabled && this.sourceDescriptor(source).sourceBankId === sourceBankId) return true;
    }
    for (const source of this.captureOpen) {
      if (this.sourceDescriptor(source).sourceBankId === sourceBankId) return true;
    }
    for (const source of this.performerOpen) {
      if (this.sourceDescriptor(source).sourceBankId === sourceBankId) return true;
    }
    return false;
  }

  bankActive(sourceBankId) {
    for (const source of this.activeSources) {
      if (this.sourceDescriptor(source).sourceBankId === sourceBankId) return true;
    }
    return false;
  }

  bankMuted(sourceBankId) {
    if (this.bankActive(sourceBankId)) return false;
    for (const source of this.performerOpen) {
      if (this.sourceDescriptor(source).sourceBankId === sourceBankId) return false;
    }
    return true;
  }

  // S2f: the banks the show itself holds open — an authored Monitor On or an
  // active capture window — regardless of the performer overlay. The HUD
  // renders these lit-but-locked: the rail can add to them, never close them.
  plannedOpenBanks() {
    const banks = new Set();
    for (const [source, enabled] of this.desired) {
      if (enabled) banks.add(this.sourceDescriptor(source).sourceBankId);
    }
    for (const source of this.captureOpen) banks.add(this.sourceDescriptor(source).sourceBankId);
    return banks;
  }

  async apply(source, requested, { measure = false } = {}) {
    const input = this.sourceDescriptor(source);
    const chain = this.bankWriteChains.get(input.sourceBankId) ?? Promise.resolve();
    const run = chain
      .catch(() => {})
      .then(() => this.applyNow(source, requested, input, { measure }));
    this.bankWriteChains.set(input.sourceBankId, run);
    try {
      return await run;
    } finally {
      if (this.bankWriteChains.get(input.sourceBankId) === run) {
        this.bankWriteChains.delete(input.sourceBankId);
      }
    }
  }

  async applyNow(source, requested, input, { measure = false } = {}) {
    const inputEnabled = this.bankEnabled(input.sourceBankId);
    // Pre-recorded so overlapping applies for the same bank dedupe to a
    // single write, then rolled back on a failed write so a retry is not
    // skipped as unchanged.
    const hadPrevious = this.appliedBanks.has(input.sourceBankId);
    const previous = this.appliedBanks.get(input.sourceBankId);
    const unchanged = hadPrevious && previous === inputEnabled;
    this.appliedBanks.set(input.sourceBankId, inputEnabled);
    let gate;
    try {
      gate = await this.writeGate({
        source, requested, input, inputEnabled, unchanged, measure,
      });
    } catch (error) {
      if (this.appliedBanks.get(input.sourceBankId) === inputEnabled) {
        if (hadPrevious) this.appliedBanks.set(input.sourceBankId, previous);
        else this.appliedBanks.delete(input.sourceBankId);
      }
      throw error;
    }
    return { ...gate, muted: await this.writeMute(source, input) };
  }

  // The mute the bank's track is known to hold: the last read-back, or the
  // plan's `!active` the transition wrote before this controller existed.
  recordedMute(sourceBankId) {
    return this.appliedMutes.has(sourceBankId)
      ? this.appliedMutes.get(sourceBankId)
      : !this.bankActive(sourceBankId);
  }

  // The overlay's own mute write: the bank's track is unmuted while a
  // performer holds it and back at the plan's mute (`!active`) once it
  // leaves. Recorded only after the read-back, so a failed write is retried
  // by the next apply on the bank.
  async writeMute(source, input) {
    const bankId = input.sourceBankId;
    const muted = this.bankMuted(bankId);
    if (this.recordedMute(bankId) === muted) return muted;
    const readback = await this.adapter.configureTrack(input.track, { muted });
    if (readback?.muted !== muted) {
      throw new AdapterError('monitor.mute_readback', 'Source mute read-back did not match', {
        source,
        sourceBankId: bankId,
        track: input.track,
        requested: muted,
        readback: readback?.muted,
      });
    }
    this.appliedMutes.set(bankId, muted);
    return muted;
  }

  captureTiming(requestedAtMs) {
    if (requestedAtMs === undefined) return {};
    const completedAtMs = this.now();
    return {
      requestedAtMs,
      completedAtMs,
      durationMs: Math.max(0, completedAtMs - requestedAtMs),
    };
  }

  async writeGate({ source, requested, input, inputEnabled, unchanged, measure }) {
    const requestedAtMs = measure ? this.now() : undefined;
    if (input.captureInputRouting && typeof this.adapter.setInputGate === 'function') {
      if (unchanged) {
        return {
          source,
          track: input.track,
          sourceBankId: input.sourceBankId,
          requested,
          inputEnabled,
          inputRouting: inputEnabled
            ? input.captureInputRouting
            : input.idleInputRouting ?? 'No Input',
          monitoringState: 'in',
          ...this.captureTiming(requestedAtMs),
        };
      }
      const readback = await this.adapter.setInputGate(input.track, {
        enabled: inputEnabled,
        captureInputRouting: input.captureInputRouting,
        ...(input.captureInputSubRouting
          ? { captureInputSubRouting: input.captureInputSubRouting }
          : {}),
        ...(input.idleInputRouting ? { idleInputRouting: input.idleInputRouting } : {}),
      });
      const expectedRoute = inputEnabled
        ? input.captureInputRouting
        : input.idleInputRouting ?? 'No Input';
      const timing = this.captureTiming(requestedAtMs);
      if (
        readback?.enabled !== inputEnabled
        || readback?.inputRouting !== expectedRoute
        || readback?.monitoringState !== 'in'
      ) {
        throw new AdapterError('monitor.input_gate_readback', 'input-gate read-back did not match', {
          source,
          sourceBankId: input.sourceBankId,
          requested: inputEnabled,
          expectedRoute,
          readback,
        });
      }
      return {
        source,
        track: input.track,
        sourceBankId: input.sourceBankId,
        requested,
        inputEnabled,
        inputRouting: readback.inputRouting,
        monitoringState: readback.monitoringState,
        ...timing,
      };
    }
    if (unchanged) {
      return {
        source,
        track: input.track,
        sourceBankId: input.sourceBankId,
        requested,
        inputEnabled,
        thru: inputEnabled,
        ...this.captureTiming(requestedAtMs),
      };
    }
    const thru = await this.adapter.setThru(input.track, inputEnabled);
    const timing = this.captureTiming(requestedAtMs);
    if (thru !== inputEnabled) {
      throw new AdapterError('monitor.thru_readback', 'Thru read-back did not match the requested state', {
        source,
        requested: inputEnabled,
        readback: thru,
      });
    }
    return {
      source,
      track: input.track,
      sourceBankId: input.sourceBankId,
      requested,
      inputEnabled,
      thru,
      ...timing,
    };
  }

  async set(source, enabled) {
    if (typeof enabled !== 'boolean') {
      throw new AdapterError('monitor.enabled', 'monitor enabled value must be boolean');
    }
    this.desired.set(source, enabled);
    return this.apply(source, enabled);
  }

  async openCapture(source) {
    this.captureOpen.add(source);
    try {
      return await this.apply(source, true, { measure: true });
    } catch (error) {
      // A failed write must not leave the overlay claiming an open gate —
      // the next tick sees the source still un-opened and retries.
      this.captureOpen.delete(source);
      throw error;
    }
  }

  async closeCapture(source) {
    this.captureOpen.delete(source);
    try {
      return await this.apply(source, this.desired.get(source) ?? false, { measure: true });
    } catch (error) {
      // The gate is physically still open; keep the overlay so the next
      // tick retries the close instead of abandoning a live input.
      this.captureOpen.add(source);
      throw error;
    }
  }

  clearCaptureOverlays() {
    this.captureOpen.clear();
  }

  // S2e: replace the performer overlay with `{ midi, audio }` — one MIDI
  // Source id or null, any audio Source ids — and write only the banks whose
  // effective (planned OR capture OR performer) state changed. The selection
  // is recorded before the writes so a concurrent apply on the same bank sees
  // the new overlay; a failed write rejects and leaves the selection standing,
  // so the next selection (or a clear) retries the bank.
  async selectPerformer({ midi = null, audio = [] } = {}) {
    if (midi !== null && !(typeof midi === 'string' && midi)) {
      throw new AdapterError('monitor.performer_selection', 'performer MIDI selection must be one Source id or null', { midi });
    }
    if (!Array.isArray(audio) || audio.some((source) => !(typeof source === 'string' && source))) {
      throw new AdapterError('monitor.performer_selection', 'performer audio selection must be a list of Source ids', { audio });
    }
    const next = new Set([...(midi ? [midi] : []), ...audio]);
    const touched = new Set([...this.performerOpen, ...next]);
    const bankRepresentative = new Map();
    const before = new Map();
    for (const source of touched) {
      const bankId = this.sourceDescriptor(source).sourceBankId;
      if (!bankRepresentative.has(bankId)) bankRepresentative.set(bankId, source);
      before.set(bankId, this.bankEnabled(bankId));
    }
    this.performerOpen = next;
    const changed = [...bankRepresentative].filter(([bankId]) => (
      this.bankEnabled(bankId) !== before.get(bankId)
      || this.bankMuted(bankId) !== this.recordedMute(bankId)
    ));
    const applied = await Promise.all(changed.map(([bankId, source]) => (
      this.apply(source, this.bankEnabled(bankId))
    )));
    return { midi, audio: [...audio], applied };
  }

  clearPerformer() {
    return this.selectPerformer({ midi: null, audio: [] });
  }

  async setAll(states) {
    for (const [source, enabled] of Object.entries(states)) {
      if (typeof enabled !== 'boolean') {
        throw new AdapterError('monitor.enabled', 'monitor enabled value must be boolean', { source });
      }
      this.desired.set(source, enabled);
    }
    const representatives = new Map();
    for (const source of this.desired.keys()) {
      const input = this.sourceDescriptor(source);
      representatives.set(input.sourceBankId, source);
    }
    return Promise.all([...representatives.values()].map((source) => (
      this.apply(source, this.desired.get(source))
    )));
  }
}
