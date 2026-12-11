import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  createHudView,
  deriveSongMap,
  isHudEvent,
  mergeHudView,
  reduceHudEvent,
} from '../../hud/event-contract.js';
import { AssetLauncher } from '../../core/assets/assets.js';
import { serializeError } from '../../core/adapter/adapter.js';
import { createBridgeCircuit } from '../../core/adapter/circuit.js';
import { meterGridAtBeat } from '../../core/adapter/meter-grid.js';
import {
  createPreparedAssetCatalogue,
  reconcilePreparedAssetReferences,
  resolvePreparedAssetBindings,
} from '../../core/assets/catalogue.js';
import {
  readPreparedAssetInventory,
  readPreparedAssetStopRows,
} from '../../core/assets/inventory.js';
import { compileSong } from '../../core/compile/compile.js';
import { ControllerAdapter, planParameterAliases } from '../../core/controllers/controller.js';
import { PlanHistory } from '../../core/model/commands.js';
import { analyzePlanForEditor } from '../../core/model/editor-analysis.js';
import { normalizePlan, serializePlan } from '../../core/model/normalize.js';
// E6: the K7 name a Source Bank card shows, so a refusal can name the Source
// the performer is looking at rather than its track alias.
import {
  genericSourceName, shownSourceNames, shownSourceTracks, sourceTrackName,
} from '../../core/model/source-name.js';
import { sourceDeclaration } from '../../core/setup/source-declaration.js';
import { validatePlan } from '../../core/model/schema.js';
import {
  applyActiveSetEdit,
  migratePlan,
  resolveActiveSet,
  setListFor,
  isStructuralIssue,
} from '../../core/model/sets.js';
import { createStarterShow } from '../../core/model/starter.js';
import { resetSong } from '../../core/setup/preflight.js';
import { variationReading } from '../../core/setup/saved-variations.js';
import { readSavedVariations } from './saved-variations-read.mjs';
import { numericReadbackMatches } from '../../core/adapter/numeric-readback.js';
import { buildRigProvisioningPlan } from '../../core/setup/provision.js';
import { createBinding } from '../../core/setup/binding.js';
import {
  classifyCaptureInputRoute,
  defaultCaptureInputRoute,
  inputSubRoutingMatches,
} from '../../core/setup/source-routing.js';
import {
  DEFAULT_SERVER_PORT,
  SERVER_BUILD,
  SHELL_BUILD,
} from './builds.js';
import {
  readPredecessorSessionToken,
  removeSessionHandoff,
  startLoopbackServer,
  writeSessionHandoff,
} from './server.mjs';
import { controllerMonitorCommand, monitorMenuIndex } from './controller-params.js';
import { createHudJournal } from './hud-journal.mjs';
import { createStallMeter } from './stall-meter.mjs';
import { createTakeTracer } from './take-tracer.mjs';
import { RuntimeLiveAdapter } from './lom-bridge/runtime-live-adapter.mjs';
import { decodePlanBlob, encodePlanBlob } from './plan-blob.mjs';
import { provisionShowPerformance, provisioningRoutes } from './show-performance.mjs';
import { clearRig } from '../../core/setup/hygiene.js';

const HANDOFF_FILE = path.join(homedir(), 'arranger-harness', 'server.json');

// C11 diagnostics: the session journal lands in the repo's ignored
// harness/out/ when the runtime runs from the repository tree (dev, tests,
// harness). The frozen production runtime executes from the staged copy
// under the Max devices folder, where no harness/out exists and writing is
// forbidden — it falls back to the same home directory the session handoff
// already uses.
function defaultJournalDirectory() {
  const repoHarnessOut = fileURLToPath(new URL('../../harness/out', import.meta.url));
  return existsSync(repoHarnessOut)
    ? path.join(repoHarnessOut, 'hud-journal')
    : path.join(homedir(), 'arranger-harness', 'hud-journal');
}
const ADAPTER_TIMEOUT_MS = 10_000;
const PLAN_BLOB_READBACK_TIMEOUT_MS = 5_000;

function delay(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

// CY final review, 2026-09-22: flush() is unbounded while records arrive; a
// saturated disk must not stall the guarded quit.
function bounded(promise, ms) {
  return Promise.race([promise, new Promise((resolve) => setTimeout(resolve, ms))]);
}
const SHUTDOWN_FLUSH_TIMEOUT_MS = 2_000;

function adapterFailure(code, message, details = {}) {
  const error = new Error(message);
  error.code = code;
  error.details = details;
  return error;
}

function createRefreshQueue(run, normalizeOptions) {
  let active = null;
  let last = null;
  let tail = Promise.resolve();
  const enqueue = (options = {}) => {
    const normalized = normalizeOptions(options);
    const key = JSON.stringify(normalized);
    if (last?.key === key) return last.promise;
    const record = { key, options: normalized, promise: null };
    const promise = tail.then(async () => {
      active = record;
      try {
        return await run(normalized);
      } finally {
        if (active === record) active = null;
      }
    });
    record.promise = promise;
    last = record;
    tail = promise.catch(() => {});
    void promise.finally(() => {
      if (last === record) last = null;
    }).catch(() => {});
    return promise;
  };
  enqueue.activeOptions = () => active?.options ?? null;
  enqueue.lastOptions = () => last?.options ?? null;
  return enqueue;
}

// S3b: no backward compatibility. A saved plan that no longer fits the model
// is refused, and each reason is kept with the Song, Part and action it names
// (the editor's first-run panel lists them).
function planLoadIssues(restored, migration) {
  if (!restored || typeof restored !== 'object') return [];
  const normalized = normalizePlan(restored);
  const contextual = validatePlan(normalized, { editorContext: true });
  const issues = contextual.ok ? (migration?.issues ?? []) : contextual.errors;
  // S3R walk: the action's type rides with each reason, so the panel can say
  // "REC take-a" rather than "take-a".
  const actionAt = (path) => {
    const match = /^\$\.songs\[(\d+)\]\.parts\[(\d+)\]\.actions\[(\d+)\]/u.exec(path ?? '');
    return match ? normalized.songs?.[match[1]]?.parts?.[match[2]]?.actions?.[match[3]] : undefined;
  };
  return issues.map((issue) => {
    const actionType = actionAt(issue.path)?.type;
    return {
      path: issue.path,
      code: issue.code,
      message: issue.message,
      ...(issue.songName ? { songName: issue.songName } : {}),
      ...(issue.partName ? { partName: issue.partName } : {}),
      ...(issue.actionId ? { actionId: issue.actionId } : {}),
      ...(typeof actionType === 'string' ? { actionType } : {}),
    };
  });
}

export async function runRuntime({
  Max,
  extraRequest,
  createExtraRequest,
  handoffFile = HANDOFF_FILE,
  serverPort = DEFAULT_SERVER_PORT,
  adapterTimeoutMs = ADAPTER_TIMEOUT_MS,
  starterFallbackMs = 1_500,
  hudHeartbeatMs = 5_000,
  installSignalHandlers = true,
  createPerformance = provisionShowPerformance,
  journalDirectory,
  // S3R walk: Open Editor reuses an editor tab when this finds one (the
  // production entry passes the Chrome finder; tests pass their own).
  reuseEditorTab = null,
  // Take traces (maintainer, 2026-09-19): opt-in since Series CY1 — the
  // production entry turns the lane reads on only for
  // ARRANGER_TAKE_TRACES=on; tests and the harness builds leave them off.
  // Bridge-call lines are journaled either way. device/src/take-tracer.mjs.
  takeTraces = false,
} = {}) {
  const runtimeState = {
    shellBuild: SHELL_BUILD,
    serverBuild: SERVER_BUILD,
    bridge: { status: 'pending' },
    transport: { status: 'pending' },
    plugsync: {
      status: 'pending',
      validityFlags: null,
      signature: null,
      bar: null,
      beat: null,
      beatFraction: null,
      totalPpq: null,
      observedAtUnixMs: null,
    },
    adapter: { status: 'pending' },
    harnessCommands: Boolean(extraRequest || createExtraRequest),
    planBlob: [],
    planStatus: 'unresolved',
    planLoadStatus: 'unresolved',
    planLoadError: null,
    preflight: { status: 'not_run', errors: [] },
    setup: { status: 'idle', operation: null, phase: null, metrics: null },
    controller: { status: 'ready', parameterTargets: [] },
    assets: {
      status: 'not_scanned',
      generation: 0,
      inventory: [],
      catalogue: { generation: 0, entries: [] },
      references: {},
      issues: [],
    },
    sources: {
      status: 'not_scanned',
      generation: 0,
      entries: [],
      issues: [],
    },
    performance: { status: 'idle' },
    // S3e: what each automation row can target, as Live read it — `Main` and
    // one entry per Source Bank id. Null until a prepare or Refresh banks.
    automationTargets: null,
  };
  // F12f: the plan Blob stores the schema-v3 song library with its sets
  // (currentLibrary); currentPlan is the ACTIVE SET resolved to the
  // schema-v2 shape every consumer understands. Edits to currentPlan are
  // written back into the library before persisting.
  let currentLibrary = null;
  let currentPlan = null;
  const editor = new PlanHistory();
  const planBlobReadbacks = [];
  let session;
  let shuttingDown = false;
  let pendingTransportDiscontinuity = null;
  let adapterSequence = 0;
  const adapterRequests = new Map();
  let currentPerformance = null;
  let preparedPlanBytes = null;
  // PF3 (the maintainer's ruling, 2026-09-08): the Rig is bound once per Set open. This
  // is that binding - the provisioning output of the one full build, the plan
  // bytes it was built for, and a fingerprint of the Live topology it was
  // built on. A full rebuild happens on Set open, on a plan change, on a Live
  // topology change, or on Preflight in the editor; never from Perform.
  let rigBinding = null;
  // T1 (maintainer, 2026-09-09: "we should always be ready"): prepare on open.
  // clearPreparedPerformance() arms the latch; a valid plan meeting a ready
  // bridge over a stopped transport fires it once (maybePrepareOnOpen). The
  // promise is what a Start or a Monitor tap inside the window waits on.
  let openPrepareArmed = false;
  let openPreparePromise = null;
  // S2e: the performer's monitor selection — PF4's Sound Check as a Source
  // selection. One MIDI Source id or null, any audio Source ids, and the
  // tracks whose gate is open for it, so Stop, Restart Set and Restart Song
  // close exactly those. Start keeps it (the improv case). At Idle/Ready it
  // is applied on PF4's direct `setInputGate` path: no show is running, so
  // there is no scheduler MonitorController to route it through. S2f (the maintainer,
  // 2026-09-09: "policy yes"): while a Song is Running, Paused or Holding the
  // same `{ midi, audio }` goes to the ShowEngine's performer overlay
  // (core/show/show.js selectPerformerMonitor -> core/sched/monitor.js
  // selectPerformer), so the writes serialize per bank with the plan's and
  // the capture overlay's, and a gate the plan holds open is never closed.
  // `unmuted` (maintainer at the rig, 2026-09-09): the tracks the overlay unmuted —
  // provisioning mutes every Source and the show's routing keeps the unused
  // ones muted, so an opened gate alone sounds nothing. A track leaves the
  // overlay at the provisioning plan's mute.
  const monitor = { midi: null, audio: [], tracks: [], unmuted: [] };
  let preparedAllowsOccupiedCaptureSlots = false;
  let performanceOperationPromise = null;
  let performanceInvalidationSequence = 0;
  let sourceScanSequence = 0;
  let latestSourceTopology = null;
  let assetChangeCount = 0;
  let assetObservationSequence = 0;
  let assetScanSequence = 0;
  let assetExplicitInvalidationQueued = false;
  let assetInvalidationPending = false;
  let lockedAssetCatalogue = null;
  let selectedSongIndex = 0;
  // Take traces: the Song the tracer reads its bar length from, cached where
  // the runtime learns the current Song, so a transport tick never takes a
  // performance snapshot (Series CY1).
  let tracedSongIndex = 0;
  let planBlobObserved = false;
  let starterInstalled = false;
  let starterFallback;
  let hudView = createHudView();
  const songMapCache = new WeakMap();
  let publishedSongMap = null;

  const recordPlugsync = (values) => {
    runtimeState.plugsync = {
      ...runtimeState.plugsync,
      status: 'ready',
      ...values,
      observedAtUnixMs: Date.now(),
    };
  };

  const enrichAdapterResult = (command, result) => {
    if (command.method !== 'getTransport') return result;
    if (runtimeState.transport.status !== 'ready') {
      throw adapterFailure(
        'transport.tick_unavailable',
        'the 30 ms plugsync transport tick is not ready',
      );
    }
    const beats = Number(runtimeState.transport.values[0]);
    const sigNum = Number(result.sigNum);
    const sigDen = Number(result.sigDen);
    if (!Number.isFinite(beats) || !(sigNum > 0) || !(sigDen > 0)) {
      throw adapterFailure('transport.readback', 'transport read-back is invalid');
    }
    const fallbackGrid = meterGridAtBeat(beats, sigNum, sigDen);
    const plugsync = runtimeState.plugsync;
    const denominatorBeatPpq = 4 / sigDen;
    const plugsyncBeatInBar = (
      (Number(plugsync.beat) - 1) * denominatorBeatPpq
      + Number(plugsync.beatFraction)
    );
    const plugsyncTotal = Number(plugsync.totalPpq);
    const plugsyncBar = Number(plugsync.bar);
    const plugsyncBeat = Number(plugsync.beat);
    const plugsyncFraction = Number(plugsync.beatFraction);
    const plugsyncReconstructed = (
      (plugsyncBar - 1) * (sigNum * denominatorBeatPpq)
      + plugsyncBeatInBar
    );
    const plugsyncReady = (
      plugsync.status === 'ready'
      && (Number(plugsync.validityFlags) & 22) === 22
      && Number(plugsync.signature?.num) === sigNum
      && Number(plugsync.signature?.den) === sigDen
      && Number.isInteger(plugsyncBar)
      && plugsyncBar >= 1
      && Number.isInteger(plugsyncBeat)
      && plugsyncBeat >= 1
      && plugsyncBeat <= sigNum
      && plugsyncFraction >= 0
      && plugsyncFraction < denominatorBeatPpq
      && Number.isFinite(plugsyncBeatInBar)
      && Math.abs(plugsyncReconstructed - plugsyncTotal) <= 0.05
      && Math.abs(plugsyncTotal - beats) <= 0.05
    );
    return {
      isPlaying: Boolean(result.isPlaying),
      tempo: Number(result.tempo),
      sigNum,
      sigDen,
      beats,
      ...(plugsyncReady ? {
        bar: plugsyncBar,
        beatInBar: plugsyncBeatInBar,
      } : fallbackGrid),
    };
  };

  let adapterFaultDropNext = 0;
  let stallMeter = null;
  let takeTracer = null;
  // CY5 (2026-09-22): hoisted so shutdown() can await journal.flush() before
  // the tracer and server are disposed — the journal's queued lines must
  // land before the process exits.
  let journal = null;
  const currentBeat = () => Number(runtimeState.transport.values?.[0]) || 0;
  // 2026-09-19: a record the bridge is still holding must not fire into a
  // run that no longer exists (a Pause timed one out; the vibes record it
  // held was still counting toward a target beat two restarts later).
  // Best-effort: an old bridge without the operation answers with an error
  // the caller ignores.
  const revokeHeldRecords = async (reason) => {
    if (typeof liveAdapter.revokeDeferredHolds !== 'function') return;
    try {
      await liveAdapter.revokeDeferredHolds(reason);
    } catch {}
  };
  const traceAdapterCall = (pending, ok, error = null) => {
    if (!takeTracer || !pending) return;
    takeTracer.adapterCall({
      method: pending.command?.method,
      args: pending.command?.args,
      sentBeat: pending.sentBeat,
      replyBeat: currentBeat(),
      ms: Number.isFinite(pending.startedAtMs) ? Date.now() - pending.startedAtMs : null,
      ok,
      error,
    });
  };
  const meterAdapterCall = (pending, ok) => {
    if (!stallMeter || !Number.isFinite(pending?.startedAtMs)) return;
    stallMeter.call({
      method: pending.command.method,
      startedAtMs: pending.startedAtMs,
      endedAtMs: Date.now(),
      beat: Number(runtimeState.transport.values?.[0]),
      ok,
    });
  };
  const dispatchAdapterCommand = (command, { timeoutMs = adapterTimeoutMs } = {}) => {
    if (
      !command || typeof command !== 'object'
      || typeof command.method !== 'string'
      || !Array.isArray(command.args ?? [])
    ) {
      return Promise.reject(adapterFailure('adapter.command', 'adapter command is invalid'));
    }
    const normalized = { method: command.method, args: command.args ?? [] };
    adapterSequence += 1;
    const requestId = `${process.pid}-${adapterSequence}`;
    const payload = encodeURIComponent(JSON.stringify(normalized));
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        const pending = adapterRequests.get(requestId);
        adapterRequests.delete(requestId);
        if (pending) {
          meterAdapterCall(pending, false);
          traceAdapterCall(pending, false, 'adapter.timeout');
          if (['armAndFireSlots', 'armAndFireSlot', 'fireSlot'].includes(pending.command.method)) {
            void revokeHeldRecords('timeout');
          }
        }
        reject(adapterFailure('adapter.timeout', 'Live adapter command timed out', {
          method: normalized.method,
        }));
      }, timeoutMs);
      adapterRequests.set(requestId, {
        command: normalized, reject, resolve, timeout, startedAtMs: Date.now(), sentBeat: currentBeat(),
      });
      if (adapterFaultDropNext > 0) {
        // Harness fault injection (test build): swallow the command before
        // the outlet so it times out exactly like a stalled bridge.
        adapterFaultDropNext -= 1;
        return;
      }
      Promise.resolve(Max.outlet(
        'adapter_command',
        'adapter_command',
        requestId,
        payload,
      )).catch((error) => {
        clearTimeout(timeout);
        adapterRequests.delete(requestId);
        reject(adapterFailure('adapter.outlet', 'adapter command could not reach the bridge', {
          cause: error.message,
        }));
      });
    });
  };
  // C11 F1: bound every transport operation against a stalled bridge. Two
  // consecutive command timeouts trip the circuit; open fails fast with
  // adapter.unhealthy and a getTransport probe closes it when Live answers.
  const bridgeCircuit = createBridgeCircuit({
    send: dispatchAdapterCommand,
    probe: () => dispatchAdapterCommand({ method: 'getTransport', args: [] }),
  });
  // PF1: what the bridge reports about itself, re-read after every prepare so
  // /state shows whether Live's per-call cost drifts over a session and
  // whether the bridge is holding on to objects. Null until the bridge has
  // answered once — never invented — and a bridge without getDiagnostics
  // (staged before PF1) records its refusal here instead of failing the
  // operation that asked.
  const adapterDiagnostics = {
    liveObjectsHeld: null,
    liveObjectsCreated: null,
    calls: null,
    tempoReadMs: null,
    tempoReadSamples: null,
    prepares: 0,
    observedAtUnixMs: null,
  };
  const refreshAdapterDiagnostics = async () => {
    if (runtimeState.adapter.status !== 'ready') return;
    try {
      const result = await dispatchAdapterCommand(
        { method: 'getDiagnostics', args: [] },
        { timeoutMs: 5_000 },
      );
      for (const key of ['liveObjectsHeld', 'liveObjectsCreated', 'calls', 'tempoReadMs', 'tempoReadSamples']) {
        const value = Number(result?.[key]);
        adapterDiagnostics[key] = Number.isFinite(value) ? value : null;
      }
      adapterDiagnostics.observedAtUnixMs = Date.now();
      delete adapterDiagnostics.error;
    } catch (error) {
      adapterDiagnostics.error = error?.code ?? 'adapter.failed';
    }
  };
  let bridgeProbeTimer = null;
  let failoverStopPending = false;
  const stopBridgeProbe = () => {
    if (bridgeProbeTimer) clearInterval(bridgeProbeTimer);
    bridgeProbeTimer = null;
  };
  const settleFailoverStop = async () => {
    if (!failoverStopPending) return;
    failoverStopPending = false;
    // The bridge died before the failover stop could land; stop Live now
    // that it answers again.
    await dispatchAdapterCommand({ method: 'stop', args: [] }, { timeoutMs: 2_000 })
      .catch(() => { failoverStopPending = true; });
  };
  const startBridgeProbe = () => {
    if (bridgeProbeTimer) return;
    bridgeProbeTimer = setInterval(() => {
      void bridgeCircuit.probeNow().then(async () => {
        if (bridgeCircuit.state === 'closed') {
          stopBridgeProbe();
          await settleFailoverStop();
        }
      }).catch(() => {});
    }, 5_000);
    bridgeProbeTimer.unref?.();
  };
  // P7: what the editor's indicator is actually driven by.
  //
  // The Max handlers below report what the bridge ANNOUNCED. That is not
  // enough on its own: on 2026-09-05 a stale runtime held port 47655 with
  // node.script dead, so no announcement could ever arrive and its last known
  // status stayed 'ready' while every command timed out. The circuit is the
  // only thing that observes the bridge rather than being told about it, so it
  // publishes too — and a command that succeeds is proof the far hop is alive,
  // which is what restores the indicator after a runtime restart the bridge
  // never re-announced.
  const markBridge = (status) => {
    if (runtimeState.bridge?.status === status) return;
    runtimeState.bridge = { ...runtimeState.bridge, status };
    session?.publish({ type: 'bridge', status });
  };
  bridgeCircuit.onOpen((error) => {
    markBridge('unreachable');
    void failPerformance(error);
    startBridgeProbe();
  });
  const requestAdapter = async (command, options) => {
    const result = await bridgeCircuit.send(command, options);
    markBridge('ready');
    return result;
  };

  const rejectAdapterRequests = (code, message) => {
    for (const pending of adapterRequests.values()) {
      clearTimeout(pending.timeout);
      pending.reject(adapterFailure(code, message));
    }
    adapterRequests.clear();
  };
  const liveAdapter = new RuntimeLiveAdapter(requestAdapter);

  const installedExtraRequest = createExtraRequest
    ? createExtraRequest({
      requestAdapter,
      setAdapterFault: ({ dropNext }) => {
        if (!(Number.isInteger(dropNext) && dropNext >= 0 && dropNext <= 1_000)) {
          throw adapterFailure('adapter.fault', 'dropNext must be an integer between 0 and 1000');
        }
        adapterFaultDropNext = dropNext;
        return { dropNext };
      },
    })
    : extraRequest;

  const clearPreparedPerformance = () => {
    performanceInvalidationSequence += 1;
    rigBinding = null;
    openPrepareArmed = true;
    if (currentPerformance?.state === 'Idle') {
      currentPerformance.dispose?.();
      currentPerformance = null;
    }
    preparedPlanBytes = null;
    preparedAllowsOccupiedCaptureSlots = false;
    lockedAssetCatalogue = null;
    runtimeState.preflight = { status: 'not_run', errors: [] };
    runtimeState.performance = { status: 'idle' };
  };

  const assertPlanLoadResolved = () => {
    if (runtimeState.planLoadStatus === 'unresolved') {
      throw adapterFailure(
        'plan.load_unresolved',
        'The saved Set is still loading; changes are disabled until Max reports the plan Blob',
      );
    }
  };

  const samePlanBlob = (left, right) => (
    left.length === right.length && left.every((value, index) => value === right[index])
  );

  const createPlanBlobReadback = (bytes) => {
    const record = { bytes, settled: false };
    record.promise = new Promise((resolve, reject) => {
      record.resolve = resolve;
      record.reject = reject;
      record.timeout = setTimeout(() => {
        if (record.settled) return;
        record.settled = true;
        const index = planBlobReadbacks.indexOf(record);
        if (index !== -1) planBlobReadbacks.splice(index, 1);
        reject(adapterFailure(
          'plan_blob.readback',
          'Max did not confirm the persisted Set Blob',
          { byteLength: bytes.length },
        ));
      }, PLAN_BLOB_READBACK_TIMEOUT_MS);
    });
    planBlobReadbacks.push(record);
    return record;
  };

  const settlePlanBlobReadback = (record, error) => {
    if (record.settled) return;
    record.settled = true;
    clearTimeout(record.timeout);
    const index = planBlobReadbacks.indexOf(record);
    if (index !== -1) planBlobReadbacks.splice(index, 1);
    if (error) record.reject(error);
    else record.resolve();
  };

  const acknowledgePlanBlobReadback = (bytes) => {
    const record = planBlobReadbacks.find((pending) => samePlanBlob(pending.bytes, bytes));
    if (!record) return false;
    settlePlanBlobReadback(record);
    return true;
  };

  const rejectPlanBlobReadbacks = (error) => {
    for (const record of [...planBlobReadbacks]) settlePlanBlobReadback(record, error);
  };

  const writePlanBlob = async (bytes) => {
    const readback = createPlanBlobReadback(bytes);
    try {
      await Max.outlet('set_plan_blob', ...bytes);
      await readback.promise;
    } catch (error) {
      settlePlanBlobReadback(readback, error);
      throw error;
    }
  };

  const persistPlan = async (plan, { persist = true, invalidate = true, library = null } = {}) => {
    if (persist) assertPlanLoadResolved();
    const normalized = normalizePlan(plan);
    const nextLibrary = library
      ?? (currentLibrary
        ? applyActiveSetEdit(currentLibrary, normalized)
        : migratePlan(normalized).plan);
    const bytes = encodePlanBlob(nextLibrary);
    if (persist) await writePlanBlob(bytes);
    currentLibrary = nextLibrary;
    currentPlan = normalized;
    runtimeState.planBlob = bytes;
    runtimeState.planStatus = validatePlan(normalized).ok ? 'ready' : 'invalid';
    runtimeState.controller.parameterTargets = planParameterAliases(normalized);
    if (invalidate) {
      selectedSongIndex = 0;
      clearPreparedPerformance();
    }
    return normalized;
  };

  const installStarterPlan = ({ persist, loadStatus }) => {
    const starter = createStarterShow();
    const starterLibrary = migratePlan(starter).plan;
    const starterBytes = encodePlanBlob(starterLibrary);
    currentLibrary = starterLibrary;
    currentPlan = starter;
    if (persist) runtimeState.planBlob = starterBytes;
    runtimeState.planStatus = persist ? 'ready' : 'provisional';
    runtimeState.planLoadStatus = loadStatus;
    runtimeState.planLoadError = null;
    runtimeState.controller.parameterTargets = [];
    selectedSongIndex = 0;
    starterInstalled = true;
    editor.replace(starterLibrary);
    clearPreparedPerformance();
    if (persist) void writePlanBlob(starterBytes).catch(() => {});
    return starter;
  };

  const setPlan = async (plan, { persist = true } = {}) => {
    // F12f: any schema (1, 2, or 3) is accepted; the library replaces the
    // stored one and its active set becomes the current plan.
    const migration = migratePlan(plan);
    const resolved = migration.ok ? resolveActiveSet(migration.plan) : null;
    const analysis = migration.ok ? analyzePlanForEditor(resolved) : null;
    if (!migration.ok || analysis.issues.length) {
      const error = new Error('invalid_plan');
      error.code = 'invalid_plan';
      error.details = migration.ok ? analysis.issues : migration.issues;
      throw error;
    }
    const persisted = await persistPlan(resolved, { persist, library: migration.plan });
    editor.replace(migration.plan);
    return persisted;
  };

  const editorState = () => ({
    ...editor.state(runtimeState.preflight),
    // S3b: a refused Blob names what the Set must be re-authored without.
    planLoadError: structuredClone(runtimeState.planLoadError),
    // P7: status only. The Max values behind it are diagnostic and belong in
    // the log, not in a payload the browser keeps.
    bridge: { status: runtimeState.bridge?.status ?? 'pending' },
    assets: structuredClone(runtimeState.assets),
    sources: structuredClone(runtimeState.sources),
    performanceStatus: runtimeState.performance.status,
    // Editor lock (2026-09-22): whether a Show is in progress, from the Show
    // itself — the check a prepare is refused on (preparePerformanceWork).
    // The raw status above cannot say it alone: a refused prepare writes
    // `error` over a Show that plays on, until the Show's next event.
    showInProgress: Boolean(
      currentPerformance && !['Idle', 'Complete'].includes(currentPerformance.state),
    ),
    automationTargets: structuredClone(runtimeState.automationTargets),
    setup: structuredClone(runtimeState.setup),
    performanceSongId: currentPerformance?.snapshot?.().songId
      ?? currentPlan?.songs?.[selectedSongIndex]?.id
      ?? null,
  });

  const performanceStatus = () => {
    if (!currentPerformance) return runtimeState.performance.status;
    // F12a: one Ready. A lenient (takes-kept) preparation after Song
    // navigation is 'prepared' with preflight 'not_run'; Start runs the
    // strict check itself.
    if (currentPerformance.state === 'Idle') return 'prepared';
    if (currentPerformance.state === 'Paused') return 'paused';
    if (currentPerformance.state === 'Complete') {
      return runtimeState.performance.status === 'stopped' ? 'stopped' : 'complete';
    }
    return 'active';
  };

  // F8a: the per-song map for the performer HUD strip — derived once per
  // compiled song already held by the runtime; never new bridge traffic.
  const currentCompiledSong = () => (
    currentPerformance?.currentEngine?.compiled
    ?? currentPerformance?.cache?.current?.compiled
    ?? null
  );
  const currentSongMap = () => {
    const compiled = currentCompiledSong();
    if (!compiled) return null;
    let songMap = songMapCache.get(compiled);
    if (!songMap) {
      const planSong = currentPlan?.songs?.find(({ id }) => id === compiled.song?.id) ?? null;
      // HP4 (2026-09-17): the lane's label follows the Bank card. This is the
      // only place the Song and the Rig's Source Bank are both in hand, so it
      // is where the one shown name per Source (T6) is resolved for the map.
      songMap = deriveSongMap(
        compiled, planSong,
        shownSourceNames(planSong, currentPlan?.rig?.sourceBank),
        shownSourceTracks(planSong, currentPlan?.rig?.sourceBank),
      );
      if (songMap) songMapCache.set(compiled, songMap);
    }
    return songMap ?? null;
  };
  const publishSongMapIfChanged = (beat) => {
    const songMap = currentSongMap();
    if (!songMap || songMap === publishedSongMap) return;
    publishedSongMap = songMap;
    session?.publish({ type: 'songMap', beat: Number.isFinite(beat) ? beat : 0, songMap });
  };

  const performanceHudState = (observedBeat = Number(runtimeState.transport.values?.[0])) => {
    const snapshot = currentPerformance?.snapshot?.() ?? {};
    const snapshotIndex = currentPlan?.songs?.findIndex(({ id }) => id === snapshot.songId) ?? -1;
    const songIndex = snapshotIndex >= 0 ? snapshotIndex : selectedSongIndex;
    const song = currentPlan?.songs?.[songIndex];
    const engine = currentPerformance?.currentEngine;
    const partIndex = Number.isInteger(engine?.currentPartIndex) ? engine.currentPartIndex : 0;
    const compiledPart = engine?.compiled?.parts?.[partIndex];
    const part = song?.parts?.find(({ id }) => id === compiledPart?.id) ?? song?.parts?.[0];
    const status = performanceStatus();
    const performanceState = currentPerformance?.panicked === true
      ? snapshot.state === 'Complete' ? 'Complete' : 'Panic'
      : status === 'paused'
        ? 'Paused'
        : status === 'prepared'
          ? 'Ready'
          : status === 'active'
            ? snapshot.state ?? 'Running'
            : ['stopped', 'complete'].includes(status) ? 'Complete' : 'Idle';
    // F12a: takes kept by a lenient preparation (Song navigation) are
    // reported for the editor only; the HUD's Ready tap is always Start and
    // Reset itself clears the rig.
    const takesPresent = status === 'prepared'
      && Object.values(currentPerformance?.occupiedCaptureSlotsBySong ?? {})
        .some((slots) => (slots?.length ?? 0) > 0);
    const nextPart = song?.parts?.[partIndex + 1];
    const partStartBeat = engine?.scheduler?.partStartBeat?.(partIndex);
    const barBeats = engine?.scheduler?.barBeats;
    // This is a Part-relative HUD projection, not an absolute Live meter-grid
    // calculation. The latter is centralized in core/adapter/meter-grid.js.
    const partBar = Number.isFinite(observedBeat)
      && Number.isFinite(partStartBeat)
      && Number.isFinite(barBeats)
      && barBeats > 0
      ? observedBeat < partStartBeat
        ? 0
        : Math.min(part?.bars ?? 1, Math.max(1, Math.floor(
          (observedBeat - partStartBeat) / barBeats,
        ) + 1))
      : hudView.part?.bar ?? null;
    const hud = mergeHudView(hudView, {
      performanceState,
      takesPresent,
      monitor: monitorHudState(song),
      laneMutes: Array.isArray(snapshot.laneMutes) ? snapshot.laneMutes : [],
      recoveryAction: runtimeState.performance?.error?.recoveryAction ?? null,
      // PFR (2026-09-08): a toast is the event's, never the snapshot's. This
      // view is rebuilt from the previous one, so a reduced error or warning
      // message used to ride every 5 s heartbeat for the rest of the session:
      // at the rig "song transition rolled back safely" outlived its Reset
      // and "Nothing recorded … skipped" sat under READY. The publication
      // that carries the event reduces it on top of this and shows it once.
      message: null,
      show: {
        index: song ? songIndex + 1 : null,
        total: currentPlan?.songs?.length ?? null,
        song: song?.name ?? 'Arranger',
        songId: song?.id ?? null,
        bpm: song?.bpm ?? null,
      },
      // E4: the whole-song print of the run that just ended, so the HUD can
      // offer one control at Complete that plays it back. Null when the Set
      // has no print lane or nothing has been recorded yet.
      take: snapshot.lastPrint
        ? { name: snapshot.lastPrint.name, listening: snapshot.listeningToPrint === true }
        : null,
      // F12h: the set list the HUD shows — every song of the active set with
      // its follow action; the current row is show.songId.
      setList: setListFor(currentLibrary),
      part: {
        name: part?.name ?? 'Waiting for Start',
        bar: partBar,
        bars: part?.bars ?? null,
        // F8a: the HUD's interpolated beat clock projects the playhead from
        // the compiled part index and its absolute start beat.
        index: partIndex,
        startBeat: Number.isFinite(partStartBeat) ? partStartBeat : null,
        nextName: nextPart?.name ?? null,
        nextBars: nextPart?.bars ?? null,
      },
      songMap: currentSongMap(),
      transition: {
        status: status === 'paused'
          ? 'Paused'
          : status === 'prepared' ? 'Ready' : snapshot.state ?? 'Idle',
        songId: song?.id ?? null,
      },
    });
    if (status === 'paused') {
      hud.cue = { kicker: 'Paused', text: 'Resume picks up exactly here · tap twice to stop', tone: 'stopped' };
    } else if (status === 'prepared') {
      // F8b: the cue always names the next stage tap.
      hud.cue = { kicker: 'Ready', text: `Press Start for ${song?.name ?? 'the selected Song'}`, tone: 'queued' };
    } else if (['stopped', 'complete'].includes(status)) {
      hud.cue = { kicker: 'Complete', text: 'Tap to reset', tone: 'stopped' };
    }
    return hud;
  };

  // C11 F3: republish the authoritative HUD state every 5 s as a stream
  // heartbeat so clients can detect silence and re-sync cheaply.
  let hudHeartbeatTimer = null;
  const startHudHeartbeat = () => {
    if (hudHeartbeatTimer) return;
    hudHeartbeatTimer = setInterval(() => {
      if (!session) return;
      // The beat remains the heartbeat's semantic event timestamp. S10's
      // separate source-stamped transportClock stream alone anchors display
      // time, including through event-quiet passages.
      const observedBeat = Number(runtimeState.transport.values?.[0]);
      hudView = performanceHudState();
      session.publish({
        type: 'hudState',
        beat: Number.isFinite(observedBeat) ? observedBeat : 0,
        state: hudView,
      });
    }, hudHeartbeatMs);
    hudHeartbeatTimer.unref?.();
  };
  const publishHudEvent = (candidate) => {
    if (!isHudEvent(candidate)) {
      throw adapterFailure(
        'hud.event_contract',
        `runtime emitted an unsupported HUD event: ${candidate?.type ?? 'missing'}`,
      );
    }
    // S2: Panic is a publication latch. Inner-engine callbacks already in
    // flight may still report Running after the panic event; keep the event
    // (and therefore its journal evidence) but normalize its state until the
    // Show itself reaches terminal Complete.
    const terminalState = currentPerformance?.panicked === true
      ? currentPerformance.state === 'Complete' ? 'Complete' : 'Panic'
      : null;
    const event = terminalState
      && ['state', 'showState'].includes(candidate.type)
      && !['Panic', 'Complete'].includes(candidate.state)
      ? { ...candidate, state: terminalState }
      : candidate;
    hudView = reduceHudEvent(performanceHudState(event.beat), event);
    publishSongMapIfChanged(event.beat);
    session?.publish(event);
    session?.publish({ type: 'hudState', beat: event.beat, state: hudView });
    if (takeTracer && takeTraces && event.type === 'showState') traceCurrentSong();
    takeTracer?.observe(event);
    return event;
  };

  const noInputRoute = (value) => !value || /^no input$/iu.test(String(value).trim());

  const runPreparedSourceRefresh = async ({ allowDuringPreparation = false } = {}) => {
    if (!currentPlan?.rig) {
      throw adapterFailure('source_refresh.plan_missing', 'Prepared Source refresh requires a loaded Rig');
    }
    if (runtimeState.adapter.status !== 'ready') {
      throw adapterFailure('source_refresh.adapter', 'Prepared Source refresh requires the Live adapter');
    }
    const refreshableStatuses = ['idle', 'prepared', 'stopped', 'complete', 'error'];
    if (allowDuringPreparation) refreshableStatuses.push('preflight');
    if (!refreshableStatuses.includes(runtimeState.performance.status)) {
      throw adapterFailure(
        'source_refresh.performance_active',
        'Prepared Sources can refresh only while the Arranger is idle',
        { performanceStatus: runtimeState.performance.status },
      );
    }
    sourceScanSequence += 1;
    const generation = sourceScanSequence;
    runtimeState.sources = { ...runtimeState.sources, status: 'scanning', generation };
    try {
      const listed = await liveAdapter.findTracks();
      latestSourceTopology = { generation, tracks: listed };
      const byName = new Map();
      for (const track of listed) {
        const matches = byName.get(track.name) ?? [];
        matches.push(track);
        byName.set(track.name, matches);
      }
      const inspectable = currentPlan.rig.sourceBank.filter(({ trackAlias }) => (
        byName.get(trackAlias)?.length === 1
      ));
      const inspected = inspectable.length
        ? await liveAdapter.inspectTracks(
          inspectable.map(({ trackAlias }) => trackAlias),
          // The Source scan is the only reader of the routing lists (V1b),
          // the Instrument Rack's chains (S2b) and a Rack's variations (K5).
          { routings: true, rack: true, variations: true },
        )
        : [];
      const descriptors = new Map(inspected.map((track) => [track.name, track]));
      // K5: labels come from the saved Set, read on every refresh (a save the
      // runtime cannot see must not leave stale names) and only when some
      // Source's Rack holds variations.
      const withVariations = inspected.filter((track) => track?.variations?.variationCount > 0);
      const savedByTrack = withVariations.length
        ? await readSavedVariations(await liveAdapter.getSetFilePath(), withVariations.map(({ name }) => name))
        : new Map();
      const usedSourceBankIds = new Set((currentPlan.songs ?? []).flatMap((song) => (
        song.sources.map(({ sourceBankId }) => sourceBankId)
      )));
      const changes = [];
      const entries = currentPlan.rig.sourceBank.map((bank) => {
        const matches = byName.get(bank.trackAlias) ?? [];
        if (matches.length === 0) {
          return { id: bank.id, trackAlias: bank.trackAlias, type: bank.type, status: 'missing' };
        }
        if (matches.length > 1) {
          return { id: bank.id, trackAlias: bank.trackAlias, type: bank.type, status: 'ambiguous' };
        }
        const track = descriptors.get(bank.trackAlias);
        if (!track || track.type !== bank.type) {
          return {
            id: bank.id, trackAlias: bank.trackAlias, type: bank.type,
            status: 'type_mismatch', actualType: track?.type ?? matches[0].type,
          };
        }
        const observedActiveRoute = !noInputRoute(track.inputRouting);
        const observedRoutePolicy = classifyCaptureInputRoute(track.inputRouting, {
          availableInputRoutings: track.availableInputRoutings,
        });
        const usedMidiDefaults = usedSourceBankIds.has(bank.id)
          && bank.type === 'midi'
          && !bank.captureInputRouting
          && !bank.inputRouting
          && !bank.captureInputSubRouting
          && !bank.inputSubRouting
          ? defaultCaptureInputRoute(bank.type)
          : {};
        const effectiveBank = { ...bank, ...usedMidiDefaults };
        const configuredSubInputUnavailable = observedActiveRoute
          && !observedRoutePolicy.knownIncompatible
          && track.inputRouting === effectiveBank.captureInputRouting
          && Boolean(effectiveBank.captureInputSubRouting)
          && Array.isArray(track.availableInputSubRoutings)
          && track.availableInputSubRoutings.length > 0
          && !track.availableInputSubRoutings.some((candidate) => (
            inputSubRoutingMatches(candidate, effectiveBank.captureInputSubRouting)
          ));
        const changed = observedActiveRoute
          && !observedRoutePolicy.knownIncompatible
          && !configuredSubInputUnavailable && (
          track.inputRouting !== effectiveBank.captureInputRouting
          || !inputSubRoutingMatches(
            track.inputSubRouting ?? '',
            effectiveBank.captureInputSubRouting ?? '',
          )
        );
        const patch = { ...usedMidiDefaults };
        // KR walk (maintainer, 2026-09-15): the card names a Source by the first
        // device on its track when nothing was typed, and loops default from
        // the name the card shows — so that name belongs in the plan, not only
        // in a reading. A track with nothing loaded lends no name ('' deletes).
        // `firstDevice` is undefined when this read did not ask for it (only
        // null means "nothing loaded"), and a read that did not look is no
        // reason to forget the name.
        if (track.firstDevice !== undefined) {
          const observedDevice = track.firstDevice?.name ?? '';
          if (observedDevice !== (bank.deviceName ?? '')) patch.deviceName = observedDevice;
        }
        if (changed) {
          Object.assign(patch, {
            captureInputRouting: track.inputRouting,
            ...(track.inputSubRouting ? { captureInputSubRouting: track.inputSubRouting } : {}),
          });
        }
        if (Object.keys(patch).length) {
          changes.push({
            sourceBankId: bank.id,
            patch,
          });
        }
        const captureInputRouting = observedActiveRoute && !observedRoutePolicy.knownIncompatible
          ? track.inputRouting
          : effectiveBank.captureInputRouting;
        const captureInputSubRouting = observedActiveRoute
          && !observedRoutePolicy.knownIncompatible
          && !configuredSubInputUnavailable
          ? track.inputSubRouting
          : effectiveBank.captureInputSubRouting;
        // E6: only the deliberate signals declare a Source. The rule and its
        // reasons are in `core/setup/source-declaration.js`, where they can be
        // asserted — this closure is not reachable from an offline test.
        const { declared: preparationDeclared, advisory } = sourceDeclaration({
          usedByASong: usedSourceBankIds.has(bank.id),
          captureInputRouting,
          preparedState: effectiveBank.preparedState,
          observedActiveRoute,
          observedInputRouting: track.inputRouting,
          deviceCount: track.deviceCount,
        });
        const configuredInputUnavailable = !observedActiveRoute
          && captureInputRouting
          && Array.isArray(track.availableInputRoutings)
          && track.availableInputRoutings.length > 0
          && !track.availableInputRoutings.includes(captureInputRouting);
        const midiInstrumentMissing = bank.type === 'midi'
          && preparationDeclared
          && Number.isInteger(track.deviceCount)
          && track.deviceCount === 0;
        const persistedRoutePolicy = classifyCaptureInputRoute(captureInputRouting, {
          availableInputRoutings: track.availableInputRoutings,
        });
        const inputIncompatible = observedRoutePolicy.knownIncompatible
          || persistedRoutePolicy.knownIncompatible;
        // E6: the declaration comes FIRST. An incompatible route used to
        // short-circuit ahead of it, so a spare track Live happened to route
        // from Push refused Start although no Song went anywhere near it —
        // the same fault as the typed name, one branch higher up. Nothing
        // about an entry nobody declared blocks now; `empty` is not in the
        // `issues` filter below.
        const status = !preparationDeclared
          ? 'empty'
          : inputIncompatible
            ? 'input_incompatible'
            : configuredInputUnavailable || configuredSubInputUnavailable
              ? 'input_unavailable'
              : midiInstrumentMissing
                ? 'needs_instrument'
                : captureInputRouting
                  ? changed ? 'updated' : 'ready'
                  : 'needs_input';
        return {
          id: bank.id,
          trackAlias: bank.trackAlias,
          // E6: the K7 name its Bank card shows, so a refusal names the Source
          // the performer is looking at. The HUD had the trackAlias and threw
          // it away; now it has something worth printing.
          name: sourceTrackName({
            ...effectiveBank,
            deviceName: track.firstDevice?.name ?? effectiveBank.deviceName,
          }) ?? genericSourceName(bank) ?? bank.trackAlias,
          type: bank.type,
          status,
          advisory,
          captureInputRouting,
          captureInputSubRouting,
          observedInputRouting: track.inputRouting,
          observedInputSubRouting: track.inputSubRouting,
          availableInputRoutings: track.availableInputRoutings,
          availableInputSubRoutings: track.availableInputSubRoutings,
          deviceCount: track.deviceCount,
          // S2b: the sounds this Source can be: its Instrument Rack's chains
          // and where the chain selector sits. Null when it holds no Rack.
          rack: track.rack
            ? { chains: [...track.rack.chains], selector: track.rack.selector?.value ?? null }
            : null,
          // K7: what is loaded first on the track, for the card's name.
          device: track.firstDevice
            ? { name: track.firstDevice.name, className: track.firstDevice.className }
            : null,
          // K5: the Rack's variations with the saved Set's names, null with no Rack.
          variations: variationReading(track.variations, savedByTrack.get(track.name) ?? null),
        };
      });
      if (changes.length) {
        await applyEditorChange(() => editor.execute({
          type: 'syncSourceBank', entries: changes,
        }), { invalidate: false });
      }
      const issues = entries.filter(({ status }) => !['empty', 'ready', 'updated'].includes(status));
      runtimeState.sources = {
        status: issues.length ? 'attention' : 'ready',
        generation,
        entries,
        issues,
        observedAtUnixMs: Date.now(),
      };
      return structuredClone(runtimeState.sources);
    } catch (error) {
      latestSourceTopology = null;
      const failure = serializeError(error, {
        defaultCode: 'source_refresh_failed',
        defaultMessage: 'Prepared Source refresh failed',
      });
      runtimeState.sources = {
        status: 'error', generation, entries: [], issues: [],
        error: failure,
      };
      throw error;
    }
  };

  const sourceRefreshQueue = createRefreshQueue(
    runPreparedSourceRefresh,
    ({ allowDuringPreparation = false, queuedRequest = false } = {}) => ({
      allowDuringPreparation: allowDuringPreparation === true,
      queuedRequest: queuedRequest === true,
    }),
  );
  const refreshPreparedSources = (options = {}) => {
    const preceding = sourceRefreshQueue.lastOptions() ?? sourceRefreshQueue.activeOptions();
    const queuedDuringPreparation = options.allowDuringPreparation !== true
      && preceding?.allowDuringPreparation === true;
    return sourceRefreshQueue(queuedDuringPreparation
      ? { ...options, allowDuringPreparation: true, queuedRequest: true }
      : options);
  };

  const assetSafetySignature = (catalogue) => JSON.stringify(
    (catalogue?.entries ?? []).map(({ id, fileIdentitySupported, fileIdentity }) => ({
      id,
      fileIdentitySupported,
      fileIdentity,
    })),
  );

  const reconcilePlanAssets = (catalogue) => {
    const issues = [];
    const references = {};
    for (const song of currentPlan?.songs ?? []) {
      const result = reconcilePreparedAssetReferences(song.assets, catalogue, {
        rig: currentPlan.rig,
      });
      references[song.id] = result.references;
      issues.push(...result.issues.map((entry) => ({
        ...entry,
        details: { songId: song.id, ...entry.details },
      })));
    }
    return { ok: issues.length === 0, references, issues };
  };

  // The slots whose media changed under the plan, each with what the Songs
  // played before and what they play now. Only `asset.changed`: a slot that is
  // empty or unreadable is not a new clip to follow.
  const followedAssetMedia = (reconciliation, catalogue) => {
    const changed = [...new Set(reconciliation.issues
      .filter(({ code }) => code === 'asset.changed')
      .map(({ details }) => details?.preparedId)
      .filter(Boolean))];
    return changed.flatMap((preparedId) => {
      const entry = (catalogue?.entries ?? []).find(({ id }) => id === preparedId);
      if (!entry?.label) return [];
      const bound = (currentPlan?.songs ?? []).flatMap((song) => song.assets
        .filter((asset) => asset.preparedId === preparedId)
        .map((asset) => ({ song, asset })));
      return [{
        preparedId,
        label: entry.label,
        fileIdentity: entry.fileIdentitySupported ? entry.fileIdentity : null,
        assets: [...new Set(bound.map(({ asset }) => asset.alias))],
        was: [...new Set(bound.map(({ asset }) => asset.label ?? asset.alias))],
        songs: bound.length,
      }];
    });
  };

  const runPreparedAssetRefresh = async ({
    allowDuringPreparation = false,
    invalidatePrepared = true,
  } = {}) => {
    if (!currentPlan?.rig) {
      throw adapterFailure('asset_refresh.plan_missing', 'Prerecorded Clip refresh requires a loaded Rig');
    }
    if (runtimeState.adapter.status !== 'ready') {
      throw adapterFailure('asset_refresh.adapter', 'Prerecorded Clip refresh requires the Live adapter');
    }
    const performanceStatus = runtimeState.performance.status;
    const refreshableStatuses = ['idle', 'prepared', 'stopped', 'complete', 'error'];
    if (allowDuringPreparation) refreshableStatuses.push('preflight');
    if (!refreshableStatuses.includes(performanceStatus)) {
      throw adapterFailure(
        'asset_refresh.performance_active',
        'Prerecorded Clips can refresh only while the Arranger is idle',
        { performanceStatus },
      );
    }
    assetScanSequence += 1;
    const scanGeneration = assetScanSequence;
    const previousSignature = runtimeState.assets.status === 'not_scanned'
      ? null
      : assetSafetySignature(runtimeState.assets.catalogue);
    runtimeState.assets = {
      ...runtimeState.assets,
      status: 'scanning',
      requestedGeneration: scanGeneration,
    };
    try {
      const inventory = await readPreparedAssetInventory(liveAdapter, { rig: currentPlan.rig });
      const stopRows = await readPreparedAssetStopRows(liveAdapter, { rig: currentPlan.rig });
      if (scanGeneration !== assetScanSequence) {
        throw adapterFailure(
          'asset_refresh_superseded',
          'A newer prerecorded Clip scan superseded this result',
          { scanGeneration, currentGeneration: assetScanSequence },
        );
      }
      assetChangeCount += 1;
      const catalogue = createPreparedAssetCatalogue(inventory, { generation: scanGeneration });
      let reconciliation = reconcilePlanAssets(catalogue);
      // A4 (maintainer, 2026-09-22): "changing an Asset in the Set should
      // automatically propagate into the Songs." A slot that now holds other
      // media is followed - every Song bound to it plays the new clip - and
      // the editor says so. Not from inside a provision (the prepare that
      // called for it has already compiled its Songs).
      const followed = allowDuringPreparation ? [] : followedAssetMedia(reconciliation, catalogue);
      if (followed.length) {
        await applyEditorChange(() => editor.execute({
          type: 'syncAssetMedia',
          entries: followed.map(({ preparedId, label, fileIdentity }) => ({
            preparedId, label, fileIdentity,
          })),
        }), { invalidate: false });
        reconciliation = reconcilePlanAssets(catalogue);
      }
      const result = {
        ...inventory,
        generation: scanGeneration,
        catalogue,
        references: reconciliation.references,
        issues: reconciliation.issues,
        stopRows,
        observedAtUnixMs: Date.now(),
        observation: 'manual-idle-refresh',
        observationSetupMs: 0,
        changeCount: assetChangeCount,
        followed,
      };
      runtimeState.assets = {
        status: reconciliation.ok ? 'ready' : 'stale',
        generation: scanGeneration,
        inventory: result.descriptors,
        catalogue,
        references: reconciliation.references,
        issues: reconciliation.issues,
        stopRows,
        durationMs: result.durationMs,
        observedAtUnixMs: result.observedAtUnixMs,
        observation: result.observation,
        observationSetupMs: result.observationSetupMs,
        changeCount: assetChangeCount,
        followed,
      };
      const nextSignature = assetSafetySignature(catalogue);
      const signatureChanged = previousSignature !== null && previousSignature !== nextSignature;
      if (!invalidatePrepared && signatureChanged && assetExplicitInvalidationQueued) {
        assetInvalidationPending = true;
      }
      if (invalidatePrepared) {
        const shouldInvalidate = signatureChanged || assetInvalidationPending;
        assetExplicitInvalidationQueued = false;
        assetInvalidationPending = false;
        if (shouldInvalidate) {
          clearPreparedPerformance();
          runtimeState.assets = {
            ...runtimeState.assets,
            status: reconciliation.ok ? 'ready' : 'stale',
          };
        }
      }
      return result;
    } catch (error) {
      if (invalidatePrepared) {
        assetExplicitInvalidationQueued = false;
        assetInvalidationPending = false;
      }
      const failure = serializeError(error, {
        defaultCode: 'asset_refresh_failed',
        defaultMessage: 'Prerecorded Clip refresh failed',
      });
      runtimeState.assets = {
        status: 'error',
        generation: scanGeneration,
        inventory: [],
        catalogue: { generation: scanGeneration, entries: [] },
        references: {},
        issues: [],
        error: failure,
      };
      throw error;
    }
  };

  const normalizeAssetRefreshOptions = ({
    allowDuringPreparation = false,
    invalidatePrepared = true,
    queuedRequest = false,
  } = {}) => ({
    allowDuringPreparation: allowDuringPreparation === true,
    invalidatePrepared: invalidatePrepared !== false,
    queuedRequest: queuedRequest === true,
  });
  const assetRefreshQueue = createRefreshQueue(
    runPreparedAssetRefresh,
    normalizeAssetRefreshOptions,
  );
  const refreshPreparedAssets = (options = {}) => {
    const preceding = assetRefreshQueue.lastOptions() ?? assetRefreshQueue.activeOptions();
    const normalized = normalizeAssetRefreshOptions(
      options.allowDuringPreparation !== true && preceding?.allowDuringPreparation === true
        ? { ...options, allowDuringPreparation: true, queuedRequest: true }
        : options,
    );
    if (normalized.invalidatePrepared && preceding?.invalidatePrepared === false) {
      assetExplicitInvalidationQueued = true;
    }
    return assetRefreshQueue(normalized);
  };

  // S3e: the targets the editor may offer and a drop may name. Read after a
  // prepare and on Refresh banks; a track Live does not have is left out, and
  // a failed read keeps the last snapshot and never fails the prepare.
  // CY2 (2026-09-22, Techno set journal): the editor's 60 s timer read these
  // 26 times while a performance was Running, and one `Main` read took
  // 3,952 ms beside a 4,359 ms transport-tick gap. Nothing diagnostic runs on
  // the bridge while the transport moves unless a performer asked: a `timer`
  // refresh then hands back the last snapshot, deferred. Reads stay serial.
  const TRANSPORT_MOVING_STATES = ['Running', 'Holding', 'CountIn'];
  const refreshAutomationTargets = async ({ reason = 'performer' } = {}) => {
    const state = currentPerformance?.snapshot?.().state;
    if (reason === 'timer' && TRANSPORT_MOVING_STATES.includes(state)) {
      return { deferred: true, targets: runtimeState.automationTargets };
    }
    if (!currentPlan?.rig || runtimeState.adapter.status !== 'ready') {
      return { deferred: false, targets: runtimeState.automationTargets };
    }
    try {
      const targets = { Main: await liveAdapter.automationTargets('Main') };
      for (const entry of currentPlan.rig.sourceBank ?? []) {
        try {
          targets[entry.id] = await liveAdapter.automationTargets(entry.trackAlias);
        } catch (error) {
          if (error?.code !== 'track.missing') throw error;
        }
      }
      runtimeState.automationTargets = targets;
    } catch (error) {
      Max.post(`Arranger: automation targets not read — ${error?.code ?? 'error'}: ${error?.message ?? error}`);
    }
    return { deferred: false, targets: runtimeState.automationTargets };
  };

  // CY2: a deferred refresh reads nothing else either (the Source and Asset
  // scans refuse a running show anyway) and never fails the editor: it says
  // so and returns the last snapshot.
  const refreshPreparedBanksForEditor = async ({ reason = 'performer' } = {}) => {
    const automation = await refreshAutomationTargets({ reason });
    if (automation.deferred) {
      return {
        deferred: true,
        automationTargets: automation.targets,
        sources: structuredClone(runtimeState.sources),
        assets: structuredClone(runtimeState.assets),
        issues: [],
      };
    }
    const sources = await refreshPreparedSources();
    try {
      const assets = await refreshPreparedAssets();
      return { sources, assets, issues: [...sources.issues, ...assets.issues] };
    } catch (error) {
      if (error?.code !== 'track.missing') throw error;
      runtimeState.assets = {
        ...runtimeState.assets,
        status: 'rig_missing',
        error: {
          code: 'asset_refresh.rig_missing',
          message: 'Prerecorded Clip tracks are missing. Run Prepare & Preflight first.',
        },
      };
      return {
        sources,
        assets: null,
        issues: [{
          code: 'asset_refresh.rig_missing',
          message: runtimeState.assets.error.message,
          details: { missingTrack: error?.details?.track },
        }, ...sources.issues],
      };
    }
  };

  const recordObservedAssetChange = (event) => {
    assetChangeCount += 1;
    assetObservationSequence += 1;
    runtimeState.assets = {
      ...runtimeState.assets,
      lastChange: event,
      changeCount: assetChangeCount,
      status: 'stale',
    };
    lockedAssetCatalogue = null;
    runtimeState.preflight = { status: 'not_run', errors: [] };
  };

  const applyEditorChange = async (change, { invalidate = true } = {}) => {
    const previous = editor.library();
    const next = change();
    try {
      // F12g: the history holds the library; set-level commands change which
      // set is active, so the library itself is what persists.
      await persistPlan(next, { invalidate, library: editor.library() });
      return editorState();
    } catch (error) {
      editor.replace(previous);
      throw error;
    }
  };

  const requireEditorReady = () => {
    assertPlanLoadResolved();
    const state = editorState();
    if (!state.validation.ok || state.analysis?.issues?.length) {
      const error = new Error('Preflight requires a valid fixed-pool plan');
      error.code = 'preflight_required';
      error.details = {
        validation: state.validation,
        analysis: state.analysis,
      };
      throw error;
    }
    if (runtimeState.adapter.status !== 'ready') {
      throw adapterFailure('preflight_required', 'Preflight requires the Live adapter bridge', {
        adapter: runtimeState.adapter,
      });
    }
    return state;
  };

  const requirePreparedSourceReadiness = (sourceState) => {
    const blocking = (sourceState?.issues ?? []).filter(({ status }) => status !== 'missing');
    if (blocking.length) {
      throw adapterFailure(
        'source_preflight_stale',
        'Prepared Sources are missing required input, instrument, or compatible track state',
        // P6: the fix for every one of these is in the Source Bank, so say so.
        // The issues carry trackAlias and status; the editor now renders both.
        {
          generation: sourceState.generation,
          issues: blocking,
          recoveryAction: 'openSourceBank',
        },
      );
    }
  };

  const lockAssetCatalogue = (refreshedAssets) => {
    lockedAssetCatalogue = {
      generation: refreshedAssets.generation,
      signature: assetSafetySignature(refreshedAssets.catalogue),
    };
  };

  const assetCatalogueIsLocked = () => Boolean(
    lockedAssetCatalogue
    && lockedAssetCatalogue.generation === runtimeState.assets.generation
    && lockedAssetCatalogue.signature === assetSafetySignature(runtimeState.assets.catalogue),
  );

  const requireLockedAssetCatalogue = (operation) => {
    if (!assetCatalogueIsLocked()) {
      throw adapterFailure(
        'asset_catalogue_unlocked',
        `${operation} requires a locked Prerecorded Clip list`,
      );
    }
  };

  // PF3: what "the Live topology changed under us" means, taken from what the
  // source refresh already read on this prepare: every ARR- track by name and
  // type in order, and every Source's readiness (an instrument gone from a
  // Source is a status change). One string, compared, never parsed.
  const rigFingerprint = () => JSON.stringify({
    tracks: (latestSourceTopology?.tracks ?? [])
      .filter(({ name }) => typeof name === 'string' && name.startsWith('ARR-'))
      .map(({ name, type }) => `${name}:${type ?? ''}`),
    sources: (runtimeState.sources?.entries ?? [])
      .map(({ id, trackAlias, status }) => `${id}:${trackAlias}:${status}`),
  });

  // PF3: a fade leaves the Song bus at 0; Ready must be audible again before
  // Start, so Reset and Restart Song put it back to the entry default.
  const restoreSongVolume = async (binding) => {
    const bus = binding?.provisioningPlan?.tracks
      ?.find(({ role }) => role === 'Song-Bus')?.expectedName;
    if (!bus) return null;
    const target = `${bus}/Volume`;
    const readback = await liveAdapter.setParam(target, 1);
    if (!numericReadbackMatches(readback, 1)) {
      throw adapterFailure('performance.volume_readback', 'Song Volume did not read back after restore', {
        target,
        readback,
      });
    }
    return { target, value: 1 };
  };

  const completePerformancePreparation = ({
    allowOccupiedCaptureSlots,
    refreshedAssets,
    reused,
    state,
  }) => {
    const snapshot = currentPerformance.snapshot();
    lockAssetCatalogue(refreshedAssets);
    // F12a: a lenient preparation (takes kept for Song navigation) is Ready
    // for the editor but not a passed preflight — Start runs the strict one.
    runtimeState.preflight = allowOccupiedCaptureSlots
      ? { status: 'not_run', errors: [] }
      : { status: 'passed', errors: [] };
    runtimeState.performance = { status: 'prepared', ...snapshot };
    const result = {
      status: allowOccupiedCaptureSlots ? 'not_run' : 'passed',
      reused,
      mutableSlots: state.analysis.mutableSlots,
      metrics: snapshot.metrics?.setup,
    };
    if (!allowOccupiedCaptureSlots) publishHudEvent({ type: 'preflight', ...result });
    // F8a: the lenient path publishes no HUD event, so hand the prepared
    // song's map to connected HUDs here.
    publishSongMapIfChanged();
    return result;
  };

  // Grow the Session to the height the plan declares. Idempotent: over a Set
  // that is already tall enough Live creates nothing, so Start over a bound
  // Rig pays one read for the guarantee. Mirrors provisionRig's own check
  // (core/setup/provision.js) so both paths refuse with the same code.
  const ensurePlanScenes = async (provisioningPlan) => {
    const requiredScenes = provisioningPlan?.requiredScenes;
    if (!Number.isInteger(requiredScenes) || requiredScenes <= 0) return;
    if (typeof liveAdapter.ensureSceneCount !== 'function') return;
    const sceneCount = await liveAdapter.ensureSceneCount(requiredScenes);
    if (Number.isInteger(sceneCount) && sceneCount < requiredScenes) {
      throw adapterFailure('scene.count', 'Live did not provide enough Session rows', {
        requiredScenes,
        sceneCount,
      });
    }
  };

  // PF3: the strict check itself - every declared capture slot read once,
  // refused with the teaching message when a take is in the way. Shared by
  // the prepare's captureProbe phase and by Start over a bound Rig, which
  // runs nothing else before playing.
  const probeOccupiedCaptures = async ({ provisioningPlan, tracks, allowOccupiedCaptureSlots }) => {
    const trackNames = new Map(provisioningPlan.tracks.map(({ alias, expectedName }) => (
      [alias, expectedName]
    )));
    const byName = new Map();
    for (const track of tracks) {
      const matches = byName.get(track.name) ?? [];
      matches.push(track);
      byName.set(track.name, matches);
    }
    const checks = provisioningPlan.slotBanks.songOrder.flatMap((songId) => {
      const bank = provisioningPlan.slotBanks.bySong[songId];
      return [...bank.captureSlots, ...bank.rerecordSlots].flatMap((capture) => {
        const track = trackNames.get(capture.laneId);
        return track && byName.get(track)?.length === 1
          ? [{ songId, track, ...capture }]
          : [];
      });
    });
    const requests = checks.map(({ track, slot }) => ({ track, slot }));
    // 2026-09-20, at the rig: a Set provisioned for one Song has the rows that
    // Song needed; duplicating it to four stacks three more banks below them
    // and the plan outgrows the Set. This probe reads every declared capture
    // row, and a bulk read spanning the end of the Set rejects the whole
    // batch (`slot.missing`) - so the prepare died HERE, before provisioning's
    // own ensureSceneCount could grow the Set, and no Set that already held
    // the Loop lanes could ever grow itself. The rows the plan declares are
    // made to exist before anything reads them.
    if (requests.length) await ensurePlanScenes(provisioningPlan);
    const slots = requests.length ? await liveAdapter.getSlots(requests) : [];
    if (!Array.isArray(slots) || slots.length !== requests.length) {
      throw adapterFailure('preflight.readback', 'early capture read-back returned wrong slot count', {
        expected: requests.length,
        actual: Array.isArray(slots) ? slots.length : undefined,
      });
    }
    // 2026-09-19: a slot still waiting to record (a trigger a Stop missed)
    // is cleared here, before Start, and read back quiet.
    for (const [index, check] of checks.entries()) {
      if (!slots[index]?.isTriggered || typeof liveAdapter.stopTrackNow !== 'function') continue;
      await liveAdapter.stopTrackNow(check.track);
      const quiet = await liveAdapter.getSlot(check.track, check.slot);
      if (quiet?.isTriggered) {
        throw adapterFailure('preflight.trigger_readback', `${check.track} is still waiting to record — press Stop All Clips`, {
          track: check.track,
          slot: check.slot,
        });
      }
      slots[index] = quiet;
    }
    const occupiedCaptures = checks.flatMap((check, index) => slots[index]?.hasClip
      ? [{
          songId: check.songId,
          source: check.source,
          ...(check.loop ? { loop: check.loop } : { rerecord: true }),
          laneId: check.laneId,
          track: check.track,
          slot: check.slot,
        }]
      : []);
    if (!allowOccupiedCaptureSlots && occupiedCaptures.length) {
      // 2026-09-08, at the rig: "Reset, then Start" is the right advice only
      // when the takes in the way belong to some OTHER Song. When they belong
      // to the Song in hand, it sends a performer to the top of the Setlist to
      // redo one Song — the whole-Setlist reset V2 exists to avoid — and the maintainer
      // followed it, because Restart Song was greyed out at the time and this
      // message was the only advice on offer.
      throw adapterFailure(
        'slot.capture_occupied',
        occupiedTakesMessage(occupiedCaptures),
        {
          // Not the blanket `reset` every failed Start carries: this one has
          // to reach the HUD as the control that can actually clear takes
          // held by ANOTHER Song, which Restart Song cannot (maintainer, 2026-09-21).
          recoveryAction: occupiedTakesRecovery(occupiedCaptures),
          occupiedCaptures,
        },
      );
    }
    return {
      slotReadbacks: requests.map((request, index) => ({ request, value: slots[index] })),
    };
  };

  const preparePerformanceWork = async (options = {}) => {
    const {
      allowOccupiedCaptureSlots = false,
      expectedSongId,
      setupMeasure,
      onSetupMetric,
      followedAssets = false,
    } = options;
    // A preflight while a Show is active would dispose the live engine and
    // reset bridge observation out from under it. Prepared (Idle) and
    // finished (Complete) performances are the only replaceable ones.
    if (currentPerformance && !['Idle', 'Complete'].includes(currentPerformance.state)) {
      throw adapterFailure(
        'preflight.performance_active',
        'Set is active — Stop or Reset first',
        { state: currentPerformance.state },
      );
    }
    // PF1: every prepare that reaches Live is counted, reuse branch included;
    // a refused one did no Live work and is not.
    adapterDiagnostics.prepares += 1;
    requirePreparedSourceReadiness(await setupMeasure(
      'sourceRefresh',
      () => refreshPreparedSources(),
    ));
    const state = requireEditorReady();
    const requestedSongIndex = expectedSongId === undefined
      ? selectedSongIndex
      : currentPlan.songs.findIndex(({ id }) => id === expectedSongId);
    const requestedSong = currentPlan.songs[requestedSongIndex];
    if (!requestedSong) {
      throw adapterFailure(
        'performance.song_missing',
        'Performance preparation requires an unambiguous selected Song',
        { expectedSongId: expectedSongId ?? null, selectedSongIndex },
      );
    }
    selectedSongIndex = requestedSongIndex;
    const compiledSongs = currentPlan.songs.map((song) => compileSong(song, {
      schemaVersion: 2,
      rig: currentPlan.rig,
    }));
    const provisioningPlan = buildRigProvisioningPlan(currentPlan.rig, compiledSongs, {
      printEnabled: Boolean(currentPlan.rig?.showPrint),
      routes: provisioningRoutes(
        currentPlan,
        compiledSongs,
        Boolean(currentPlan.rig?.showPrint),
      ),
    });
    const earlyCaptureState = await setupMeasure('captureProbe', () => probeOccupiedCaptures({
      provisioningPlan,
      tracks: latestSourceTopology?.tracks ?? [],
      allowOccupiedCaptureSlots,
    }));
    // F7b: every preparation starts from a clean observation slate. The
    // bridge releases any asset probe or inventory observers left behind by
    // earlier preparations or editor probes before the rig is read again.
    await liveAdapter.resetObservation();
    let planBytes = state.serialized;
    let refreshedAssets;
    try {
      refreshedAssets = await setupMeasure('assetRefresh', () => refreshPreparedAssets());
    } catch (error) {
      // A fresh Set has no managed Asset tracks yet. Defer only that exact
      // failure until fixed-Rig provisioning has created and read them back.
      if (error?.code !== 'track.missing') throw error;
    }
    // A4: the scan followed a changed slot into the plan, and the Songs above
    // were compiled from the plan before it. Prepare once more from the plan
    // as it now is.
    if (refreshedAssets?.followed?.length && !followedAssets) {
      return preparePerformanceWork({ ...options, followedAssets: true });
    }
    if (refreshedAssets?.issues.length > 0) {
      throw adapterFailure(
        'asset_preflight_stale',
        'Prerecorded Clip references are missing or changed',
        { generation: refreshedAssets.generation, issues: refreshedAssets.issues },
      );
    }
    const preparationInvalidation = performanceInvalidationSequence;
    const preparationAssetObservation = assetObservationSequence;
    if (
      refreshedAssets
      && currentPerformance?.state === 'Idle'
      && currentPerformance.snapshot?.().songId === requestedSong.id
      && preparedPlanBytes === planBytes
      && (allowOccupiedCaptureSlots || !preparedAllowsOccupiedCaptureSlots)
    ) {
      return completePerformancePreparation({
        allowOccupiedCaptureSlots,
        refreshedAssets,
        reused: true,
        state,
      });
    }
    // PF3: bound once. With a binding whose plan bytes and topology fingerprint
    // still match, the prepare reuses the Rig: no provision, no bind, only the
    // song preflight. Anything else is the full build, and the binding is
    // dropped so the next prepare cannot reuse a Rig that no longer exists.
    let reuse = null;
    if (rigBinding) {
      const fingerprint = rigFingerprint();
      if (rigBinding.planBytes === planBytes && rigBinding.fingerprint === fingerprint) {
        reuse = rigBinding;
      } else {
        rigBinding = null;
      }
    }
    runtimeState.preflight = allowOccupiedCaptureSlots
      ? { status: 'not_run', errors: [] }
      : { status: 'running', errors: [] };
    runtimeState.performance = { status: 'preflight' };
    if (!allowOccupiedCaptureSlots) publishHudEvent({ type: 'preflight', status: 'running' });
    try {
      // F7b: the outgoing performance releases its transport listeners and
      // scheduled work before it is replaced — a superseded engine must not
      // keep ticking behind its successor.
      currentPerformance?.dispose?.();
      if (reuse) {
        onSetupMetric?.({
          phase: 'reuse',
          status: 'completed',
          durationMs: 0,
          reused: true,
          reason: `Rig bound ${reuse.boundAt}; plan and Live topology unchanged`,
        });
      }
      currentPerformance = await createPerformance({
        adapter: liveAdapter,
        show: currentPlan,
        countInBars: 1,
        printEnabled: Boolean(currentPlan.rig?.showPrint),
        allowOccupiedCaptureSlots,
        startSongIndex: requestedSongIndex,
        onBridgeFailure: (error) => failPerformance(error),
        onSetupMetric,
        preparedShow: currentPlan,
        compiledSongs,
        provisioningPlan,
        preflightSlotReadbacks: earlyCaptureState.slotReadbacks,
        ...(reuse ? { reuseSetup: reuse.fixedSetup } : {}),
        onHudEvent(event) {
          runtimeState.performance = {
            status: currentPerformance?.state === 'Idle'
              ? 'prepared'
              : currentPerformance?.state === 'Paused' ? 'paused'
              : currentPerformance?.state === 'Complete' ? 'complete' : 'active',
            ...currentPerformance?.snapshot(),
            lastEvent: event,
          };
          publishHudEvent(event);
        },
      });
      requirePreparedSourceReadiness(await setupMeasure(
        'sourceRefreshAfterProvision',
        () => refreshPreparedSources({ allowDuringPreparation: true }),
      ));
      if (!refreshedAssets) {
        refreshedAssets = await setupMeasure(
          'assetRefreshAfterProvision',
          () => refreshPreparedAssets({
            allowDuringPreparation: true,
            invalidatePrepared: false,
          }),
        );
      }
      if (refreshedAssets.issues.length > 0) {
        throw adapterFailure(
          'asset_preflight_stale',
          'Prerecorded Clip references are missing or changed',
          { generation: refreshedAssets.generation, issues: refreshedAssets.issues },
        );
      }
      if (
        performanceInvalidationSequence !== preparationInvalidation
        || assetObservationSequence !== preparationAssetObservation
      ) {
        throw adapterFailure(
          'performance.invalidated',
          'Performance preparation was invalidated by a newer plan or Clip observation',
          {
            expectedSongId: requestedSong.id,
            planInvalidated: performanceInvalidationSequence !== preparationInvalidation,
            assetInvalidated: assetObservationSequence !== preparationAssetObservation,
          },
        );
      }
      const preparedSnapshot = currentPerformance?.snapshot?.();
      if (preparedSnapshot?.songId !== requestedSong.id) {
        throw adapterFailure(
          'performance.song_mismatch',
          'Prepared performance does not match the selected Song',
          { expectedSongId: requestedSong.id, actualSongId: preparedSnapshot?.songId ?? null },
        );
      }
      planBytes = editorState().serialized;
      preparedPlanBytes = planBytes;
      preparedAllowsOccupiedCaptureSlots = allowOccupiedCaptureSlots;
      if (!reuse) {
        // The one full build this Set gets until the plan or Live changes.
        rigBinding = {
          planBytes,
          fingerprint: rigFingerprint(),
          fixedSetup: currentPerformance.fixedSetup,
          provisioningPlan,
          boundAt: new Date().toISOString(),
        };
      }
      return completePerformancePreparation({
        allowOccupiedCaptureSlots,
        refreshedAssets,
        reused: false,
        state,
      });
    } catch (error) {
      currentPerformance?.dispose?.();
      currentPerformance = null;
      preparedPlanBytes = null;
      preparedAllowsOccupiedCaptureSlots = false;
      lockedAssetCatalogue = null;
      // F8b/F12a: a refusal caused by occupied capture slots teaches the
      // next step of the recipe instead of a bare preflight failure. Which step
      // that is depends on WHERE the takes are (2026-09-08): Reset clears the
      // rig, but if every take in the way belongs to the Song in hand, Restart
      // Song clears just that Song and stays on it. Preflight issues carry the
      // songId under `details`, so the same rule reads both shapes.
      const occupiedIssues = (error?.details?.issues ?? [])
        .filter(({ code }) => code === 'slot.capture_occupied')
        .map(({ details }) => details ?? {});
      if (occupiedIssues.length) {
        error.message = occupiedTakesMessage(occupiedIssues);
        // 2026-09-22, at the rig: this path rewrote the words to "hold Restart
        // Set" and left the recovery unnamed, so Start's blanket `reset` put
        // RESTART SONG on the panel under them. Words and face come from the
        // same rule.
        if (error.details && typeof error.details === 'object') {
          error.details.recoveryAction = occupiedTakesRecovery(occupiedIssues);
        }
      }
      const failure = serializeError(error, {
        defaultCode: 'preflight.performance',
        defaultMessage: 'Performance preflight failed',
      });
      runtimeState.preflight = allowOccupiedCaptureSlots
        ? { status: 'not_run', errors: [] }
        : { status: 'failed', errors: [failure] };
      runtimeState.performance = { status: 'error', error: failure };
      throw error;
    }
  };

  const preparePerformance = async (options = {}) => {
    const operation = options.operation ?? 'prepare';
    const startedAt = performance.now();
    const metrics = { activationMs: 0, phases: {} };
    let result;
    let failure;
    const report = (candidate) => {
      const event = {
        ...candidate,
        phase: candidate.phase === 'total' ? 'showProvision' : candidate.phase,
        operation,
      };
      if (Number.isFinite(event.durationMs) && event.status !== 'started') {
        metrics.phases[event.phase] = event.durationMs;
      }
      runtimeState.setup = {
        status: event.status === 'started' ? 'running' : event.status,
        operation,
        phase: event.phase,
        metrics: structuredClone(metrics),
      };
      publishHudEvent({ type: 'setupMetric', beat: 0, ...event });
    };
    const measure = async (phase, work) => {
      const phaseStartedAt = performance.now();
      let phaseFailure;
      report({ phase, status: 'started' });
      try {
        return await work();
      } catch (error) {
        phaseFailure = error;
        throw error;
      } finally {
        report({
          phase,
          status: phaseFailure ? 'failed' : 'completed',
          durationMs: performance.now() - phaseStartedAt,
        });
      }
    };
    runtimeState.setup = { status: 'running', operation, phase: 'total', metrics: null };
    publishHudEvent({ type: 'setupMetric', beat: 0, operation, phase: 'total', status: 'started' });
    try {
      result = await preparePerformanceWork({
        ...options,
        operation,
        setupMeasure: measure,
        onSetupMetric: report,
      });
      await refreshAutomationTargets({ reason: 'performer' });
      return result;
    } catch (error) {
      failure = error;
      throw error;
    } finally {
      metrics.activationMs = performance.now() - startedAt;
      metrics.phases.total = metrics.activationMs;
      if (failure) {
        const details = failure.details && typeof failure.details === 'object'
          ? failure.details
          : {};
        failure.details = { ...details, setupMetrics: structuredClone(metrics) };
      }
      if (currentPerformance?.setupMetrics) {
        currentPerformance.setupMetrics.activationMs = metrics.activationMs;
        currentPerformance.setupMetrics.phases = { ...metrics.phases };
      }
      if (result) result.metrics = structuredClone(metrics);
      runtimeState.setup = {
        status: failure ? 'failed' : 'completed',
        operation,
        phase: 'total',
        metrics: structuredClone(metrics),
      };
      publishHudEvent({
        type: 'setupMetric',
        beat: 0,
        operation,
        phase: 'total',
        status: failure ? 'failed' : 'completed',
        durationMs: metrics.activationMs,
      });
      if (failure) {
        const recoveryAction = failure.details?.recoveryAction;
        const serialized = {
          ...serializeError(failure, {
          defaultCode: 'preflight.performance',
          defaultMessage: 'Performance preflight failed',
          }),
          ...(recoveryAction ? { recoveryAction } : {}),
        };
        runtimeState.preflight = options.allowOccupiedCaptureSlots
          ? { status: 'not_run', errors: [] }
          : { status: 'failed', errors: [serialized] };
        runtimeState.performance = { status: 'error', error: serialized };
        if (!options.quiet && recoveryAction && hudView.recoveryAction !== recoveryAction) {
          publishHudEvent({ type: 'error', beat: 0, ...serialized });
        }
      }
      // PF1: read the bridge's counters once the prepare has settled, so the
      // /state a caller reads after this operation describes it.
      // CY2 (2026-09-22): awaited here it cost 25 tempo reads on the bridge
      // before Start could proceed. It now runs a macrotask after the
      // prepare's result has been published, off Start's path; the result
      // still lands in /state.
      setTimeout(() => { void refreshAdapterDiagnostics(); }, 0);
    }
  };

  // S2e: the rail's Sources are the plan's Source Bank in Source order —
  // ids, the track names Live shows, and for a MIDI Source the current Song's
  // sound (S2c) or null. `open` is the selection projected per Source. S2f:
  // `planned` marks a Source the show itself holds open (an authored Monitor
  // On or an active capture window) — lit-but-locked on the rail, because
  // the overlay can only add to the plan, never close what it opened.
  const monitorSourceBank = () => (currentPlan?.rig?.sourceBank ?? [])
    .map(({ id, trackAlias, type }) => ({ id, track: trackAlias, type }));
  const MONITOR_SHOW_STATES = ['Running', 'Paused', 'Holding'];
  const showRoutesMonitor = () => Boolean(currentPerformance)
    && typeof currentPerformance.selectPerformerMonitor === 'function'
    && MONITOR_SHOW_STATES.includes(currentPerformance.state);
  const plannedMonitorBanks = () => new Set(showRoutesMonitor()
    ? currentPerformance.plannedMonitorBanks?.() ?? []
    : []);
  const monitorHudState = (song) => {
    const planned = plannedMonitorBanks();
    // HPR walk (maintainer, 2026-09-17): "all on/off throws error if no source -
    // remove as not all will have". `ALL ON` sent EVERY audio Source and the
    // runtime refused the whole selection with `control.monitor_unrouted` —
    // "ARR-S1-Audio has no capture input" — because a Source without one
    // cannot be opened at all. The rail could not know that: it was published
    // the Source Bank and nothing about routing. It now carries `routed`, from
    // the same `monitorRoutes()` list the capture path and this command's own
    // validation use, so the rail offers only what it can actually open.
    const routed = new Set(monitorRoutes().map(({ id }) => id));
    return {
      midi: monitor.midi,
      audio: [...monitor.audio],
      // T1: the rail greys until the Rig is bound, instead of toasting.
      bound: Boolean(rigBinding),
      sources: monitorSourceBank().map(({ id, track, type }) => ({
        id,
        track,
        type,
        sound: type === 'midi'
          ? song?.sources?.find(({ sourceBankId }) => sourceBankId === id)?.sound ?? null
          : null,
        open: monitor.midi === id || monitor.audio.includes(id),
        planned: planned.has(id),
        routed: routed.has(id),
      })),
    };
  };

  // PF4: every prepared Source with a capture route, in Source order, from
  // the bound provisioning plan - the same routes every capture opens.
  const monitorRoutes = () => (rigBinding?.provisioningPlan?.tracks ?? [])
    .filter(({ role, captureInputRouting }) => role === 'Source' && captureInputRouting)
    .map((spec) => ({
      id: spec.alias,
      track: spec.expectedName,
      captureInputRouting: spec.captureInputRouting,
      ...(spec.captureInputSubRouting ? { captureInputSubRouting: spec.captureInputSubRouting } : {}),
      ...(spec.idleInputRouting ? { idleInputRouting: spec.idleInputRouting } : {}),
      // The plan's mute at Ready (and after Stop, whose finish restores it).
      muted: spec.muted !== false,
    }));

  // S2g: the Push Monitor menu (a live.menu, Off / MIDI 1 … MIDI 6) is told
  // the rail's MIDI selection as its index; the patcher turns `monitor_menu N`
  // into `set N`, which moves a live.menu without output, so this never
  // re-triggers the selection it shows. Sent on every path that sets or
  // clears the selection, on a refused or echoed menu turn (the display
  // snaps back to the real state), and once at boot, whatever value the Set
  // restored into the parameter.
  const reflectMonitorMenu = () => Max.outlet('monitor_menu', monitorMenuIndex(currentPlan, monitor.midi));

  const writeMonitorGate = async (route, enabled) => {
    const readback = await liveAdapter.setInputGate(route.track, {
      enabled,
      captureInputRouting: route.captureInputRouting,
      ...(route.captureInputSubRouting
        ? { captureInputSubRouting: route.captureInputSubRouting }
        : {}),
      ...(route.idleInputRouting ? { idleInputRouting: route.idleInputRouting } : {}),
    });
    const expectedRoute = enabled
      ? route.captureInputRouting
      : route.idleInputRouting ?? 'No Input';
    if (readback?.enabled !== enabled || readback?.inputRouting !== expectedRoute) {
      throw adapterFailure('control.monitor_readback', 'Monitor gate did not read back', {
        track: route.track,
        enabled,
        expectedRoute,
        readback,
      });
    }
  };

  const writeMonitorMute = async (route, muted) => {
    const readback = await liveAdapter.configureTrack(route.track, { muted });
    if (readback?.muted !== muted) {
      throw adapterFailure('control.monitor_mute_readback', 'Monitor mute did not read back', {
        track: route.track,
        muted,
        readback: readback?.muted,
      });
    }
  };

  // Monitor focus (maintainer at the rig, 2026-09-18): at Ready the direct path
  // selects the chosen MIDI Source's track itself, so Push shows its
  // instrument before the first capture; mid-show the show's engine does it
  // (core/show/show.js selectPerformerMonitor) beside the scheduler's own
  // capture focus. Best-effort: a select that fails is the same `focusFailed`
  // warning a capture focus raises, never a refused selection.
  const focusMonitorSource = async (id) => {
    const track = monitorRoutes().find((route) => route.id === id)?.track;
    if (!track || typeof liveAdapter.selectTrack !== 'function') return;
    try {
      await liveAdapter.selectTrack(track);
    } catch (error) {
      publishHudEvent({
        type: 'focusFailed',
        beat: Number(runtimeState.transport.values?.[0]) || 0,
        source: id,
        track,
        message: error?.message ?? String(error),
        cause: error?.code ?? null,
        details: error?.details && typeof error.details === 'object' ? { ...error.details } : {},
      });
    }
  };

  // Two paths, one selection. Mid-show (S2f) the show's controller applies
  // it and the tracks it wants are put on record, so Stop's direct clear
  // still names them (by then the show has idled every Source, and those
  // writes read back unchanged; after a Panic they are the writes that close
  // them). At Ready (S2e) the direct path writes only the gates whose state
  // changes, in Source order, and records the tracks left open; a failed
  // write keeps the tracks already open on record, so the next selection or
  // clear still closes them.
  const applyMonitorSelection = async ({ midi, audio }) => {
    const wanted = new Set([...(midi ? [midi] : []), ...audio]);
    if (showRoutesMonitor()) {
      await currentPerformance.selectPerformerMonitor({ midi, audio: [...audio] });
      const held = monitorRoutes().filter(({ id }) => wanted.has(id));
      monitor.tracks = held.map(({ track }) => track);
      monitor.unmuted = held.filter(({ muted }) => muted).map(({ track }) => track);
      monitor.midi = midi;
      monitor.audio = [...audio];
      await reflectMonitorMenu();
      return { midi, audio: [...audio], tracks: [...monitor.tracks] };
    }
    const open = new Set(monitor.tracks);
    const unmuted = new Set(monitor.unmuted);
    try {
      for (const route of monitorRoutes()) {
        const shouldOpen = wanted.has(route.id);
        if (shouldOpen !== open.has(route.track)) {
          await writeMonitorGate(route, shouldOpen);
          if (shouldOpen) open.add(route.track);
          else open.delete(route.track);
        }
        // A track the plan leaves unmuted needs no mute write either way.
        const shouldUnmute = shouldOpen && route.muted;
        if (shouldUnmute !== unmuted.has(route.track)) {
          await writeMonitorMute(route, !shouldUnmute);
          if (shouldUnmute) unmuted.add(route.track);
          else unmuted.delete(route.track);
        }
      }
    } finally {
      const tracks = monitorRoutes().map(({ track }) => track);
      monitor.tracks = tracks.filter((track) => open.has(track));
      monitor.unmuted = tracks.filter((track) => unmuted.has(track));
    }
    monitor.midi = midi;
    monitor.audio = [...audio];
    if (midi) await focusMonitorSource(midi);
    await reflectMonitorMenu();
    return { midi, audio: [...audio], tracks: [...monitor.tracks] };
  };

  const setMonitor = async (selection) => {
    // T1: a tap inside the open prepare waits for the bind instead of refusing.
    if (openPreparePromise) await openPreparePromise;
    const status = performanceStatus();
    const direct = ['idle', 'prepared', 'stopped', 'complete', 'error'].includes(status);
    if (!direct && !showRoutesMonitor()) {
      // S2f: Running, Paused and Holding go through the show; a Song change
      // (Transitioning) owns the gates until the next Song is playing.
      throw adapterFailure(
        'control.monitor_state',
        'Monitor waits for the Song change to finish',
        { status, state: currentPerformance?.state ?? null },
      );
    }
    if (!rigBinding) {
      throw adapterFailure(
        'control.monitor_unprepared',
        'Monitor needs a prepared Set — press Start or Preflight once first',
      );
    }
    const bank = new Map(monitorSourceBank().map((entry) => [entry.id, entry]));
    const midi = selection?.midi ?? null;
    const audio = [...new Set(selection?.audio ?? [])];
    if (midi !== null && bank.get(midi)?.type !== 'midi') {
      throw adapterFailure('control.monitor_source', `${midi} is not a MIDI Source of this Set`, { midi });
    }
    for (const id of audio) {
      if (bank.get(id)?.type !== 'audio') {
        throw adapterFailure('control.monitor_source', `${id} is not an audio Source of this Set`, { id });
      }
    }
    const routed = new Set(monitorRoutes().map(({ id }) => id));
    for (const id of [...(midi ? [midi] : []), ...audio]) {
      if (!routed.has(id)) {
        throw adapterFailure(
          'control.monitor_unrouted',
          `${bank.get(id).track} has no capture input — set one in the editor`,
          { id, track: bank.get(id).track },
        );
      }
    }
    const result = await applyMonitorSelection({ midi, audio });
    // S2f: the journal records every performer selection (the published
    // event is also the HUD frame that repaints the rail).
    publishHudEvent({
      type: 'monitor.performer',
      beat: Number(runtimeState.transport.values?.[0]) || 0,
      midi,
      audio: [...audio],
      performanceState: performanceHudState().performanceState,
    });
    return result;
  };

  // Stop, Restart Set and Restart Song clear the selection; Start keeps it.
  const clearMonitor = async () => {
    if (
      monitor.midi === null && monitor.audio.length === 0
      && monitor.tracks.length === 0 && monitor.unmuted.length === 0
    ) return;
    await applyMonitorSelection({ midi: null, audio: [] });
  };

  // PF4 / PF7: Push's Sound Check button keeps its id and name until S2g's
  // refreeze. On the rail it means "every routed audio Source on, the first
  // routed MIDI Source on" / "all off".
  const soundCheckSelection = () => {
    const routed = new Set(monitorRoutes().map(({ id }) => id));
    const bank = monitorSourceBank().filter(({ id }) => routed.has(id));
    return {
      midi: bank.find(({ type }) => type === 'midi')?.id ?? null,
      audio: bank.filter(({ type }) => type === 'audio').map(({ id }) => id),
    };
  };
  const setSoundCheck = async (enabled) => {
    if (typeof enabled !== 'boolean') {
      throw adapterFailure('control.sound_check_enabled', 'Sound Check needs enabled true or false');
    }
    return setMonitor(enabled ? soundCheckSelection() : { midi: null, audio: [] });
  };
  const monitorSelected = () => monitor.midi !== null || monitor.audio.length > 0;

  // PFR (2026-09-08, the maintainer at the rig): a fold made by hand between Reset and
  // Start survived PF5, whose unfold lives in the prepare that PF3's Start
  // fast path skips; Push then did not follow to either MIDI Source ("The
  // given Track is invisible"). Start over a bound Rig unfolds too, journaled
  // under its own operation like the song preflight. One read per track.
  const startUnfoldGroups = async () => {
    const startedAt = performance.now();
    publishHudEvent({
      type: 'setupMetric', beat: 0, operation: 'start', phase: 'unfoldGroups', status: 'started',
    });
    let failure;
    let unfolded = [];
    try {
      if (typeof liveAdapter.unfoldGroupTracks === 'function') {
        unfolded = (await liveAdapter.unfoldGroupTracks())?.unfolded ?? [];
      }
    } catch (error) {
      failure = error;
      throw error;
    } finally {
      publishHudEvent({
        type: 'setupMetric',
        beat: 0,
        operation: 'start',
        phase: 'unfoldGroups',
        status: failure ? 'failed' : 'completed',
        durationMs: performance.now() - startedAt,
        ...(failure ? {} : { unfolded }),
      });
    }
  };

  const startSongPreflight = async () => {
    const startedAt = performance.now();
    publishHudEvent({
      type: 'setupMetric', beat: 0, operation: 'start', phase: 'songPreflight', status: 'started',
    });
    let failure;
    try {
      await probeOccupiedCaptures({
        provisioningPlan: rigBinding.provisioningPlan,
        tracks: latestSourceTopology?.tracks ?? [],
        allowOccupiedCaptureSlots: false,
      });
      runtimeState.preflight = { status: 'passed', errors: [] };
    } catch (error) {
      failure = error;
      throw error;
    } finally {
      publishHudEvent({
        type: 'setupMetric',
        beat: 0,
        operation: 'start',
        phase: 'songPreflight',
        status: failure ? 'failed' : 'completed',
        durationMs: performance.now() - startedAt,
      });
    }
  };

  const startPerformance = async () => {
    const state = editorState();
    if (!state.validation.ok || state.analysis?.issues?.length) {
      const error = new Error('Start requires a valid Set');
      error.code = 'preflight_required';
      error.details = {
        validation: state.validation,
        preflight: state.preflight,
      };
      throw error;
    }
    // F12a: Start after Complete is a strict re-preparation; takes left in
    // the rig refuse it and teach Reset, which clears them.
    if (currentPerformance?.state === 'Complete') {
      selectedSongIndex = 0;
      currentPerformance = null;
      preparedPlanBytes = null;
      preparedAllowsOccupiedCaptureSlots = false;
    } else if (currentPerformance) {
      if (currentPerformance.state !== 'Idle') {
        throw adapterFailure(
          'performance.active',
          currentPerformance.state === 'Paused'
            ? 'The Set is paused; use Resume or Reset before Start'
            : 'The Set is already running; use Pause, Reset, or Song navigation',
          { state: currentPerformance.state },
        );
      }
    }
    // show.js publishes its own error when the engine's start fails; every
    // refusal before that point is published here, once.
    let engineStarting = false;
    const attemptStart = async () => {
      // S2e: Start keeps the monitor selection — that is the improv case.
      // PF3: over a bound Rig with this Song already prepared (a Restart Song
      // or Song navigation leaves preflight 'not_run'), Start runs only the
      // song preflight - the occupied-take check - and plays. No refresh, no
      // provision, no bind.
      const boundAndPrepared = Boolean(rigBinding)
        && currentPerformance?.state === 'Idle'
        && preparedPlanBytes === state.serialized
        && assetCatalogueIsLocked();
      if (boundAndPrepared) await startUnfoldGroups();
      if (boundAndPrepared && runtimeState.preflight.status !== 'passed') {
        await startSongPreflight();
      }
      const readyToStart = (
        currentPerformance?.state === 'Idle'
        && preparedPlanBytes === state.serialized
        && runtimeState.preflight.status === 'passed'
        && assetCatalogueIsLocked()
      );
      if (!readyToStart) await preparePerformance({ quiet: true });
      requireLockedAssetCatalogue('Start');
      const stopped = await liveAdapter.stop();
      if (stopped !== false) {
        throw adapterFailure('transport.stop_readback', 'Start could not stop Live before returning to bar 1');
      }
      const songTime = await liveAdapter.setSongTime(0);
      if (songTime !== 0) {
        throw adapterFailure('transport.time_readback', 'Start could not return Live to bar 1');
      }
      runtimeState.preflight = { status: 'passed', errors: [] };
      // S2f: the show takes the rail's selection over before it plays, so
      // the Song's first gate writes cannot close what the performer holds.
      if (monitorSelected() && typeof currentPerformance.selectPerformerMonitor === 'function') {
        await currentPerformance.selectPerformerMonitor({ midi: monitor.midi, audio: [...monitor.audio] });
        await reflectMonitorMenu();
      }
      engineStarting = true;
      await currentPerformance.start();
      runtimeState.performance = { status: 'active', ...currentPerformance.snapshot() };
    };
    try {
      try {
        await attemptStart();
      } catch (error) {
        // B1 (maintainer, 2026-09-22): "I thought Restart Song was supposed to do
        // everything in one button?" Start follows Perform's recipe: when the
        // ONLY thing in the way is recorded takes - on any Song - clear exactly
        // the Songs holding them and go again, then say what was cleared. Two
        // passes at most; a second refusal, or any other kind, is reported.
        const songIds = songsHoldingOnlyTakes(error);
        if (!songIds) throw error;
        const cleared = await clearTakesFromSongs(songIds);
        publishHudEvent({
          type: 'takesCleared',
          beat: 0,
          songs: songIds.map((id) => currentPlan.songs.find((song) => song.id === id)?.name ?? id),
          count: cleared.length,
        });
        await attemptStart();
      }
    } catch (error) {
      const failure = {
        ...serializeError(error, {
          defaultCode: 'preflight.performance',
          defaultMessage: 'Performance Start failed',
        }),
        // B2 (2026-09-22): the blanket `reset` is the fallback, not an
        // override - a refusal that names its own recovery keeps it.
        recoveryAction: error?.details?.recoveryAction ?? 'reset',
      };
      runtimeState.preflight = {
        status: 'failed',
        errors: [failure],
      };
      runtimeState.performance = {
        status: 'error',
        error: failure,
      };
      currentPerformance?.dispose?.();
      currentPerformance = null;
      if (!engineStarting || hudView.recoveryAction !== failure.recoveryAction) {
        publishHudEvent({ type: 'error', beat: 0, ...failure });
      }
      throw error;
    }
    await Max.outlet('performance_start');
    return { started: true, ...currentPerformance.snapshot() };
  };

  const togglePauseResume = async () => {
    if (!currentPerformance || ['Idle', 'Complete'].includes(currentPerformance.state)) {
      throw adapterFailure(
        'performance.not_started',
        'Nothing is running or paused; press Start first',
      );
    }
    if (currentPerformance.state === 'Paused') {
      await currentPerformance.resume();
      runtimeState.performance = { status: 'active', ...currentPerformance.snapshot() };
      await Max.outlet('performance_resume');
      return { action: 'resumed', resumed: true, ...currentPerformance.snapshot() };
    }
    await currentPerformance.pause();
    runtimeState.performance = { status: 'paused', ...currentPerformance.snapshot() };
    await Max.outlet('performance_pause');
    return { action: 'paused', paused: true, ...currentPerformance.snapshot() };
  };

  const stopPerformance = async () => {
    if (!currentPerformance || ['Idle', 'Complete'].includes(currentPerformance.state)) {
      const stopped = await liveAdapter.stop();
      if (stopped !== false) {
        throw adapterFailure('transport.stop_readback', 'Stop did not stop Live transport');
      }
      const metronome = await liveAdapter.setMetronome(false);
      if (metronome !== false) {
        throw adapterFailure('metronome.readback', 'Stop did not disable the capture click');
      }
      runtimeState.performance = { status: 'stopped', state: currentPerformance?.state ?? 'Idle' };
      // S2e: Stop clears the monitor selection.
      await clearMonitor();
      await Max.outlet('performance_stop');
      return { stopped: true, alreadyStopped: true, ...runtimeState.performance };
    }
    await currentPerformance.stop();
    runtimeState.performance = { status: 'stopped', ...currentPerformance.snapshot() };
    await clearMonitor();
    await Max.outlet('performance_stop');
    return { stopped: true, ...currentPerformance.snapshot() };
  };

  // F12a (maintainer, 2026-09-02): Reset is a fresh start. Stop whatever runs,
  // delete every recorded take (the same hygiene as /rig/clear), run the
  // strict preflight, rewind — so the very next tap is Start with no wait.
  // PFR (2026-09-08): no undo step wraps these. PF2 grouped each operation's
  // mutations with Song.begin_undo_step/end_undo_step; the measurement
  // falsified the undo hypothesis, and Live 12.4.5's object model has no such
  // attribute, so every call logged two errors to the Max console at the rig
  // (docs/platform-capabilities.md). The adapter methods stay for the
  // conformance evidence; the runtime never calls them.
  const resetPerformance = () => resetPerformanceWork();
  const resetPerformanceWork = async () => {
    if (currentPerformance && !['Idle', 'Complete'].includes(currentPerformance.state)) {
      await currentPerformance.stop();
      runtimeState.performance = { status: 'stopped', ...currentPerformance.snapshot() };
    }
    await clearMonitor();
    const scanSlots = rigScanSlots();
    const binding = rigBinding;
    selectedSongIndex = 0;
    currentPerformance?.dispose?.();
    currentPerformance = null;
    preparedPlanBytes = null;
    preparedAllowsOccupiedCaptureSlots = false;
    const resetPhase = async (phase, work) => {
      const startedAt = performance.now();
      let phaseFailure;
      let detail = {};
      publishHudEvent({ type: 'setupMetric', beat: 0, operation: 'reset', phase, status: 'started' });
      try {
        detail = (await work()) ?? {};
      } catch (error) {
        phaseFailure = error;
        throw error;
      } finally {
        publishHudEvent({
          type: 'setupMetric',
          beat: 0,
          operation: 'reset',
          phase,
          status: phaseFailure ? 'failed' : 'completed',
          durationMs: performance.now() - startedAt,
          ...detail,
        });
      }
    };
    let clearedOverBinding = false;
    if (binding) {
      // PF3: over a bound Rig, Reset clears every Song's recorded slots by the
      // list the plan declares - never the 32-slot scan, which stays behind
      // Preflight - restores Song Volume, and prepares Song 1 over the Rig.
      // A lane that no longer resolves means Live changed under the binding:
      // drop it and take the full path.
      try {
        await resetPhase('clearTakes', async () => {
          const deleted = [];
          for (const song of currentPlan.songs) {
            const result = await resetSong(
              liveAdapter,
              compileSong(song, { schemaVersion: 2, rig: currentPlan.rig }),
              binding.fixedSetup,
            );
            deleted.push(...result.deleted);
          }
          return { deleted: deleted.length };
        });
        await resetPhase('restoreVolume', () => restoreSongVolume(binding));
        clearedOverBinding = true;
      } catch (error) {
        if (!String(error?.code ?? '').startsWith('binding.')) throw error;
        rigBinding = null;
      }
    }
    if (!clearedOverBinding) {
      await resetPhase('clearRig', () => clearRig(liveAdapter, { scanSlots }));
    }
    await preparePerformance({ operation: 'reset' });
    requireLockedAssetCatalogue('Reset');
    const stopped = await liveAdapter.stop();
    if (stopped !== false) {
      throw adapterFailure('transport.stop_readback', 'Reset could not stop Live transport');
    }
    const metronome = await liveAdapter.setMetronome(false);
    if (metronome !== false) {
      throw adapterFailure('metronome.readback', 'Reset could not disable the capture click');
    }
    const songTime = await liveAdapter.setSongTime(0);
    if (songTime !== 0) {
      throw adapterFailure('transport.time_readback', 'Reset could not return Live to bar 1');
    }
    runtimeState.performance = { status: 'prepared', ...currentPerformance.snapshot() };
    await Max.outlet('performance_reset');
    return { reset: true, ready: true, ...currentPerformance.snapshot() };
  };

  const restartPerformance = async () => {
    await resetPerformance();
    const result = await startPerformance();
    await Max.outlet('performance_restart');
    return { restarted: true, ...result };
  };

  // F12h: jump to any song of the active set. A running performance stops
  // first (the HUD guards that tap with the 500 ms hold); the target song is
  // prepared with its takes kept and lands on Ready at bar 1. Seamless
  // transitions exist only to the next song in order (NextSongCache).
  const currentSongIndex = () => {
    const snapshot = currentPerformance?.snapshot?.() ?? {};
    const observedIndex = currentPlan.songs.findIndex(({ id }) => id === snapshot.songId);
    return observedIndex >= 0 ? observedIndex : selectedSongIndex;
  };
  // Best-effort like the rest of the tracer: it runs in an operation's
  // `finally` and in the HUD publish, and must never throw into either.
  const traceCurrentSong = () => {
    if (!takeTraces || !takeTracer || !currentPlan?.songs?.length) return;
    try {
      tracedSongIndex = currentSongIndex();
    } catch {}
  };

  // Take traces: the current Song's capture slots (lane track + Session row)
  // from the same cached bank Restart Song clears, and a Source alias's bank
  // track. Both empty rather than throwing when nothing is prepared.
  const traceCaptureLanes = () => {
    if (!currentPlan?.songs?.length) return [];
    const setup = currentPerformance?.fixedSetup ?? rigBinding?.fixedSetup;
    const song = currentPlan.songs[currentSongIndex()];
    const bank = setup?.slotBanks?.bySong?.[song?.id];
    if (!bank) return [];
    const laneTrack = (laneId) => currentPlan.rig?.loopLanes?.find(({ id }) => id === laneId)?.trackAlias ?? null;
    // Series TV: the variant clips beside the takes, with their note counts.
    return [...(bank.captureSlots ?? []), ...(bank.variantSlots ?? []), ...(bank.rerecordSlots ?? [])]
      .map((capture) => ({ laneId: capture.laneId, track: laneTrack(capture.laneId), slot: capture.slot }))
      .filter(({ track, slot }) => track && Number.isInteger(slot));
  };
  const traceSourceTrack = (alias) => {
    const song = currentPlan?.songs?.[currentSongIndex()];
    const bankId = song?.sources?.find((source) => source.alias === alias)?.sourceBankId;
    return currentPlan?.rig?.sourceBank?.find(({ id }) => id === bankId)?.trackAlias ?? null;
  };

  // True when every take standing in the way belongs to the Song the performer
  // is on, which is the case Restart Song answers. An empty list is not that
  // case, and neither is a mix spanning Songs — both still want a Reset.
  // The maintainer at the rig, 2026-09-21: the refusal read as a dead end because it
  // named neither the Song holding the takes nor a control on the screen.
  // "Reset" is what this runtime calls the operation; the HUD has called it
  // Restart Set since PF6, and the performer can only press what it says.
  const occupiedSongNames = (occupiedCaptures) => {
    const names = [];
    for (const capture of occupiedCaptures ?? []) {
      const name = currentPlan?.songs?.find(({ id }) => id === capture.songId)?.name;
      if (name && !names.includes(name)) names.push(name);
    }
    return names;
  };

  const occupiedTakesMessage = (occupiedCaptures) => {
    if (occupiedOnCurrentSong(occupiedCaptures)) {
      return 'Recorded takes on this Song — Restart Song for a fresh take';
    }
    const names = occupiedSongNames(occupiedCaptures);
    const where = names.length === 0
      ? 'another Song'
      : names.length === 1
        ? names[0]
        : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`;
    return `Recorded takes on ${where} — hold Restart Set, then Start`;
  };

  const occupiedTakesRecovery = (occupiedCaptures) => (
    occupiedOnCurrentSong(occupiedCaptures) ? 'restart-song' : 'restart-set'
  );

  // A1 (2026-09-22, at the rig): Clear takes refused with "Prerecorded Clip
  // references are missing or changed" - it prepared a whole performance just
  // to learn which slots are this Song's, and the prepare refreshes Assets.
  // Clearing takes needs only the slot banks (pure, from the plan) and the
  // lanes' current tracks, so it no longer waits on Assets, Sources or a
  // provision. A prepared Rig's own setup is used when there is one.
  const takesSetup = async () => {
    const prepared = currentPerformance?.fixedSetup ?? rigBinding?.fixedSetup;
    if (prepared) return prepared;
    const compiledSongs = currentPlan.songs.map((song) => compileSong(song, {
      schemaVersion: 2,
      rig: currentPlan.rig,
    }));
    const plan = buildRigProvisioningPlan(currentPlan.rig, compiledSongs, {
      printEnabled: Boolean(currentPlan.rig?.showPrint),
      routes: provisioningRoutes(currentPlan, compiledSongs, Boolean(currentPlan.rig?.showPrint)),
    });
    const tracks = await liveAdapter.findTracks();
    const bindings = plan.tracks.flatMap((spec) => {
      const index = tracks.findIndex(({ name }) => name === spec.expectedName);
      if (index < 0) return [];
      return [createBinding({
        alias: spec.alias,
        expectedName: spec.expectedName,
        lastIndex: Number.isInteger(tracks[index].index) ? tracks[index].index : index,
        type: spec.type,
        ...(spec.optionalGroup ? { optionalGroup: spec.optionalGroup } : {}),
      })];
    });
    return { plan, bindings, slotBanks: plan.slotBanks };
  };

  // The Songs whose recorded takes are the WHOLE reason a Start was refused,
  // or null when anything else is in the way too. Both refusal shapes: the
  // capture probe's `occupiedCaptures`, and preflight issues that each carry
  // their songId under `details`.
  const songsHoldingOnlyTakes = (error) => {
    let captures = null;
    if (error?.code === 'slot.capture_occupied') {
      captures = error.details?.occupiedCaptures ?? [];
    } else {
      const issues = error?.details?.issues ?? [];
      if (issues.length && issues.every(({ code }) => code === 'slot.capture_occupied')) {
        captures = issues.map(({ details }) => details ?? {});
      }
    }
    const songIds = [...new Set((captures ?? []).map(({ songId }) => songId).filter(Boolean))];
    return songIds.length ? songIds : null;
  };

  // Clears the managed capture slots each named Song declares - never a clip
  // the performer made - through the same resetSong Reset and Restart Song use.
  const clearTakesFromSongs = async (songIds) => {
    const fixedSetup = await takesSetup();
    const deleted = [];
    for (const songId of songIds) {
      const song = currentPlan.songs.find(({ id }) => id === songId);
      if (!song) continue;
      const result = await resetSong(
        liveAdapter,
        compileSong(song, { schemaVersion: 2, rig: currentPlan.rig }),
        fixedSetup,
      );
      deleted.push(...(result?.deleted ?? []));
    }
    runtimeState.preflight = { status: 'not_run', errors: [] };
    return deleted;
  };

  const occupiedOnCurrentSong = (occupiedCaptures) => {
    const songId = currentPlan?.songs?.[currentSongIndex()]?.id;
    return Boolean(songId)
      && occupiedCaptures.length > 0
      && occupiedCaptures.every((capture) => capture.songId === songId);
  };

  const requireSongList = (code) => {
    if (!Array.isArray(currentPlan?.songs) || currentPlan.songs.length === 0) {
      throw adapterFailure(
        code,
        'Song navigation requires a valid loaded Set',
        { planLoadStatus: runtimeState.planLoadStatus },
      );
    }
  };

  const navigateSong = async (direction) => {
    if (![-1, 1].includes(direction)) {
      throw adapterFailure('song_navigation.direction', 'Song navigation direction is invalid');
    }
    requireSongList('song_navigation.plan_missing');
    const targetIndex = currentSongIndex() + direction;
    if (targetIndex < 0) {
      throw adapterFailure(
        'song_navigation.first',
        'Already at the first Song; press Start or choose Next Song',
      );
    }
    if (targetIndex >= currentPlan.songs.length) {
      throw adapterFailure(
        'song_navigation.last',
        'Already at the last Song; press Start or choose Previous Song',
      );
    }
    return selectSong(targetIndex, { direction: direction > 0 ? 'next' : 'previous' });
  };

  const selectSong = async (targetIndex, { direction = 'select' } = {}) => {
    requireSongList('song_selection.plan_missing');
    if (!Number.isInteger(targetIndex) || targetIndex < 0 || targetIndex >= currentPlan.songs.length) {
      throw adapterFailure(
        'song_selection.range',
        `Song ${Number.isInteger(targetIndex) ? targetIndex + 1 : '?'} is not in the Set`,
        { index: targetIndex, songs: currentPlan.songs.length },
      );
    }
    const targetSongId = currentPlan.songs[targetIndex].id;
    // S2e: Song navigation keeps the monitor selection, as a Song transition does.
    if (currentPerformance && !['Idle', 'Complete'].includes(currentPerformance.state)) {
      await currentPerformance.stop();
      runtimeState.performance = { status: 'stopped', ...currentPerformance.snapshot() };
    } else {
      const stopped = await liveAdapter.stop();
      if (stopped !== false) {
        throw adapterFailure('transport.stop_readback', 'Song navigation could not stop Live');
      }
    }
    // B3 (maintainer, 2026-09-22): "if Song 1 ends and we are at a Hold, is there a
    // way to get back to a Song 1 restart?" A tap on the Song in the Set List
    // is that way: it clears the Song's takes and lands on its bar 1, so the
    // next press is Start. ⏮/⏭ keep the takes; Restart Song clears its own.
    if (direction === 'select') {
      const cleared = await clearTakesFromSongs([targetSongId]);
      if (cleared.length) {
        publishHudEvent({
          type: 'takesCleared',
          beat: 0,
          songs: [currentPlan.songs[targetIndex].name ?? targetSongId],
          count: cleared.length,
        });
      }
    }
    selectedSongIndex = targetIndex;
    currentPerformance?.dispose?.();
    currentPerformance = null;
    preparedPlanBytes = null;
    preparedAllowsOccupiedCaptureSlots = false;
    await preparePerformance({
      allowOccupiedCaptureSlots: true,
      expectedSongId: targetSongId,
    });
    const preparedSongId = currentPerformance?.snapshot?.().songId;
    const preparedSongIndex = currentPlan?.songs?.findIndex(({ id }) => id === preparedSongId) ?? -1;
    if (preparedSongId !== targetSongId || preparedSongIndex < 0) {
      throw adapterFailure(
        'song_navigation.song_mismatch',
        'Song navigation did not prepare the selected Song',
        { expectedSongId: targetSongId, actualSongId: preparedSongId ?? null },
      );
    }
    selectedSongIndex = preparedSongIndex;
    const songTime = await liveAdapter.setSongTime(0);
    if (songTime !== 0) {
      throw adapterFailure('transport.time_readback', 'Song navigation could not return Live to bar 1');
    }
    runtimeState.performance = { status: 'prepared', ...currentPerformance.snapshot() };
    const song = currentPlan.songs[preparedSongIndex];
    await Max.outlet('performance_song_ready', direction, song.id);
    return {
      selected: true,
      direction,
      songId: song.id,
      songName: song.name,
      songIndex: preparedSongIndex,
      waitingForStart: true,
    };
  };

  const resetSelectedSong = async (songId) => {
    const state = requireEditorReady();
    const selected = currentPlan.songs.find((song) => song.id === songId);
    if (!selected) throw adapterFailure('reset.song_missing', `Song ${songId ?? ''} does not exist`);
    if (
      !currentPerformance
      || currentPerformance.state === 'Complete'
      || preparedPlanBytes !== state.serialized
    ) {
      // A1 (2026-09-22): the prepare is for the editor's Ready, not for the
      // clear. When it refuses - a flagged Asset, a Source not ready - the
      // takes are still cleared, from the plan's own slot banks; the refusal
      // stays on the editor's findings, where it belongs.
      try {
        await preparePerformance({ allowOccupiedCaptureSlots: true, quiet: true });
      } catch (error) {
        if (error?.code === 'preflight.performance_active') throw error;
      }
    }
    if (currentPerformance && currentPerformance.state !== 'Idle') {
      throw adapterFailure('reset.mode', 'Reset Song is allowed only while Idle', {
        mode: currentPerformance.state,
      });
    }
    const preview = state.analysis.mutableSlots.filter((slot) => slot.songId === selected.id);
    const result = await resetSong(
      liveAdapter,
      compileSong(selected, { schemaVersion: 2, rig: currentPlan.rig }),
      await takesSetup(),
    );
    runtimeState.preflight = { status: 'not_run', errors: [] };
    if (currentPerformance) {
      runtimeState.performance = { status: 'prepared', ...currentPerformance.snapshot() };
    }
    return { ...result, mutableSlots: preview };
  };

  // V2 (maintainer, 2026-09-07): Restart Song is the exit from a bad take, and it is
  // deliberately narrower than Reset. Reset returns to the top of the Setlist
  // and deletes every take in it — which on 2026-09-07 was the only way out of
  // `slot.capture_occupied` after a re-record, so redoing one Song meant
  // throwing away the whole show. This clears only the captures the current
  // Song declared, leaves prerecorded Clips and Source preparation alone, and
  // lands on that Song's bar 1 waiting for Start.
  //
  // Unlike Reset Song (`/reset-song`), this is reachable while the set is
  // moving: it stops first, because a take cannot be deleted from a slot that
  // is still playing.
  const restartCurrentSong = () => restartCurrentSongWork();
  const restartCurrentSongWork = async () => {
    requireSongList('song_restart.plan_missing');
    await clearMonitor();
    const index = currentSongIndex();
    const song = currentPlan.songs[index];
    if (!song) {
      throw adapterFailure('song_restart.song_missing', 'Restart Song has no current Song');
    }
    if (currentPerformance && !['Idle', 'Complete'].includes(currentPerformance.state)) {
      await currentPerformance.stop();
      runtimeState.performance = { status: 'stopped', ...currentPerformance.snapshot() };
    } else {
      const stopped = await liveAdapter.stop();
      if (stopped !== false) {
        throw adapterFailure('transport.stop_readback', 'Restart Song could not stop Live');
      }
    }
    // The compiled setup that says which slots belong to this Song lives on the
    // prepared performance, and selectSong disposes it — so clear first.
    if (!currentPerformance?.fixedSetup && !rigBinding?.fixedSetup) {
      await preparePerformance({ allowOccupiedCaptureSlots: true, expectedSongId: song.id });
    }
    const cleared = await resetSong(
      liveAdapter,
      compileSong(song, { schemaVersion: 2, rig: currentPlan.rig }),
      currentPerformance?.fixedSetup ?? rigBinding.fixedSetup,
    );
    // PF3: the fade left the bus at 0; Ready must be audible before Start.
    if (rigBinding) await restoreSongVolume(rigBinding);
    runtimeState.preflight = { status: 'not_run', errors: [] };
    const selected = await selectSong(index, { direction: 'restart' });
    await Max.outlet('performance_song_restart', song.id);
    return {
      ...selected,
      restartedSong: true,
      clearedSongId: song.id,
      cleared: cleared?.deleted ?? [],
    };
  };

  // A7 (2026-09-22): a finding names a track; this puts Live on it, so "the
  // slot" is something the performer can look at rather than hunt for.
  const revealTrackInLive = async (track) => {
    if (typeof track !== 'string' || !track) {
      throw adapterFailure('reveal.track', 'Showing a track in Live requires its name');
    }
    if (typeof liveAdapter.selectTrack !== 'function') {
      throw adapterFailure('reveal.unsupported', 'This bridge cannot select a track');
    }
    const selected = await liveAdapter.selectTrack(track);
    return { track, selected };
  };

  const triggerManualAsset = async (alias) => {
    if (typeof alias !== 'string' || !alias) {
      throw adapterFailure('asset.alias', 'manual asset control requires a non-empty alias');
    }
    const selectedSong = currentPlan?.songs?.[selectedSongIndex];
    const preparedSongId = currentPerformance?.snapshot?.().songId;
    const preparedSong = preparedSongId
      ? currentPlan?.songs?.find(({ id }) => id === preparedSongId)
      : null;
    if (preparedSong && selectedSong && preparedSong.id !== selectedSong.id) {
      throw adapterFailure(
        'asset.song_ambiguous',
        'manual Clip control cannot choose between selected and prepared Songs',
        { selectedSongId: selectedSong.id, preparedSongId: preparedSong.id },
      );
    }
    const song = preparedSong ?? selectedSong;
    if (!song) throw adapterFailure('asset.plan_missing', 'manual asset control requires a loaded song');
    const resolved = resolvePreparedAssetBindings(song.assets, { rig: currentPlan.rig });
    const references = runtimeState.assets.references?.[song.id] ?? {};
    const binding = resolved[alias];
    const reference = references[alias];
    if (!binding || reference?.status !== 'ready' || !reference.track) {
      throw adapterFailure('asset.preflight_required', 'manual Clip requires a ready prepared binding', {
        asset: alias,
      });
    }
    const launcher = new AssetLauncher({
      adapter: {
        fireSlot: (track, slot, options) => requestAdapter({
          method: 'fireSlot',
          args: [track, slot, options],
        }),
        queueStopTrack: (track, slot, options) => requestAdapter({
          method: 'queueStopTrack',
          args: [track, slot, options],
        }),
        getTransport: () => requestAdapter({ method: 'getTransport', args: [] }),
      },
      assets: song.assets,
      bindings: {
        [alias]: {
          ...binding,
          track: reference.track,
          stopSlot: currentPlan.rig.assetStopSlot,
        },
      },
      hud: {
        emit(type, payload, beat) {
          publishHudEvent({ type, ...payload, beat });
        },
      },
    });
    return launcher.fireManual(alias);
  };

  const activeControl = (method, label, ...args) => {
    // F2: Panic is terminal from EVERY state a show can be in — Paused
    // included. Every other stage control still needs a running Song.
    const blockedStates = method === 'panic'
      ? ['Idle', 'Complete']
      : ['Idle', 'Complete', 'Paused'];
    if (!currentPerformance || blockedStates.includes(currentPerformance.state)) {
      throw adapterFailure(
        'control.not_running',
        `${label} is available only while a Song is running`,
        { state: currentPerformance?.state ?? 'Idle' },
      );
    }
    if (typeof currentPerformance[method] !== 'function') {
      throw adapterFailure('control.unavailable', `${label} is unavailable in this performance`);
    }
    if (
      method === 'reRecordLast'
      && !['Running', 'Holding'].includes(currentPerformance.currentEngine?.state)
    ) {
      throw adapterFailure(
        'rerecord.not_running',
        'Re-record needs an active Song and a completed capture; Reset and Start again first',
        { songState: currentPerformance.currentEngine?.state ?? null },
      );
    }
    // 2026-09-19: Panic ends the run; a record the bridge still holds for it
    // is revoked before the lanes are stopped.
    if (method === 'panic') {
      return revokeHeldRecords('Panic').then(() => currentPerformance[method](...args));
    }
    return currentPerformance[method](...args);
  };
  const controller = new ControllerAdapter({
    actions: {
      start: () => runPerformanceOperation('Start', startPerformance),
      toggle: () => runPerformanceOperation('Pause / Resume', togglePauseResume),
      reset: () => runPerformanceOperation('Reset', resetPerformance),
      // V2: the panel and any controller reach Restart Song by the same path
      // the HUD does, so the two can never drift apart.
      restartSong: () => runPerformanceOperation('Restart Song', restartCurrentSong),
      previousSong: () => runPerformanceOperation('Previous Song', () => navigateSong(-1)),
      nextSong: () => runPerformanceOperation('Next Song', () => navigateSong(1)),
      hold: () => activeControl('hold', 'Hold'),
      continue: () => activeControl('continue', 'Continue'),
      skip: () => activeControl('skip', 'Skip'),
      cancelRecording: () => activeControl('cancelRecording', 'Cancel recording'),
      reRecordLast: () => activeControl('reRecordLast', 'Re-record'),
      // F8b: internally panic; presented to the performer as Stop.
      panic: () => (
        !currentPerformance && runtimeState.performance.status === 'error'
          ? runPerformanceOperation('Stop', stopPerformance)
          : activeControl('panic', 'Stop')
      ),
      triggerAsset: (alias) => currentPerformance
        && !['Idle', 'Complete', 'Paused'].includes(currentPerformance.state)
        && typeof currentPerformance.triggerAsset === 'function'
        ? activeControl('triggerAsset', 'Clip trigger', alias)
        : triggerManualAsset(alias),
      manualParamChange: (alias, value) => activeControl(
        'manualParamChange',
        'Manual parameter control',
        alias,
        value,
      ),
      // PF4 / S2e: Push's Sound Check button, mapped onto the monitor rail.
      soundCheck: (enabled) => setSoundCheck(enabled),
      // S2e/S2f: the rail's selection — direct at Ready, through the show
      // while a Song is Running, Paused or Holding.
      monitor: (selection) => setMonitor(selection),
      // Maintainer, 2026-09-25/30: a lane's mute while a Song plays; the Show
      // refuses it at Ready, at Complete and mid-transition.
      laneMute: (source, muted) => {
        if (!currentPerformance || typeof currentPerformance.setLaneMute !== 'function') {
          throw adapterFailure('control.not_running', 'Lane mute is available only while a Song is playing', {
            state: currentPerformance?.state ?? 'Idle',
          });
        }
        return currentPerformance.setLaneMute(source, muted).then((result) => {
          // Every screen sees the lane change now, not at the next heartbeat.
          const beat = Number(runtimeState.transport.values?.[0]);
          hudView = performanceHudState();
          session?.publish({ type: 'hudState', beat: Number.isFinite(beat) ? beat : 0, state: hudView });
          return result;
        });
      },
    },
  });

  const runController = async (command) => {
    const outcome = await controller.dispatch(command);
    runtimeState.controller = {
      status: outcome.performed ? 'performed' : 'declined',
      parameterTargets: planParameterAliases(currentPlan),
      last: outcome,
      observedAtUnixMs: Date.now(),
    };
    session?.publish({ type: 'controller', ...outcome });
    return outcome;
  };

  const requirePerformed = async (command) => {
    const outcome = await runController(command);
    if (outcome.performed) return outcome.result;
    throw adapterFailure(outcome.code, outcome.declineReason, {
      verb: outcome.verb,
      ...(outcome.error ? { cause: outcome.error } : {}),
    });
  };

  // C11 F1: fail the performance over to a clean, visibly stopped,
  // restartable state when the bridge wedges. Never leaves Running behind an
  // error cue and never holds the transport lock.
  let performanceFailing = false;
  const failPerformance = async (cause) => {
    if (performanceFailing || !currentPerformance) return;
    performanceFailing = true;
    try {
      const failed = currentPerformance;
      const failure = serializeError(cause, {
        defaultCode: 'adapter.timeout',
        defaultMessage: 'Live adapter command timed out',
      });
      const { code, message } = failure;
      const beat = failed.lastStateBeat ?? 0;
      try {
        failed.hud.emit('error', {
          ...failure,
          message: `Performance failed to a stopped state: ${message}`,
        }, beat);
        failed.hud.emit('showState', { state: 'Complete', failed: true, stopped: true }, beat);
      } catch {
        // HUD delivery is best-effort during failover.
      }
      failed.dispose?.();
      currentPerformance = null;
      runtimeState.performance = {
        status: 'error',
        stopped: true,
        error: failure,
      };
      runtimeState.preflight = { status: 'not_run', errors: [] };
      // Best-effort transport stop straight at the bridge (short budget,
      // bypassing the open circuit in case Live is still listening). If the
      // bridge is dead the stop is retried when the probe closes the circuit.
      failoverStopPending = true;
      await dispatchAdapterCommand({ method: 'stop', args: [] }, { timeoutMs: 2_000 })
        .then(() => { failoverStopPending = false; })
        .catch(() => startBridgeProbe());
      await Max.outlet('performance_failed', code);
    } finally {
      performanceFailing = false;
    }
  };

  // The slot budget clearRig scans per lane: every prepared scene, never
  // fewer than 32.
  const rigScanSlots = () => {
    const preparedScenes = currentPerformance?.fixedSetup?.plan?.requiredScenes;
    return Math.max(Number.isInteger(preparedScenes) ? preparedScenes : 0, 32);
  };

  // C11 F4: the one reliable "empty the rig" operation, kept on /rig/clear
  // for the editor's Advanced menu (F12a: Reset runs the same hygiene on
  // the performer path). Refused while a Show is running or paused.
  const clearWholeRig = () => clearWholeRigWork();
  const clearWholeRigWork = async () => {
    if (currentPerformance && !['Idle', 'Complete'].includes(currentPerformance.state)) {
      throw adapterFailure(
        'rig_clear.active',
        'Set is active — Stop or Reset first',
        { state: currentPerformance.state },
      );
    }
    const report = await clearRig(liveAdapter, { scanSlots: rigScanSlots() });
    clearPreparedPerformance();
    rigBinding = null;
    return report;
  };

  // T1: an operation tapped inside the open prepare queues behind it instead
  // of refusing as busy — the performer never saw the open start.
  const runPerformanceOperation = (label, operation) => (openPreparePromise
    ? openPreparePromise.then(() => beginPerformanceOperation(label, operation))
    : beginPerformanceOperation(label, operation));

  // E4: every transport operation except the listen toggle itself ends
  // listening first, so a take playing back at Complete cannot survive Start,
  // Restart Song, Restart Set or a Song jump. One choke point, so a control
  // added later cannot forget. A failure to stop never blocks the operation:
  // `print.provision` re-mutes on every show start as the backstop.
  const LISTEN_LABEL = 'Hear take';
  // The operations that end a run: every record the bridge still holds for
  // it is revoked first, so none can fire into what comes next.
  const REVOKING_OPERATIONS = new Set(['Stop', 'Reset', 'Restart', 'Restart Song']);

  const beginPerformanceOperation = (label, operation) => {
    if (performanceOperationPromise) {
      throw adapterFailure(
        'performance.busy',
        `${label} cannot start while another transport operation is running`,
      );
    }
    // `operation` is called with NO arguments, deliberately. Several are
    // passed here by reference — `onPreflight` hands over `preparePerformance`
    // itself — and `.then(operation)` would feed them whatever the previous
    // step resolved to. E4's listen-stop resolves to `null` once a performance
    // exists, and `preparePerformance(options = {})` takes its default only
    // for `undefined`, so the second Preflight of a run died on
    // `options.operation`. Found by the ten-song gate, 2026-09-16.
    const pending = (async () => {
      if (label !== LISTEN_LABEL) {
        await currentPerformance?.stopListeningToLastPrint?.().catch(() => undefined);
      }
      // Take traces: what Live held going into this operation, and what it
      // holds coming out. Never awaited ahead of the operation itself.
      void takeTracer?.snapshot(`before ${label}`);
      if (REVOKING_OPERATIONS.has(label)) await revokeHeldRecords(label);
      try {
        return await operation();
      } finally {
        // Start, Restart Song and navigation all land here.
        traceCurrentSong();
        void takeTracer?.snapshot(`after ${label}`);
      }
    })();
    performanceOperationPromise = pending;
    void pending.finally(() => {
      if (performanceOperationPromise === pending) performanceOperationPromise = null;
    }).catch((error) => {
      if (['adapter.timeout', 'adapter.unhealthy'].includes(error?.code)) {
        void failPerformance(error);
      }
    });
    return pending;
  };

  // T1: prepare on open. Fires once per arm, only for a plan that loaded valid
  // or migrated (never a starter), a ready bridge, a running transport clock
  // (getTransport refuses before the first plugsync tick), nothing prepared
  // and Live stopped — a Set opened mid-playback is left alone. Plan, bridge
  // and clock arrive in any order; whichever comes last fires it. Lenient, because a Set
  // saved with takes must not open on "Reset, then Start"; Restart Set stays
  // the only thing that clears takes. It never toasts: a failure goes back to
  // Idle, the editor's setup panel shows why, and the Max window logs it.
  const maybePrepareOnOpen = () => {
    if (!openPrepareArmed || openPreparePromise) return openPreparePromise;
    if (!['valid', 'migrated'].includes(runtimeState.planLoadStatus)) return null;
    if (runtimeState.planStatus !== 'ready' || !currentPlan) return null;
    if (runtimeState.adapter.status !== 'ready') return null;
    if (runtimeState.transport.status !== 'ready') return null;
    if (currentPerformance || rigBinding || performanceOperationPromise) return null;
    openPrepareArmed = false;
    const pending = (async () => {
      try {
        const transport = await liveAdapter.getTransport();
        if (transport?.isPlaying !== false) return { prepared: false, reason: 'transport_playing' };
        await beginPerformanceOperation('Prepare on open', () => preparePerformance({
          allowOccupiedCaptureSlots: true,
          operation: 'open',
          quiet: true,
        }));
        publishHudEvent({ type: 'preflight', beat: 0, status: 'prepared' });
        return { prepared: true };
      } catch (error) {
        const failure = serializeError(error, {
          defaultCode: 'preflight.performance',
          defaultMessage: 'Performance preflight failed',
        });
        runtimeState.preflight = { status: 'failed', errors: [failure] };
        runtimeState.performance = { status: 'idle' };
        Max.post(`Arranger: prepare on open failed — ${failure.code}: ${failure.message}`);
        publishHudEvent({ type: 'preflight', beat: 0, status: 'not_run' });
        return { prepared: false, error: failure };
      }
    })();
    openPreparePromise = pending;
    void pending.finally(() => {
      if (openPreparePromise === pending) openPreparePromise = null;
    });
    return pending;
  };

  // KL (maintainer at the rig, 2026-09-23: "not detecting my assets"): a plan that
  // loaded invalid cannot be prepared, but the rig can still be read — the
  // Source inputs and the Asset clips are Live's, not the plan's. Once per
  // load, when the bridge and the transport are ready, the same scan the
  // editor's Preflight runs; the palette and the banks fill while the
  // performer fixes the plan.
  let openScanArmed = false;
  const maybeScanOnOpen = () => {
    if (!openScanArmed) return null;
    if (!['valid', 'migrated'].includes(runtimeState.planLoadStatus)) return null;
    if (runtimeState.planStatus !== 'invalid' || !currentPlan) return null;
    if (runtimeState.adapter.status !== 'ready') return null;
    if (runtimeState.transport.status !== 'ready') return null;
    openScanArmed = false;
    return refreshPreparedBanksForEditor({ reason: 'open' }).catch((error) => {
      Max.post(`Arranger: the scan on open failed: ${error?.message ?? error}`);
    });
  };

  const stop = async () => {
    try {
      clearTimeout(starterFallback);
      if (hudHeartbeatTimer) clearInterval(hudHeartbeatTimer);
      hudHeartbeatTimer = null;
      if (runtimeState.planLoadStatus === 'unresolved') {
        runtimeState.planLoadStatus = 'shutdown';
      }
      currentPerformance?.dispose?.();
      currentPerformance = null;
      runtimeState.performance = { status: 'idle' };
      rejectAdapterRequests('adapter.stopped', 'Arranger runtime stopped');
      rejectPlanBlobReadbacks(adapterFailure('plan_blob.stopped', 'Arranger runtime stopped'));
      if (!session) {
        await removeSessionHandoff(handoffFile);
        return;
      }
      const closing = session;
      session = undefined;
      await closing.close();
      await removeSessionHandoff(handoffFile);
      // PF7: close the transport gate before the script goes away.
      await Max.outlet('runtime_ready', 0);
      await Max.outlet('server_stopped', closing.build);
    } finally {
      // CY5 (2026-09-22, review round 1): stop() also runs standalone —
      // tests and some callers invoke it directly, never through
      // shutdown() — so it must flush its own journal rather than lean on
      // a wrapping shutdown() that may not exist for this call.
      await journal?.flush();
    }
  };

  const shutdown = async () => {
    // CY5 (2026-09-22): the journal's queue is only guaranteed onto disk by
    // an awaited flush; without this the last macrotask drain can lose to
    // process exit and the session's tail goes missing.
    // CY final review, 2026-09-22: flush() is unbounded while records
    // arrive; a saturated disk must not stall the guarded quit.
    if (journal) await bounded(journal.flush(), SHUTDOWN_FLUSH_TIMEOUT_MS);
    takeTracer?.dispose();
    if (shuttingDown) return;
    shuttingDown = true;
    await Max.outlet('shutdown_bridge');
    await delay(250);
    await stop();
    // CY5 (review round 1): everything journaled during stop() — the
    // rejected adapter requests, session.close(), any stall-meter lines —
    // sat only in the async queue and raced stop_node_script plus process
    // death. stop() now flushes itself (see above), but flush again here
    // (a no-op once the queue is already empty) and then dispose() as the
    // last synchronous safety net: Decision 7's "appendFileSync survives
    // only in the shutdown flush" is unmet unless the shutdown path is the
    // one place that actually calls it.
    // CY final review, 2026-09-22: flush() is unbounded while records
    // arrive; a saturated disk must not stall the guarded quit.
    if (journal) await bounded(journal.flush(), SHUTDOWN_FLUSH_TIMEOUT_MS);
    journal?.dispose();
    await Max.outlet('stop_node_script');
  };

  const start = async () => {
    if (session) return;
    // F7c: a device reload replaces this process and mints a fresh token,
    // stranding the HUD's HttpOnly cookie. Read the previous handoff BEFORE
    // it is overwritten so the stale cookie is briefly accepted and rotated.
    const predecessorToken = await readPredecessorSessionToken(handoffFile);
    try {
      session = await startLoopbackServer({
        port: serverPort,
        predecessorToken,
        logger: (message) => Max.post(`Arranger: ${message}`),
        getState: () => ({
          ...runtimeState,
          // PF1: the bridge's own counters ride along with the adapter status.
          adapter: { ...runtimeState.adapter, diagnostics: { ...adapterDiagnostics } },
          // F12f: the set list — every set, its songs' names, tempos, and
          // follow actions, and which set is active.
          setList: setListFor(currentLibrary),
          hud: performanceHudState(),
          performance: currentPerformance
            ? {
                status: performanceStatus(),
                ...currentPerformance.snapshot(),
              }
            : runtimeState.performance,
        }),
        getPlan: () => currentPlan,
        onPlanSet: (plan) => setPlan(plan),
        getEditorState: editorState,
        onPlanNew: async () => {
          await setPlan(createStarterShow());
          return editorState();
        },
        onEditorCommand: (command) => applyEditorChange(() => editor.execute(command, {
          automationTargets: runtimeState.automationTargets,
        })),
        onEditorUndo: () => applyEditorChange(() => editor.undo()),
        onEditorRedo: () => applyEditorChange(() => editor.redo()),
        onPlanExport: () => editorState().serialized,
        onBankRefresh: refreshPreparedBanksForEditor,
        onAssetRefresh: refreshPreparedAssets,
        onPreflight: () => runPerformanceOperation('Preflight', preparePerformance),
        onResetSong: resetSelectedSong,
        onRevealTrack: revealTrackInLive,
        onRigClear: clearWholeRig,
        onPerformanceStart: () => runPerformanceOperation('Start', startPerformance),
        onPerformanceToggle: () => runPerformanceOperation('Pause / Resume', togglePauseResume),
        onPerformanceReset: () => runPerformanceOperation('Reset', resetPerformance),
        onPerformanceNextSong: () => runPerformanceOperation(
          'Next Song',
          () => navigateSong(1),
        ),
        onPerformancePreviousSong: () => runPerformanceOperation(
          'Previous Song',
          () => navigateSong(-1),
        ),
        onPerformanceSelectSong: (index) => runPerformanceOperation(
          'Select Song',
          () => selectSong(index),
        ),
        onPerformanceStop: () => runPerformanceOperation('Stop', stopPerformance),
        onPerformanceRestart: () => runPerformanceOperation('Restart', restartPerformance),
        onPerformanceRestartSong: () => runPerformanceOperation('Restart Song', restartCurrentSong),
        // E4 (maintainer at the rig, 2026-09-15): one control at Complete that plays
        // the take back instead of destroying it. A toggle, because the only
        // other way to stop it would be a control that clears the takes.
        onPerformanceListen: () => runPerformanceOperation(LISTEN_LABEL, async () => {
          if (!currentPerformance) {
            throw adapterFailure(
              'control.not_running',
              'Hearing the take again needs a Song that has finished',
              { state: 'Idle' },
            );
          }
          return currentPerformance.snapshot().listeningToPrint
            ? currentPerformance.stopListeningToLastPrint()
            : currentPerformance.listenToLastPrint();
        }),
        onControl: (control, body) => requirePerformed({
          verb: control,
          ...(control === 'asset' ? { alias: body?.alias } : {}),
          ...(control === 'param' ? { alias: body?.alias, value: body?.value } : {}),
          ...(control === 'monitor' ? { midi: body?.midi, audio: body?.audio } : {}),
          ...(control === 'laneMute' ? { source: body?.source, muted: body?.muted } : {}),
        }),
        onShutdown: shutdown,
        extraRequest: installedExtraRequest,
      });
    } catch (error) {
      if (error?.code === 'EADDRINUSE') {
        await Max.outlet('server_error', 'port_collision', serverPort);
        throw new Error(`BLOCKED: Arranger port ${serverPort} is already in use`);
      }
      throw error;
    }
    // C11 diagnostics: journal every published HUD frame (bounded JSONL,
    // never the session token) so `tools/stream-diff.mjs` can examine a
    // session offline when things are off. Journal failures warn once and
    // disable themselves; they never reach the publish path.
    journal = createHudJournal({
      directory: journalDirectory ?? defaultJournalDirectory(),
      warn: (message) => Max.post(`Arranger: ${message}`),
    });
    const sessionPublish = session.publish;
    // Take traces (2026-09-19): a hudState frame rode every published event
    // into the journal, 5.5 KB each, a file every four minutes. Clients still
    // get every frame; the journal keeps one per heartbeat.
    let lastJournaledHudStateMs = 0;
    session.publish = (event) => {
      if (event?.type === 'hudState') {
        const nowMs = Date.now();
        if (nowMs - lastJournaledHudStateMs >= hudHeartbeatMs) {
          lastJournaledHudStateMs = nowMs;
          journal.record(event);
        }
      } else {
        journal.record(event);
      }
      return sessionPublish(event);
    };
    // Rig walk 2026-09-18: slow bridge calls and transport-tick gaps go to
    // the same journal (device/src/stall-meter.mjs), never to the HUD.
    stallMeter = createStallMeter({ record: (event) => journal.record(event) });
    // CY1 review (decision 8): the tracer always journals bridge calls, so
    // the cycles meter reads production; the traces switch gates only its
    // reads of Live.
    takeTracer = createTakeTracer({
      record: (event) => journal.record(event),
      laneReads: takeTraces,
      adapter: liveAdapter,
      lanes: traceCaptureLanes,
      sourceTrack: traceSourceTrack,
      downstreamTracks: () => [currentPlan?.rig?.songBus?.trackAlias, 'Master'].filter(Boolean),
      barBeats: () => {
        const song = currentPlan?.songs?.[tracedSongIndex];
        const num = Number(song?.timeSig?.num) || 4;
        const den = Number(song?.timeSig?.den) || 4;
        return num * 4 / den;
      },
      currentBeat,
    });
    if (takeTraces) Max.post('Arranger: take traces on (laneState, gateMeter in the HUD journal)');
    startHudHeartbeat();
    await writeSessionHandoff(handoffFile, {
      schemaVersion: 1,
      build: session.build,
      host: session.host,
      origin: session.origin,
      port: session.port,
      token: session.token,
      processId: process.pid,
      shellBuild: SHELL_BUILD,
    });
    await Max.outlet('server_ready', session.build, session.port);
    // PF7: opens the patcher's transport gate. Until now every plugsync~ tick
    // reached node.script before it could take one and printed "not ready".
    await Max.outlet('runtime_ready', 1);
    // S2g: the rail starts at Off; the Push menu is told so.
    await reflectMonitorMenu();
  };

  Max.addHandler('start_arranger', start);
  Max.addHandler('stop_arranger', stop);
  Max.addHandler('open_editor', async () => {
    if (!session?.editorBootstrapUrl) {
      return Max.outlet('server_error', 'editor_unavailable');
    }
    try {
      if (await reuseEditorTab?.(session.editorBootstrapUrl)) return undefined;
    } catch (error) {
      Max.post(`Arranger: editor tab not reused — ${error?.message ?? error}`);
    }
    return Max.outlet('open_editor_url', session.editorBootstrapUrl);
  });
  Max.addHandler('bridge_ready', (...values) => {
    runtimeState.bridge = { status: 'ready', values };
    runtimeState.adapter = { status: 'ready' };
    session?.publish({ type: 'bridge', status: 'ready', values });
    void maybePrepareOnOpen();
    void maybeScanOnOpen();
  });
  Max.addHandler('bridge_error', (...values) => {
    runtimeState.bridge = { status: 'error', values };
    runtimeState.adapter = { status: 'error' };
    rejectAdapterRequests('bridge.error', 'Live adapter bridge reported an error');
    session?.publish({ type: 'bridge', status: 'error' });
  });
  Max.addHandler('bridge_stopped', (...values) => {
    runtimeState.bridge = { status: 'stopped', values };
    runtimeState.adapter = { status: 'stopped' };
    rejectAdapterRequests('bridge.stopped', 'Live adapter bridge stopped');
    // P7: ready and error were published and stopped was not, so the one state
    // a performer reaches by quitting the device left every open editor green.
    session?.publish({ type: 'bridge', status: 'stopped' });
  });
  Max.addHandler('adapter_result', (requestIdValue, encoded) => {
    const requestId = String(requestIdValue);
    const pending = adapterRequests.get(requestId);
    if (!pending) return;
    clearTimeout(pending.timeout);
    adapterRequests.delete(requestId);
    const response = String(encoded);
    try {
      const envelope = JSON.parse(decodeURIComponent(response));
      meterAdapterCall(pending, Boolean(envelope.ok));
      traceAdapterCall(pending, Boolean(envelope.ok), envelope.ok ? null : envelope.error?.code ?? 'adapter.failed');
      if (!envelope.ok) {
        pending.reject(adapterFailure(
          envelope.error?.code ?? 'adapter.failed',
          envelope.error?.message ?? 'Live adapter command failed',
          envelope.error?.details ?? {},
        ));
        return;
      }
      const result = enrichAdapterResult(pending.command, envelope.result);
      runtimeState.adapter = {
        status: 'ready',
        lastMethod: pending.command.method,
        observedAtUnixMs: Date.now(),
      };
      if (pending.command.method === 'setTempo') pendingTransportDiscontinuity = 'bpm';
      if (pending.command.method === 'setSongTime') {
        pendingTransportDiscontinuity = Number(pending.command.args?.[0]) === 0
          ? 'rewind'
          : 'jump';
      }
      pending.resolve(result);
    } catch (error) {
      pending.reject(error?.code ? error : adapterFailure(
        'adapter.response',
        'Live adapter bridge returned an invalid response',
        {
          method: pending.command.method,
          responseLength: response.length,
          cause: error?.message ?? String(error),
          // V1b: a decode failure at the Max message ceiling is a truncated
          // response, not a malformed one. Saying "URI malformed" sent the
          // 2026-09-06 gate failure looking for an encoding bug.
          ...(response.length >= 32_767 ? { likelyTruncated: true } : {}),
        },
      ));
    }
  });
  Max.addHandler('asset_inventory_changed', (encoded) => {
    try {
      const event = JSON.parse(decodeURIComponent(String(encoded)));
      if (
        typeof event?.track !== 'string'
        || !Number.isInteger(event?.slot)
        || !['occupancy', 'name'].includes(event?.kind)
      ) return;
      recordObservedAssetChange(event);
      publishHudEvent({ type: 'assetInventoryChanged', ...event });
    } catch {}
  });
  Max.addHandler('transport_tick', (beatValue, observedAtUnixMsValue) => {
    const beat = Number(beatValue);
    const observedAtUnixMs = Number(observedAtUnixMsValue);
    if (!Number.isFinite(beat) || !Number.isFinite(observedAtUnixMs)) return;
    const receivedAtUnixMs = Date.now();
    const firstTick = runtimeState.transport.status !== 'ready';
    stallMeter?.tick({ beat, atMs: receivedAtUnixMs });
    takeTracer?.tick(beat);
    runtimeState.transport = {
      status: 'ready',
      values: [beat],
      observedAtUnixMs,
      receivedAtUnixMs,
    };
    recordPlugsync({ totalPpq: beat });
    liveAdapter.emitTransportTick(beat);
    session?.publishTransient({
      type: 'transportClock',
      beat,
      observedAtUnixMs,
      receivedAtUnixMs,
      ...(pendingTransportDiscontinuity
        ? { discontinuity: pendingTransportDiscontinuity }
        : {}),
    });
    pendingTransportDiscontinuity = null;
    if (firstTick) {
      void maybePrepareOnOpen();
      void maybeScanOnOpen();
    }
  });
  Max.addHandler('transport_bar', (value) => {
    recordPlugsync({ bar: Number(value) });
  });
  Max.addHandler('transport_beat', (value) => {
    recordPlugsync({ beat: Number(value) });
  });
  Max.addHandler('transport_fraction', (value) => {
    recordPlugsync({ beatFraction: Number(value) });
  });
  Max.addHandler('transport_signature', (num, den) => {
    recordPlugsync({ signature: { num: Number(num), den: Number(den) } });
  });
  Max.addHandler('transport_flags', (value) => {
    recordPlugsync({ validityFlags: Number(value) });
  });
  Max.addHandler('plan_blob', (...bytes) => {
    const starterWasInstalled = starterInstalled;
    planBlobObserved = true;
    clearTimeout(starterFallback);
    const observedBytes = bytes.map((value) => Number(value));
    if (acknowledgePlanBlobReadback(observedBytes)) return;
    runtimeState.planBlob = observedBytes;
    if (
      runtimeState.planBlob.length === 0
      || (runtimeState.planBlob.length === 1 && runtimeState.planBlob[0] === 0)
    ) {
      installStarterPlan({ persist: true, loadStatus: 'blank' });
      return;
    }
    const restored = decodePlanBlob(runtimeState.planBlob);
    // F12f: a saved schema-1/2 Show migrates to a one-set library and the
    // Blob is rewritten as schema 3.
    const migration = restored && migratePlan(restored);
    if (migration?.ok) {
      currentLibrary = migration.plan;
      currentPlan = resolveActiveSet(migration.plan);
      runtimeState.planStatus = 'ready';
      runtimeState.planLoadStatus = migration.migrated ? 'migrated' : 'valid';
      runtimeState.planLoadError = null;
      runtimeState.controller.parameterTargets = planParameterAliases(currentPlan);
      editor.replace(currentLibrary);
      clearPreparedPerformance();
      starterInstalled = false;
      if (migration.migrated || starterWasInstalled) {
        const migratedBytes = encodePlanBlob(currentLibrary);
        runtimeState.planBlob = migratedBytes;
        void writePlanBlob(migratedBytes).catch(() => {});
      }
      void maybePrepareOnOpen();
    } else if (migration?.document && !migration.issues.some(isStructuralIssue)) {
      // KL (maintainer at the rig, 2026-09-23): a saved plan that only breaks a
      // content rule (a PLAY in degrees whose key was taken away) loads as
      // the editor left it, its errors in the validation panel and Perform
      // held until they are fixed. Refusing the Set for it hid the plan
      // behind "made before Series 3" and a button that would replace it.
      currentLibrary = migration.document;
      currentPlan = resolveActiveSet(migration.document);
      runtimeState.planStatus = 'invalid';
      runtimeState.planLoadStatus = migration.migrated ? 'migrated' : 'valid';
      runtimeState.planLoadError = null;
      runtimeState.controller.parameterTargets = planParameterAliases(currentPlan);
      editor.replace(currentLibrary);
      clearPreparedPerformance();
      starterInstalled = false;
      openScanArmed = true;
      session?.publish({ type: 'planLoadedInvalid', issues: migration.issues.map(({ code, path }) => ({ code, path })) });
      void maybeScanOnOpen();
    } else {
      currentLibrary = null;
      currentPlan = null;
      runtimeState.planStatus = 'invalid';
      runtimeState.planLoadStatus = 'invalid';
      runtimeState.planLoadError = {
        code: 'plan_blob.invalid',
        message: 'The saved Set Blob is invalid and was not replaced',
        issues: planLoadIssues(restored, migration),
      };
      runtimeState.controller.parameterTargets = [];
      selectedSongIndex = 0;
      starterInstalled = false;
      editor.replace(null);
      clearPreparedPerformance();
    }
  });
  Max.addHandler('preflight_result', (encoded) => {
    try {
      const result = JSON.parse(decodeURIComponent(String(encoded)));
      runtimeState.preflight = result?.ok
        ? { status: 'passed', errors: [] }
        : { status: 'failed', errors: result?.errors ?? [] };
    } catch {
      runtimeState.preflight = {
        status: 'failed',
        errors: [{ code: 'preflight.response', message: 'Preflight result was invalid' }],
      };
    }
  });
  Max.addHandler('controller', (verb) => {
    // PF4 / PF7: a Push button press toggles the sound check. S2e: any rail
    // selection counts as on, so the press turns everything off.
    if (String(verb) === 'soundcheck') {
      return runController({ verb: 'soundcheck', enabled: !monitorSelected() });
    }
    return runController({ verb: String(verb) });
  });
  Max.addHandler('controller_asset', (alias) => {
    return runController({ verb: 'asset', alias: String(alias) });
  });
  // S2g: the Push Monitor menu. Index 0 is Off, k the k-th MIDI Source of the
  // Set in profile order; the audio column rides along unchanged. An echo of
  // the current index (Max's `set` does not output, but a stale turn can
  // still arrive) is a no-op, and every outcome reflects the real index back.
  Max.addHandler('controller_monitor', async (index) => {
    const command = controllerMonitorCommand(currentPlan, index, monitor.audio);
    if (!command) {
      await reflectMonitorMenu();
      return {
        performed: false,
        verb: 'monitor',
        code: 'controller.monitor_menu_index',
        declineReason: `Monitor menu index ${index} names no MIDI Source of this Set`,
      };
    }
    if (command.midi === monitor.midi) {
      await reflectMonitorMenu();
      return {
        performed: true,
        verb: 'monitor',
        unchanged: true,
        result: { midi: monitor.midi, audio: [...monitor.audio], tracks: [...monitor.tracks] },
      };
    }
    const outcome = await runController(command);
    // A performed selection has already reflected itself from applyMonitorSelection.
    if (!outcome.performed) await reflectMonitorMenu();
    return outcome;
  });

  if (installSignalHandlers) {
    process.once('SIGTERM', () => void shutdown());
    process.once('SIGINT', () => void shutdown());
  }
  await start();
  starterFallback = setTimeout(() => {
    if (!planBlobObserved && !starterInstalled && !shuttingDown) {
      installStarterPlan({ persist: false, loadStatus: 'unresolved' });
    }
  }, starterFallbackMs);
  return { requestAdapter, shutdown, start, stop };
}
