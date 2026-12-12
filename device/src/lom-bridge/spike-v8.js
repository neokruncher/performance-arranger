'use strict';

const BUILD = 's10-v8-bridge-1';
const SHOW_PRINT_TRACK = 'ARR-Print';
const QUANTIZATION = Object.freeze({ bar: 4, beat: 7 });
const MONITORING = Object.freeze({ in: 0, auto: 1, off: 2 });
const MONITORING_NAME = Object.freeze({ 0: 'in', 1: 'auto', 2: 'off' });
const EPSILON = 1e-7;
const TEMPO_EPSILON = 1e-5;
const READBACK_POLL_MS = 10;
// Launch read-back inspects a full slot plus track fired/playing state. A 10 ms
// loop can monopolize Live's low-priority Max thread while a recording remains
// queued, delaying unrelated successor commands past their target boundary.
// The immediate post-fire sample preserves brief witnesses; later samples use
// the already-proven non-perturbing 100 ms cadence.
const TRIGGER_READBACK_POLL_MS = 100;
const POST_BOUNDARY_TRIGGER_READBACK_MS = 50;
const READBACK_TIMEOUT_MS = 1_000;
const TRIGGER_READBACK_TIMEOUT_MS = 5_000;
const STOP_READBACK_TIMEOUT_MS = 5_000;
// Series CY3: the Set-wide stop's first re-read, before the 100 ms cadence.
const STOP_FIRST_REREAD_MS = 20;
// PFR: how long a Live count-in may hold the play read-back (four bars at 60 BPM).
const COUNT_IN_READBACK_TIMEOUT_MS = 16_000;
// witnessSlotStop long-polls inside the bridge until Live reports the slot
// stopped; a bar is 2s at 120 BPM, so the default covers a bar at 48 BPM.
const STOP_WITNESS_TIMEOUT_MS = 5_000;
const STOP_WITNESS_TIMEOUT_MAX_MS = 10_000;
const DEFERRED_BAR_LAUNCH_CLEARANCE_MS = 150;
let songApi;
let provisionTrackCache;
let assetObserverProbe;
let assetInventoryObservers = [];
let stopWitnesses = [];
// PF1 diagnostics. `liveObjectsHeld` is every LiveAPI object created through
// createLiveApi and not yet released — the number hypothesis (b) in
// the maintainer's private notes ("2026-09-08-perform-series") rests on. `adapterCalls`
// is every adapter_command this bridge has served, refused ones included.
let liveObjectsHeld = 0;
// PF2 diagnosis (2026-09-09): Max charges for every object ever created,
// released or not - the second 2000 create-and-release calls cost twice the
// first while reads and edits stayed flat - so the count that predicts the
// slowdown is objects CREATED, not held.
let liveObjectsCreated = 0;
let adapterCalls = 0;
// One fixed trivial read, repeated so a 1 ms clock still resolves it: the
// same tempo read the probe performs at bridge_ready.
const TEMPO_READ_SAMPLES = 25;
const nowMs = typeof performance === 'object' && performance && typeof performance.now === 'function'
  ? () => performance.now()
  : () => Date.now();

// PFR housekeeping (2026-09-09): once the device is gone, nothing here may
// touch Live or the outlet again. Two Live crashes today came from bridge
// work still in flight when the harness deleted the device's track: a
// read-back loop woke, found its cached objects freed, and Live fell over in
// v8's microtask checkpoint (Live-2026-09-09-093310.ips, -100444.ips).
// Max tells a js object it is being freed through notifydeleted; a LiveAPI
// that cannot be created for live_set is the same news arriving late.
let patcherGone = false;
function markPatcherGone() {
  if (patcherGone) return;
  patcherGone = true;
  nodeReady = false;
  liveCache.clear();
  songApi = undefined;
  cachedTrackCount = null;
}

function report(kind, ...values) {
  if (patcherGone) return;
  outlet(0, kind, ...values);
}

this.notifydeleted = function notifydeleted() {
  markPatcherGone();
};

// S10: plugsync's beat and this source timestamp are captured together on the
// Max/V8 side. Node must preserve the timestamp; stamping after this outlet
// would hide the Max-to-Node leg that the display clock compensates for.
// PF7: plugsync~ starts on device load, long before node.script can take a
// message, and every tick relayed then printed "not ready" in the Max console.
// The runtime probes this bridge once it is up; ticks are held until then and
// dropped again after shutdown.
let nodeReady = false;
this.transport_clock = function (beat) {
  if (!nodeReady) return;
  report('transport_tick', Number(beat), Date.now());
};

function failure(code, message, details) {
  const error = new Error(message);
  error.code = code;
  error.details = details || {};
  return error;
}

// PF2 (the maintainer's ruling, 2026-09-09): reuse Live API objects per path. The
// churn boot showed Max charging for every object ever created, released or
// not — the second 2000 create-and-release calls cost 2.2× the first while
// reads and edits stayed flat — and a Reset created hundreds. Objects made
// through live() are kept by path and reused while they are still valid and
// still point at that path; the whole track subtree is dropped when the track
// count changes or a track is created or deleted. Observer objects (callbacks)
// are never cached. release() leaves a cached object alone; shutdown frees
// them all.
const liveCache = new Map();
const cachedApis = new WeakSet();
let cachedTrackCount = null;
let liveCacheHits = 0;

function forceRelease(api) {
  if (!api) return;
  if (api.id !== 0 && api.id !== '0') liveObjectsHeld = Math.max(0, liveObjectsHeld - 1);
  api.id = 0;
}

function invalidateLiveCache({ all = false } = {}) {
  for (const [path, api] of [...liveCache.entries()]) {
    if (!all && !path.startsWith('live_set tracks')) continue;
    liveCache.delete(path);
    forceRelease(api);
  }
}

function release(api) {
  if (!api) return;
  // A cached object lives on for the next call at its path.
  if (cachedApis.has(api)) return;
  // Only a live object is counted, so only a live object is uncounted: an
  // invalid-path object was never valid and a second release is a no-op.
  forceRelease(api);
}

// Every LiveAPI object the bridge makes comes through here so the held count
// is exact; a `new LiveAPI` anywhere else is an accounting hole.
function createLiveApi(callback, path) {
  const api = new LiveAPI(callback, path);
  liveObjectsCreated += 1;
  if (api.valid) liveObjectsHeld += 1;
  return api;
}

function live(path) {
  if (patcherGone) throw failure('bridge.gone', 'the Arranger device is gone', { path });
  const cached = liveCache.get(path);
  if (cached) {
    // Still the same object at the same place: a track that Live moved reads
    // back with its new path and must not stand in for the old one.
    if (cached.valid && cached.id !== 0 && cached.id !== '0' && cached.unquotedpath === path) {
      liveCacheHits += 1;
      return cached;
    }
    liveCache.delete(path);
    forceRelease(cached);
  }
  const api = createLiveApi(() => {}, path);
  if (!api.valid) {
    release(api);
    // An invalid path, or no patcher left to ask: tell them apart once.
    if (path !== 'live_set') {
      const probe = new LiveAPI(() => {}, 'live_set');
      if (!probe || !probe.valid) {
        markPatcherGone();
        throw failure('bridge.gone', 'the Arranger device is gone', { path });
      }
      probe.id = 0;
    } else {
      markPatcherGone();
      throw failure('bridge.gone', 'the Arranger device is gone', { path });
    }
    throw failure('lom.invalid_path', `Live API path is invalid: ${path}`, { path });
  }
  liveCache.set(path, api);
  cachedApis.add(api);
  return api;
}

function observerPayload(values) {
  const list = Array.isArray(values) ? values : [values];
  return list.map((value) => (
    value === undefined || value === null ? '' : String(value)
  ));
}

function releaseObserved(api) {
  if (!api) return;
  try {
    api.property = '';
  } catch {}
  release(api);
}

function stopAssetObserverProbe() {
  if (!assetObserverProbe) return { active: false, events: [] };
  releaseObserved(assetObserverProbe.nameApi);
  releaseObserved(assetObserverProbe.slotApi);
  const result = {
    active: false,
    track: assetObserverProbe.track,
    slot: assetObserverProbe.slot,
    events: assetObserverProbe.events.slice(),
  };
  assetObserverProbe = undefined;
  return result;
}

function appendAssetObserverEvent(kind, values) {
  if (!assetObserverProbe) return;
  assetObserverProbe.events.push({
    kind,
    values: observerPayload(values),
    observedAtUnixMs: Date.now(),
  });
  if (assetObserverProbe.events.length > 128) assetObserverProbe.events.shift();
}

function bindAssetNameProbe() {
  if (!assetObserverProbe) return false;
  releaseObserved(assetObserverProbe.nameApi);
  assetObserverProbe.nameApi = undefined;
  const state = getSlot(assetObserverProbe.track, assetObserverProbe.slot);
  if (!state.hasClip) return false;
  const track = resolveTrack(assetObserverProbe.track);
  const nameApi = createLiveApi((values) => appendAssetObserverEvent('name', values), (
    `${slotPath(track.index, assetObserverProbe.slot)} clip`
  ));
  if (!nameApi.valid) {
    release(nameApi);
    return false;
  }
  nameApi.property = 'name';
  assetObserverProbe.nameApi = nameApi;
  return true;
}

function deferAssetNameProbeRebind() {
  let task;
  task = new Task(() => {
    task.freepeer();
    if (assetObserverProbe) bindAssetNameProbe();
  });
  task.schedule(0);
}

function startAssetObserverProbe(trackName, slot) {
  requireArrangerName(trackName);
  assertSlotIndex(slot);
  stopAssetObserverProbe();
  const track = resolveTrack(trackName);
  const probe = { track: trackName, slot, events: [], slotApi: undefined, nameApi: undefined };
  assetObserverProbe = probe;
  const slotApi = createLiveApi((values) => {
    appendAssetObserverEvent('occupancy', values);
    deferAssetNameProbeRebind();
  }, slotPath(track.index, slot));
  if (!slotApi.valid) {
    stopAssetObserverProbe();
    throw failure('asset_observer.invalid_path', 'Asset slot observer path is invalid', {
      track: trackName,
      slot,
    });
  }
  slotApi.property = 'has_clip';
  probe.slotApi = slotApi;
  bindAssetNameProbe();
  return {
    active: true,
    track: trackName,
    slot,
    occupancyProperty: 'has_clip',
    nameProperty: 'name',
    initial: getSlot(trackName, slot),
  };
}

function getAssetObserverProbe() {
  if (!assetObserverProbe) return { active: false, events: [] };
  return {
    active: true,
    track: assetObserverProbe.track,
    slot: assetObserverProbe.slot,
    events: assetObserverProbe.events.slice(),
    state: getSlot(assetObserverProbe.track, assetObserverProbe.slot),
  };
}

function stopAssetInventoryObservation() {
  for (const observer of assetInventoryObservers) {
    releaseObserved(observer.nameApi);
    releaseObserved(observer.slotApi);
  }
  const stopped = assetInventoryObservers.length;
  assetInventoryObservers = [];
  return { active: false, stopped };
}

function reportAssetInventoryChange(observer, kind, values) {
  const event = encodeURIComponent(JSON.stringify({
    track: observer.track,
    slot: observer.slot,
    kind,
    values: observerPayload(values),
    observedAtUnixMs: Date.now(),
  }));
  report('asset_inventory_changed', event);
}

function bindAssetInventoryNameObserver(observer) {
  releaseObserved(observer.nameApi);
  observer.nameApi = undefined;
  if (!assetInventoryObservers.includes(observer)) return false;
  const state = getSlot(observer.track, observer.slot);
  if (!state.hasClip) return false;
  const track = resolveTrack(observer.track);
  const nameApi = createLiveApi((values) => {
    reportAssetInventoryChange(observer, 'name', values);
  }, `${slotPath(track.index, observer.slot)} clip`);
  if (!nameApi.valid) {
    release(nameApi);
    return false;
  }
  nameApi.property = 'name';
  observer.nameApi = nameApi;
  return true;
}

function deferAssetInventoryNameRebind(observer) {
  let task;
  task = new Task(() => {
    task.freepeer();
    if (assetInventoryObservers.includes(observer)) bindAssetInventoryNameObserver(observer);
  });
  task.schedule(0);
}

function startAssetInventoryObservation(requests) {
  if (!Array.isArray(requests) || requests.length < 1 || requests.length > 64) {
    throw failure(
      'asset_observer.requests',
      'Asset observation requires between 1 and 64 bounded slot requests',
    );
  }
  stopAssetInventoryObservation();
  const keys = [];
  try {
    for (const request of requests) {
      if (!request || typeof request !== 'object') {
        throw failure('asset_observer.request', 'Asset observer request is invalid');
      }
      requireArrangerName(request.track);
      assertSlotIndex(request.slot);
      const key = `${request.track}\u0000${request.slot}`;
      if (keys.indexOf(key) !== -1) {
        throw failure('asset_observer.duplicate', 'Asset observer request is duplicated', {
          track: request.track,
          slot: request.slot,
        });
      }
      keys.push(key);
      const track = resolveTrack(request.track);
      const observer = {
        track: request.track,
        slot: request.slot,
        slotApi: undefined,
        nameApi: undefined,
      };
      assetInventoryObservers.push(observer);
      const slotApi = createLiveApi((values) => {
        reportAssetInventoryChange(observer, 'occupancy', values);
        deferAssetInventoryNameRebind(observer);
      }, slotPath(track.index, request.slot));
      if (!slotApi.valid) {
        release(slotApi);
        throw failure('asset_observer.invalid_path', 'Asset slot observer path is invalid', {
          track: request.track,
          slot: request.slot,
        });
      }
      slotApi.property = 'has_clip';
      observer.slotApi = slotApi;
      bindAssetInventoryNameObserver(observer);
    }
  } catch (error) {
    stopAssetInventoryObservation();
    throw error;
  }
  return {
    active: true,
    observedSlots: assetInventoryObservers.length,
    occupancyProperty: 'has_clip',
    nameProperty: 'name',
  };
}

function resetObservation() {
  // F7b: per-preparation release of every bridge-held observer so repeated
  // preparations cannot accumulate LiveAPI observation in this v8 instance.
  // Safe when nothing is being observed.
  const probe = stopAssetObserverProbe();
  const inventory = stopAssetInventoryObservation();
  const witnesses = closeStopWitnesses('slot.stop_witness_reset');
  return {
    active: false,
    probeStopped: probe.track !== undefined,
    observersStopped: inventory.stopped,
    stopWitnessesClosed: witnesses,
  };
}

function song() {
  if (!songApi || !songApi.valid) songApi = live('live_set');
  return songApi;
}

function scalar(value) {
  if (Array.isArray(value) && value.length === 1) return value[0];
  return value;
}

function numberProperty(api, property) {
  const value = Number(scalar(api.get(property)));
  if (!Number.isFinite(value)) {
    throw failure('lom.readback', `Live returned a non-numeric ${property}`, { property });
  }
  return value;
}

function booleanProperty(api, property) {
  return Boolean(numberProperty(api, property));
}

function stringProperty(api, property) {
  const value = scalar(api.get(property));
  return value === undefined || value === null ? '' : String(value);
}

function assertBoolean(value, code, label) {
  if (typeof value !== 'boolean') throw failure(code, `${label} must be boolean`);
}

function assertReadback(actual, expected, code, details, tolerance = EPSILON) {
  const equal = typeof expected === 'number'
    ? Number.isFinite(actual) && Math.abs(actual - expected) <= tolerance
    : actual === expected;
  if (!equal) {
    throw failure(code, 'Live rejected or clamped a requested value', {
      ...details,
      expected,
      actual,
    });
  }
  return actual;
}

function delayReadback(milliseconds) {
  return new Promise((resolve, reject) => {
    let task;
    task = new Task(() => {
      task.freepeer();
      // A loop that wakes after the device is gone must not read anything.
      if (patcherGone) reject(failure('bridge.gone', 'the Arranger device is gone'));
      else resolve();
    });
    task.schedule(milliseconds);
  });
}

function triggerObserverValue(values) {
  const payload = Array.isArray(values) ? values : [values];
  return Boolean(Number(payload[payload.length - 1]));
}

function createTriggerWitness(track, slot) {
  const state = { accepted: undefined, error: undefined };
  let active = false;
  let resolveWitness;
  const promise = new Promise((resolve) => {
    resolveWitness = resolve;
  });
  const api = createLiveApi((values) => {
    if (!active || state.accepted || state.error || !triggerObserverValue(values)) return;
    try {
      state.accepted = {
        isTriggered: true,
        acceptedAtBeat: numberProperty(song(), 'current_song_time'),
      };
      resolveWitness(state.accepted);
    } catch (error) {
      state.error = error;
      resolveWitness(undefined);
    }
  }, slotPath(track.index, slot));
  if (!api.valid) {
    release(api);
    throw failure('slot.trigger_observer_path', 'launch trigger observer path is invalid', {
      track: track.name,
      slot,
    });
  }
  try {
    api.property = 'is_triggered';
  } catch (error) {
    release(api);
    throw error;
  }
  return {
    state,
    promise,
    activate() {
      active = true;
    },
    close() {
      active = false;
      releaseObserved(api);
    },
  };
}

// F10: stop transitions witnessed inside the bridge.
//
// Every harness boundary check used to poll the slot from a Node process the
// machine may not schedule (2026-09-02: ~1.07s stalls under internal-SSD
// load), so it measured when the harness noticed a stop, not when Live
// performed it. A property observer bound in this v8 instance stamps
// current_song_time the moment Live reports is_playing false, removing the
// poll interval, the HTTP hop, and the harness process from the measurement.
// Live's own main thread is still in the path: if it stalls, the callback
// and the beat read land after the stall, so the stamp is a lower bound on
// precision, not a proof of it. waitedMs lets a caller compare its request
// round-trip against the time the bridge actually spent waiting.
// Measured 2026-09-02 (three semantics-gate cycles, observations recorded
// in the witness result):
//   - ClipSlot.is_playing never called back, not even on bind. It is not
//     observable; a witness on it times out with the slot already stopped.
//   - ClipSlot.playing_status calls back as ['playing_status', '0'] on bind
//     while the clip is audibly playing, so its value is not "is playing".
// So notifications are only the trigger to sample: every callback from any
// bound property reads the beat, then the slot's is_playing, and the witness
// resolves on the first sample that reads stopped. Any of these may be the
// one Live notifies on when a clip stops; all are documented observable.
const STOP_WITNESS_OBSERVERS = [
  { scope: 'slot', property: 'playing_status' },
  { scope: 'track', property: 'playing_slot_index' },
  { scope: 'track', property: 'fired_slot_index' },
];
const STOP_WITNESS_OBSERVATION_LIMIT = 48;

function closeStopWitnesses(code) {
  const open = stopWitnesses;
  stopWitnesses = [];
  for (const witness of open) witness.close(code);
  return open.length;
}

function witnessSlotStop(trackName, slot, options) {
  requireArrangerName(trackName);
  assertSlotIndex(slot);
  const requestedTimeout = Number(options && options.timeoutMs);
  const timeoutMs = Number.isFinite(requestedTimeout) && requestedTimeout > 0
    ? Math.min(requestedTimeout, STOP_WITNESS_TIMEOUT_MAX_MS)
    : STOP_WITNESS_TIMEOUT_MS;
  const track = resolveTrack(trackName);
  const armedAtBeat = numberProperty(song(), 'current_song_time');
  const before = getSlotForRecord(track, slot);
  // "Already stopped" is decided the way queueStopTrack decides it: from the
  // track's playing slot, not from one instantaneous slot flag. The raw slot
  // state at arm time travels with the result either way.
  const trackApi = live(trackPath(track.index));
  const slotApi = live(slotPath(track.index, slot));
  let armed;
  try {
    armed = {
      playingSlotIndex: numberProperty(trackApi, 'playing_slot_index'),
      firedSlotIndex: numberProperty(trackApi, 'fired_slot_index'),
      playingStatus: numberProperty(slotApi, 'playing_status'),
      isPlaying: before.isPlaying,
      isTriggered: before.isTriggered,
      isRecording: before.isRecording,
    };
  } finally {
    release(slotApi);
    release(trackApi);
  }
  if (armed.playingSlotIndex < 0 || !before.isPlaying) {
    return Promise.resolve({
      ...before,
      alreadyStopped: true,
      armedAtBeat,
      armed,
      stoppedAtBeat: undefined,
      observedAtUnixMs: Date.now(),
      waitedMs: 0,
      observations: [],
    });
  }
  const startedAtMs = Date.now();
  return new Promise((resolve, reject) => {
    const apis = [];
    const observations = [];
    let task;
    let settled = false;
    const witness = {
      close(code) {
        finish(reject, failure(code || 'slot.stop_witness_closed', 'stop witness closed before the slot stopped', {
          track: trackName,
          slot,
          observations,
        }));
      },
    };
    function finish(settle, value) {
      if (settled) return;
      settled = true;
      stopWitnesses = stopWitnesses.filter((open) => open !== witness);
      if (task) {
        try { task.cancel(); } catch {}
        try { task.freepeer(); } catch {}
      }
      for (const api of apis) releaseObserved(api);
      settle(value);
    }
    function observe({ scope, property }) {
      const path = scope === 'track' ? trackPath(track.index) : slotPath(track.index, slot);
      const api = createLiveApi((values) => {
        if (settled) return;
        const payload = observerPayload(values);
        if (observations.length < STOP_WITNESS_OBSERVATION_LIMIT) {
          observations.push({ property, values: payload, atMs: Date.now() - startedAtMs });
        }
        if (payload[0] === 'id') return;
        try {
          const sampledAtBeat = numberProperty(song(), 'current_song_time');
          const current = getSlotForRecord(track, slot);
          if (current.isPlaying) return;
          finish(resolve, {
            ...current,
            alreadyStopped: false,
            armedAtBeat,
            armed,
            stoppedAtBeat: sampledAtBeat,
            stoppedBy: property,
            observedAtUnixMs: Date.now(),
            waitedMs: Date.now() - startedAtMs,
            observations,
          });
        } catch (error) {
          finish(reject, error);
        }
      }, path);
      if (!api.valid) {
        release(api);
        throw failure('slot.stop_witness_path', 'stop witness observer path is invalid', {
          track: trackName,
          slot,
          property,
        });
      }
      apis.push(api);
      api.property = property;
    }
    try {
      for (const observer of STOP_WITNESS_OBSERVERS) observe(observer);
    } catch (error) {
      finish(reject, error);
      return;
    }
    if (settled) return;
    stopWitnesses.push(witness);
    task = new Task(() => {
      let current;
      try { current = getSlotForRecord(track, slot); } catch {}
      finish(reject, failure('slot.stop_witness_timeout', 'the slot did not stop before the witness timeout', {
        track: trackName,
        slot,
        timeoutMs,
        armedAtBeat,
        armed,
        current,
        observations,
      }));
    });
    task.schedule(timeoutMs);
  });
}

async function waitForReadback(read, expected, code, details) {
  const deadline = Date.now() + READBACK_TIMEOUT_MS;
  let actual;
  do {
    await delayReadback(READBACK_POLL_MS);
    actual = read();
    const equal = typeof expected === 'number'
      ? Number.isFinite(actual) && Math.abs(actual - expected) <= EPSILON
      : actual === expected;
    if (equal) return actual;
  } while (Date.now() < deadline);
  throw failure(code, 'Live did not reach the requested state before timeout', {
    ...details,
    expected,
    actual,
  });
}

function waitForBooleanReadback(api, property, expected, code, details) {
  return waitForReadback(() => booleanProperty(api, property), expected, code, details);
}

// PFR (2026-09-08): Live may count in before it plays. With the Count-In
// preference set and a record launch queued on an armed track, start_playing
// spends a whole bar with is_playing false (is_counting_in true) before the
// transport moves. stopTrackNow now clears queued launches so this should not
// happen on our own paths, but a performer's Live can count in for reasons of
// its own; the read-back waits the count-in out, bounded, rather than rolling
// a Start back while Live is about to play.
async function waitForPlayingReadback(code) {
  const api = song();
  const countInDeadline = Date.now() + COUNT_IN_READBACK_TIMEOUT_MS;
  let deadline = Date.now() + READBACK_TIMEOUT_MS;
  let actual;
  let countedIn = false;
  do {
    await delayReadback(READBACK_POLL_MS);
    actual = booleanProperty(api, 'is_playing');
    if (actual === true) return actual;
    if (booleanProperty(api, 'is_counting_in') === true) {
      countedIn = true;
      deadline = Math.min(countInDeadline, Date.now() + READBACK_TIMEOUT_MS);
    }
  } while (Date.now() < deadline);
  throw failure(code, 'Live did not reach the requested state before timeout', {
    expected: true,
    actual,
    countedIn,
  });
}

function waitForNumberReadback(api, property, expected, code, details) {
  return waitForReadback(() => numberProperty(api, property), expected, code, details);
}

// The maintainer's rig walk, 2026-09-19 (13 traced runs): a record fired into an EMPTY
// slot shows in that slot's is_triggered 50-100 ms after the fire and never
// in the track's fired_slot_index, which stays -1. The stop below read only
// the track indexes, so a Stop right after the fire skipped the lane, the
// trigger outlived Panic, disarm, Restart and the song-time reset, and the
// next Start recorded the lane from beat 0 - before the count-in had ended.
// A stop now scans the track's slots for a trigger, and a track fired within
// STOP_TRIGGER_GRACE_MS waits for the trigger to register before deciding
// there is nothing to stop.
const STOP_TRIGGER_GRACE_MS = 300;
const STOP_TRIGGER_SCAN_SLOTS = 32;
const recentFires = new Map();

function noteRecentFire(trackName) {
  recentFires.set(trackName, Date.now());
}

function triggeredSlots(trackApi, trackIndex) {
  const count = Math.min(trackApi.getcount('clip_slots'), STOP_TRIGGER_SCAN_SLOTS);
  const triggered = [];
  for (let slot = 0; slot < count; slot += 1) {
    const slotApi = live(slotPath(trackIndex, slot));
    try {
      if (booleanProperty(slotApi, 'is_triggered')) triggered.push(slot);
    } finally {
      release(slotApi);
    }
  }
  return triggered;
}

// Series CY3/CY4: one read of a lane - the track's two launch indexes and
// the `is_triggered` of each slot the caller already resolved. `lane` is
// `{ api, slots: [{ slot, api }] }`; the read lands on the lane and
// `lane.idle` is returned. Shared by the Set-wide stop's read-back and the
// queued-stop poll, which decide on nothing else (CY4, 2026-09-22: the poll
// used to read the whole slot - has_clip, has_stop_button, the clip's name,
// length and looping, and the slot count - every 10 ms).
function readLane(lane) {
  lane.playingSlotIndex = numberProperty(lane.api, 'playing_slot_index');
  lane.firedSlotIndex = numberProperty(lane.api, 'fired_slot_index');
  lane.triggered = [];
  for (const { slot, api } of lane.slots) {
    if (booleanProperty(api, 'is_triggered')) lane.triggered.push(slot);
  }
  lane.idle = lane.playingSlotIndex < 0 && lane.firedSlotIndex < 0 && lane.triggered.length === 0;
  return lane.idle;
}

// True when the track has nothing queued, playing or triggered - after
// waiting out the grace for a fire the bridge itself just sent.
// Series CY4 (2026-09-22): the two indexes are read first; either one
// non-negative already answers "not idle", so the slot scan is skipped and
// `triggered` is empty. A trigger that shows in neither index is still
// scanned for, which is the case the 2026-09-19 scan exists for.
async function trackIdleForStop(api, track) {
  const firedAt = recentFires.get(track.name);
  const graceUntil = firedAt === undefined ? 0 : firedAt + STOP_TRIGGER_GRACE_MS;
  while (true) {
    const playingSlotIndex = numberProperty(api, 'playing_slot_index');
    const firedSlotIndex = numberProperty(api, 'fired_slot_index');
    const indexesIdle = playingSlotIndex < 0 && firedSlotIndex < 0;
    const triggered = indexesIdle ? triggeredSlots(api, track.index) : [];
    const idle = indexesIdle && triggered.length === 0;
    if (!idle) return { idle: false, playingSlotIndex, firedSlotIndex, triggered };
    if (Date.now() >= graceUntil) return { idle: true, playingSlotIndex, firedSlotIndex, triggered };
    await delayReadback(READBACK_POLL_MS);
  }
}

async function waitForTrackStopReadback(api, trackName, trackIndex) {
  const deadline = Date.now() + STOP_READBACK_TIMEOUT_MS;
  let actual;
  let fired;
  let triggered = [];
  let polls = 0;
  do {
    await delayReadback(READBACK_POLL_MS);
    actual = numberProperty(api, 'playing_slot_index');
    // PFR (2026-09-08): a stop is not done while a launch is still queued.
    // A bar-quantized record launch fired just before a Panic kept blinking
    // through the transport stop, and Live counted in a whole bar before
    // the next start_playing honoured it - the play read-back timed out and
    // the Start rolled back (harness/live/start-idle-probe.mjs). fired_slot_index
    // is -1 with nothing queued and -2 once a Stop Button has been fired.
    fired = numberProperty(api, 'fired_slot_index');
    // Series CY4: a track index still set is already "not stopped"; the
    // 32-slot scan runs only once both indexes read idle.
    triggered = Number.isInteger(trackIndex) && actual < 0 && fired < 0
      ? triggeredSlots(api, trackIndex)
      : [];
    if (actual < 0 && fired < 0 && triggered.length === 0) return actual;
    // A bar-quantized Stop Button can be resolving on this same boundary.
    // Live may accept the first immediate stop while the queued launch state
    // is still being committed, then leave the old clip playing. Reassert the
    // idempotent unquantized stop at a bounded cadence and keep the independent
    // playing_slot_index read-back as the success condition.
    polls += 1;
    if (polls % 10 === 0) api.call('stop_all_clips', 0);
  } while (Date.now() < deadline);
  throw failure('track.stop_readback', 'Live track did not stop before timeout', {
    track: trackName,
    expected: 'negative playing_slot_index and fired_slot_index, no triggered slot',
    actual,
    fired,
    triggered,
  });
}

function launchObservationForRecord(track, slot) {
  const trackApi = live(trackPath(track.index));
  try {
    return {
      actual: getSlotForRecord(track, slot),
      firedSlotIndex: numberProperty(trackApi, 'fired_slot_index'),
      playingSlotIndex: numberProperty(trackApi, 'playing_slot_index'),
    };
  } finally {
    release(trackApi);
  }
}

function launchAlreadyPlaying(observation, slot) {
  return observation.playingSlotIndex === slot || observation.actual.isPlaying === true;
}

function alreadyPlayingReadback(before, requestedAtBeat, launchGuard) {
  return {
    ...before.actual,
    firedSlotIndex: before.firedSlotIndex,
    playingSlotIndex: before.playingSlotIndex,
    requestedAtBeat,
    launchAccepted: false,
    alreadyPlaying: true,
    acceptedVia: 'already-playing',
    acceptedAtBeat: requestedAtBeat,
    ...(launchGuard ? { launchGuard } : {}),
  };
}

function triggerReadbackDelayMs(targetBeat) {
  if (!Number.isFinite(targetBeat)) return TRIGGER_READBACK_POLL_MS;
  const currentBeat = numberProperty(song(), 'current_song_time');
  const tempo = numberProperty(song(), 'tempo');
  const untilTargetMs = (targetBeat - currentBeat) * 60_000 / tempo;
  return Math.max(
    TRIGGER_READBACK_POLL_MS,
    untilTargetMs + POST_BOUNDARY_TRIGGER_READBACK_MS,
  );
}

// Take traces (the maintainer's rig walk, 2026-09-19): a record held here outlived the
// run that sent it — the runtime timed it out during a Pause, the Set was
// restarted, and the hold was still counting toward a target beat of a run
// that no longer existed. Every hold is on this register while it waits, so
// `getDeferredHolds` can name what the bridge is still holding at a Stop, a
// Panic or a Ready. Read-only: nothing here changes when a hold fires.
const deferredHolds = new Map();
let deferredHoldSequence = 0;
const DEFERRED_HOLD_POLL_MAX_MS = 250;

function registerDeferredHold(context, targetBeat) {
  deferredHoldSequence += 1;
  const id = deferredHoldSequence;
  deferredHolds.set(id, {
    id,
    track: context?.track ?? null,
    slot: Number.isInteger(context?.slot) ? context.slot : null,
    targetBeat,
    heldSinceBeat: numberProperty(song(), 'current_song_time'),
    heldSinceMs: Date.now(),
  });
  return id;
}

async function waitForDeferredBarLaunchWindow(settings, context) {
  if (settings?.deferToBarWindow !== true) return;
  const targetBeat = settings.targetBeat;
  if (!Number.isFinite(targetBeat)) {
    throw failure('slot.launch_target', 'deferred launch requires a finite target beat', {
      targetBeat,
    });
  }
  const holdId = registerDeferredHold(context, targetBeat);
  try {
    while (true) {
      // 2026-09-19: a Stop, a Panic, a Restart or a runtime timeout revokes
      // every hold, so nothing fires into a run that no longer exists.
      const hold = deferredHolds.get(holdId);
      if (hold?.revoked) {
        throw failure('slot.launch_revoked', 'deferred launch revoked before its window', {
          track: hold.track,
          slot: hold.slot,
          targetBeat,
          reason: hold.revoked,
        });
      }
      const api = song();
      const currentBeat = numberProperty(api, 'current_song_time');
      if (currentBeat + EPSILON >= targetBeat) return;
      const tempo = numberProperty(api, 'tempo');
      const sigNum = numberProperty(api, 'signature_numerator');
      const sigDen = numberProperty(api, 'signature_denominator');
      const barBeats = sigNum * 4 / sigDen;
      const clearanceBeats = tempo * DEFERRED_BAR_LAUNCH_CLEARANCE_MS / 60_000;
      const windowBeat = targetBeat - barBeats + clearanceBeats;
      if (currentBeat + EPSILON >= windowBeat) return;
      const delayMs = (windowBeat - currentBeat) * 60_000 / tempo;
      // Bounded so a revoke, or a clock that stopped under a Pause, is
      // noticed within a quarter second instead of at the end of the hold.
      await delayReadback(Math.min(DEFERRED_HOLD_POLL_MAX_MS, Math.max(1, delayMs)));
    }
  } finally {
    deferredHolds.delete(holdId);
  }
}

function revokeDeferredHolds(reason) {
  const revoked = [];
  for (const hold of deferredHolds.values()) {
    if (hold.revoked) continue;
    hold.revoked = typeof reason === 'string' && reason ? reason : 'revoked';
    revoked.push({ id: hold.id, track: hold.track, slot: hold.slot, targetBeat: hold.targetBeat });
  }
  return revoked;
}

// Series CY4 (2026-09-22): `observedAtBeat` is the request's one
// current_song_time read, taken by the caller right before its pre-fire
// checks; fireSlots of four lanes used to read it once per lane here.
function assertLaunchGuard(trackName, track, settings, observedAtBeat) {
  const targetBeat = settings?.targetBeat;
  const previousLaunch = settings?.previousLaunch;
  if (targetBeat === undefined && previousLaunch === undefined) return undefined;
  if (!Number.isFinite(targetBeat)) {
    throw failure('slot.launch_target', 'guarded launch requires a finite target beat', {
      track: trackName,
      targetBeat,
    });
  }
  if (observedAtBeat + EPSILON >= targetBeat) {
    throw failure(
      'slot.launch_boundary_missed',
      'guarded launch reached Live at or after its target boundary',
      { track: trackName, targetBeat, observedAtBeat },
    );
  }
  if (!previousLaunch) return { targetBeat, observedAtBeat };
  assertSlotIndex(previousLaunch.slot);
  const trackApi = live(trackPath(track.index));
  try {
    const previous = getSlotForRecord(track, previousLaunch.slot);
    const firedSlotIndex = numberProperty(trackApi, 'fired_slot_index');
    const playingSlotIndex = numberProperty(trackApi, 'playing_slot_index');
    const active = (
      playingSlotIndex === previousLaunch.slot
      || previous.isPlaying
      || previous.isRecording
    );
    const stillQueued = firedSlotIndex === previousLaunch.slot || previous.isTriggered;
    // A declared same-track stop between the two launches legitimately makes
    // the predecessor slot inactive before its successor's launch window, so
    // only such a proven stopped predecessor may be accepted while inactive.
    const interveningStop = previousLaunch.interveningStop;
    const confirmed = previousLaunch.kind === 'triggerOneShot'
      ? active || !stillQueued
      : active || (interveningStop !== undefined && !stillQueued);
    if (!confirmed) {
      throw failure(
        'slot.previous_launch_unconfirmed',
        'previous same-track launch is not playing immediately before its successor',
        {
          track: trackName,
          targetBeat,
          observedAtBeat,
          previousLaunch,
          previous,
          firedSlotIndex,
          playingSlotIndex,
          stillQueued,
        },
      );
    }
    return {
      targetBeat,
      observedAtBeat,
      previousSlot: previousLaunch.slot,
      previousPlaying: active,
      previousStillQueued: stillQueued,
      ...(interveningStop ? { interveningStopActionId: interveningStop.actionId } : {}),
    };
  } finally {
    release(trackApi);
  }
}

// Series CY4: `track` is the record the request resolved once.
async function waitForTriggeredSlot(
  track,
  slot,
  before,
  targetBeat,
  acceptExistingQueued = false,
  triggerWitness,
) {
  const deadline = Date.now() + TRIGGER_READBACK_TIMEOUT_MS;
  const trackName = track.name;
  const trackApi = live(trackPath(track.index));
  let actual;
  let firedSlotIndex;
  let playingSlotIndex;
  let deferredToBoundary = false;
  try {
    do {
      // Every real launch installs one exact-slot observer before fire. Its
      // callback is an independent Live read-back and avoids both high-frequency
      // polling and post-boundary full-slot read bursts. This is bounded per
      // active launch request, not a continuous slot sweep.
      if (triggerWitness?.state.error) throw triggerWitness.state.error;
      if (triggerWitness?.state.accepted) return {
        ...before.actual,
        isTriggered: true,
        firedSlotIndex: before.firedSlotIndex,
        playingSlotIndex: before.playingSlotIndex,
        launchAccepted: true,
        acceptedVia: 'trigger-observer',
        acceptedAtBeat: triggerWitness.state.accepted.acceptedAtBeat,
      };
      // Sample synchronously once after fire before yielding to Max's Task
      // queue. An already-playing clip can expose its same-slot retrigger only
      // as a brief fired/triggered state; delaying the first read lets a later
      // queued Stop Button replace that independent witness.
      actual = getSlotForRecord(track, slot);
      firedSlotIndex = numberProperty(trackApi, 'fired_slot_index');
      playingSlotIndex = numberProperty(trackApi, 'playing_slot_index');
      // A launch must create a state that was not already true before fire.
      // This keeps an already-playing slot from vacuously satisfying the
      // independent read-back for a new retrigger request.
      const exactQueued = firedSlotIndex === slot || actual.isTriggered;
      // An armed empty recording slot can already expose the exact queued
      // state before fire. For recording only, that state itself satisfies the
      // requested capture and matches the bridge-1 behavior proven by the
      // earlier green narrow run. Playback still requires a changed witness.
      const recordingQueued = acceptExistingQueued && exactQueued;
      const queuedChanged = (
        exactQueued
        && (before.firedSlotIndex !== slot || before.actual.isTriggered !== true)
      );
      const playingChanged = (
        (playingSlotIndex === slot || actual.isPlaying || actual.isRecording)
        && (
          before.playingSlotIndex !== slot
          || (actual.isPlaying && before.actual.isPlaying !== true)
          || (actual.isRecording && before.actual.isRecording !== true)
        )
      );
      if (recordingQueued || queuedChanged || playingChanged) return {
        ...actual,
        firedSlotIndex,
        playingSlotIndex,
        launchAccepted: true,
        acceptedVia: playingChanged
          ? 'playing'
          : (recordingQueued ? 'recording-queued' : 'queued'),
        acceptedAtBeat: numberProperty(song(), 'current_song_time'),
      };
      // Fixed-length record fire can expose no changed queued state until its
      // bar boundary. Repeated full slot/track reads before then starve Live's
      // low-priority Max thread and can strand unrelated future commands.
      // After the synchronous first sample, yield once through the guarded
      // target plus a small settle margin; only then use the bounded cadence.
      const delayMs = deferredToBoundary
        ? TRIGGER_READBACK_POLL_MS
        : triggerReadbackDelayMs(targetBeat);
      deferredToBoundary = true;
      if (triggerWitness) {
        const witnessed = await Promise.race([
          triggerWitness.promise,
          delayReadback(delayMs).then(() => undefined),
        ]);
        if (witnessed) continue;
      } else {
        await delayReadback(delayMs);
      }
    } while (Date.now() < deadline);
  } finally {
    release(trackApi);
  }
  throw failure('slot.trigger_readback', 'Live did not queue or begin the slot before timeout', {
    track: trackName,
    slot,
    actual,
    firedSlotIndex,
    playingSlotIndex,
    before,
  });
}

async function collectLaunchReadbacks(promises, requests, code) {
  const settled = await Promise.allSettled(promises);
  const failures = settled.flatMap((result, index) => (
    result.status === 'rejected' ? [{
      index,
      track: requests[index].track,
      slot: requests[index].slot,
      code: result.reason?.code || 'adapter.failed',
      message: result.reason?.message || String(result.reason),
      details: result.reason?.details || {},
    }] : []
  ));
  if (failures.length > 0) {
    // 2026-09-19: a revoke (Stop, Panic, Restart, timeout) ends every held
    // launch on purpose; the batch reports that as what it is, so the
    // engine can tell an ended run from a launch Live refused.
    if (failures.every(({ code: failureCode }) => failureCode === 'slot.launch_revoked')) {
      throw failure('slot.launch_revoked', 'deferred launches revoked before their window', { failures });
    }
    throw failure(code, 'one or more slot launches lacked an independent read-back', {
      failures,
    });
  }
  return settled.map(({ value }) => value);
}

function trackPlayingSlotIndex(track) {
  const api = live(trackPath(track.index));
  try {
    return numberProperty(api, 'playing_slot_index');
  } finally {
    release(api);
  }
}

// Series CY4 (2026-09-22): the queued-stop poll decides on the Stop Button
// slot's is_triggered and the track's two indexes, so that is all it reads
// (readLane). `before` is the slot as the request read it before the fire: an
// empty Stop Button slot, whose clip fields cannot change without a clip, so
// the reply carries them from there with the polled trigger over them.
async function waitForQueuedOrCompletedStop(track, slot, beforePlayingSlotIndex, before) {
  const deadline = Date.now() + STOP_READBACK_TIMEOUT_MS;
  const trackName = track.name;
  const lane = {
    api: live(trackPath(track.index)),
    slots: [{ slot, api: live(slotPath(track.index, slot)) }],
  };
  let actual;
  let currentPlayingSlotIndex;
  let firedSlotIndex;
  try {
    do {
      await delayReadback(READBACK_POLL_MS);
      readLane(lane);
      actual = { ...before, isTriggered: lane.triggered.length > 0 };
      currentPlayingSlotIndex = lane.playingSlotIndex;
      firedSlotIndex = lane.firedSlotIndex;
      if (actual.isTriggered || firedSlotIndex === -2) {
        return {
          ...actual,
          firedSlotIndex,
          launchAccepted: true,
          stopped: false,
          playingSlotIndex: currentPlayingSlotIndex,
        };
      }
      if (beforePlayingSlotIndex >= 0 && currentPlayingSlotIndex < 0) {
        return {
          ...actual,
          firedSlotIndex,
          launchAccepted: true,
          stopped: true,
          playingSlotIndex: currentPlayingSlotIndex,
        };
      }
    } while (Date.now() < deadline);
  } finally {
    release(lane.slots[0].api);
    release(lane.api);
  }
  throw failure('slot.stop_readback', 'Live neither queued nor completed the scheduled stop before timeout', {
    track: trackName,
    slot,
    beforePlayingSlotIndex,
    currentPlayingSlotIndex,
    firedSlotIndex,
    actual,
  });
}

function requireArrangerName(name) {
  if (typeof name !== 'string' || !name.startsWith('ARR-')) {
    throw failure('track.name', 'controlled track names must begin ARR-', { name });
  }
  return name;
}

function requireProvisionName(name) {
  if (name === SHOW_PRINT_TRACK) return name;
  return requireArrangerName(name);
}

function trackCount() {
  return song().getcount('tracks');
}

function sceneCount() {
  return song().getcount('scenes');
}

function trackPath(index) {
  return `live_set tracks ${index}`;
}

function slotPath(index, slot) {
  return `${trackPath(index)} clip_slots ${slot}`;
}

function trackRecords() {
  // PF2: a changed track count means the indices under every cached track
  // path may have moved; drop the track subtree before reading through it.
  const count = trackCount();
  if (cachedTrackCount !== null && count !== cachedTrackCount) invalidateLiveCache();
  cachedTrackCount = count;
  const records = [];
  for (let index = 0; index < count; index += 1) {
    const api = live(trackPath(index));
    try {
      records.push({ index, name: stringProperty(api, 'name') });
    } finally {
      release(api);
    }
  }
  return records;
}

function provisioningTrackRecords() {
  if (!provisionTrackCache || trackCount() !== provisionTrackCache.length) {
    provisionTrackCache = trackRecords();
    routingDictionaryCache.clear();
  }
  return provisionTrackCache;
}

function assertRecordName(record, expectedName) {
  const api = live(trackPath(record.index));
  try {
    const actualName = stringProperty(api, 'name');
    if (actualName !== expectedName) {
      provisionTrackCache = undefined;
      routingDictionaryCache.clear();
      throw failure('track.changed', 'track identity changed during bulk provisioning', {
        expected: expectedName,
        actual: actualName,
        index: record.index,
      });
    }
    return actualName;
  } finally {
    release(api);
  }
}

function resolveTrack(name) {
  // Provisioning already records every exact track name/index and refreshes
  // the cache whenever track count changes. Re-scanning a full show-sized Set
  // before each timing-critical setter can consume its whole lookahead window.
  // Select from the count-guarded cache, then independently re-read the exact
  // chosen name so external index/name drift still fails safely.
  const matches = provisioningTrackRecords().filter((record) => record.name === name);
  if (matches.length === 0) {
    throw failure('track.missing', `track does not exist: ${name}`, { track: name });
  }
  if (matches.length > 1) {
    throw failure('track.ambiguous', `track name is not unique: ${name}`, { track: name });
  }
  assertRecordName(matches[0], name);
  return matches[0];
}

function trackDescriptorForRecord(record) {
  const api = live(trackPath(record.index));
  try {
    const hasAudioInput = booleanProperty(api, 'has_audio_input');
    const hasMidiInput = booleanProperty(api, 'has_midi_input');
    const muted = booleanProperty(api, 'mute');
    return {
      name: stringProperty(api, 'name'),
      type: hasAudioInput ? 'audio' : hasMidiInput ? 'midi' : 'other',
      armed: booleanProperty(api, 'arm'),
      monitoringState: MONITORING_NAME[numberProperty(api, 'current_monitoring_state')] || 'unknown',
      muted,
      thru: !muted,
      canBeArmed: booleanProperty(api, 'can_be_armed'),
      isFrozen: booleanProperty(api, 'is_frozen'),
      inputRouting: routingName(parseRoutingDictionary(api.get('input_routing_type'), 'input_routing_type')),
      inputSubRouting: routingName(parseRoutingDictionary(
        api.get('input_routing_channel'),
        'input_routing_channel',
      )),
      outputRouting: routingName(parseRoutingDictionary(api.get('output_routing_type'), 'output_routing_type')),
      devices: deviceDescriptors(record.index, api),
      index: record.index,
    };
  } finally {
    release(api);
  }
}

function trackSummaryForRecord(record) {
  const api = live(trackPath(record.index));
  try {
    const hasAudioInput = booleanProperty(api, 'has_audio_input');
    const hasMidiInput = booleanProperty(api, 'has_midi_input');
    return {
      name: record.name,
      type: hasAudioInput ? 'audio' : hasMidiInput ? 'midi' : 'other',
      index: record.index,
    };
  } finally {
    release(api);
  }
}

function trackConfigurationForRecord(record) {
  const api = live(trackPath(record.index));
  try {
    const hasAudioInput = booleanProperty(api, 'has_audio_input');
    const hasMidiInput = booleanProperty(api, 'has_midi_input');
    const muted = booleanProperty(api, 'mute');
    return {
      name: stringProperty(api, 'name'),
      type: hasAudioInput ? 'audio' : hasMidiInput ? 'midi' : 'other',
      monitoringState: MONITORING_NAME[numberProperty(api, 'current_monitoring_state')] || 'unknown',
      muted,
      thru: !muted,
      inputRouting: routingName(parseRoutingDictionary(api.get('input_routing_type'), 'input_routing_type')),
      inputSubRouting: routingName(parseRoutingDictionary(
        api.get('input_routing_channel'),
        'input_routing_channel',
      )),
      availableInputRoutings: availableRoutingNames(api, 'available_input_routing_types'),
      availableInputSubRoutings: availableRoutingNames(api, 'available_input_routing_channels'),
      outputRouting: routingName(parseRoutingDictionary(api.get('output_routing_type'), 'output_routing_type')),
      deviceCount: api.getcount('devices'),
      index: record.index,
    };
  } finally {
    release(api);
  }
}

function trackDescriptor(name) {
  return trackDescriptorForRecord(resolveTrack(name));
}

function assertSlotIndex(slot) {
  if (!Number.isInteger(slot) || slot < 0) {
    throw failure('slot.index', 'slot index must be a non-negative integer', { slot });
  }
}

function getSlotForRecord(track, slot) {
  assertSlotIndex(slot);
  const trackApi = live(trackPath(track.index));
  let slotApi;
  let clipApi;
  try {
    if (slot >= trackApi.getcount('clip_slots')) {
      throw failure('slot.missing', `clip slot does not exist: ${track.name}/${slot}`, {
        track: track.name,
        slot,
      });
    }
    slotApi = live(slotPath(track.index, slot));
    const hasClip = booleanProperty(slotApi, 'has_clip');
    const descriptor = {
      name: '',
      hasClip,
      hasStopButton: booleanProperty(slotApi, 'has_stop_button'),
      isRecording: booleanProperty(slotApi, 'is_recording'),
      isPlaying: booleanProperty(slotApi, 'is_playing'),
      isTriggered: booleanProperty(slotApi, 'is_triggered'),
      lengthBeats: 0,
      filePath: '',
    };
    if (hasClip) {
      clipApi = live(`${slotPath(track.index, slot)} clip`);
      descriptor.name = stringProperty(clipApi, 'name');
      descriptor.lengthBeats = numberProperty(clipApi, 'length');
      descriptor.looping = booleanProperty(clipApi, 'looping');
      if (booleanProperty(clipApi, 'is_audio_clip')) {
        descriptor.filePath = stringProperty(clipApi, 'file_path');
        descriptor.warping = booleanProperty(clipApi, 'warping');
      }
    }
    return descriptor;
  } finally {
    release(clipApi);
    release(slotApi);
    release(trackApi);
  }
}

function getSlot(trackName, slot) {
  return getSlotForRecord(resolveTrack(trackName), slot);
}

function quantizationValue(value) {
  const quantization = QUANTIZATION[value];
  if (quantization === undefined) {
    throw failure('slot.quantization', 'quantization must be bar or beat', { quantization: value });
  }
  return quantization;
}

// Series CY4 (2026-09-22): a launch at the quantization already in place
// reads it once and writes nothing - no set, no restore. Otherwise the set
// and the restore are each read back, as every Live setter is.
function withLaunchQuantization(quantization, callback) {
  const api = song();
  const original = numberProperty(api, 'clip_trigger_quantization');
  if (original === quantization) return callback();
  api.set('clip_trigger_quantization', quantization);
  assertReadback(
    numberProperty(api, 'clip_trigger_quantization'),
    quantization,
    'transport.quantization_readback',
  );
  try {
    return callback();
  } finally {
    api.set('clip_trigger_quantization', original);
    assertReadback(
      numberProperty(api, 'clip_trigger_quantization'),
      original,
      'transport.quantization_restore',
    );
  }
}

function createTrack(name, type, {
  allowShowPrint = false,
  index = -1,
  knownUnique = false,
} = {}) {
  if (!(allowShowPrint && name === SHOW_PRINT_TRACK)) requireArrangerName(name);
  if (!knownUnique && trackRecords().some((record) => record.name === name)) {
    throw failure('track.duplicate', `track already exists: ${name}`, { track: name });
  }
  const before = trackCount();
  if (!Number.isInteger(index) || index < -1 || index > before) {
    throw failure('track.index', 'track insertion index is outside Live tracks', {
      track: name,
      index,
      trackCount: before,
    });
  }
  song().call(type === 'audio' ? 'create_audio_track' : 'create_midi_track', index);
  invalidateLiveCache();
  cachedTrackCount = null;
  if (trackCount() !== before + 1) {
    throw failure('track.create', `Live did not create the ${type} track`, { track: name });
  }
  const createdIndex = index === -1 ? before : index;
  const created = live(trackPath(createdIndex));
  try {
    created.set('name', name);
    assertReadback(stringProperty(created, 'name'), name, 'track.name_readback', { track: name });
    created.set('mute', 1);
    assertReadback(booleanProperty(created, 'mute'), true, 'track.mute_readback', { track: name });
    if (type === 'audio') {
      created.set('current_monitoring_state', MONITORING.off);
      assertReadback(
        numberProperty(created, 'current_monitoring_state'),
        MONITORING.off,
        'track.monitor_readback',
        { track: name },
      );
    }
  } finally {
    release(created);
  }
  const descriptor = trackDescriptorForRecord({ index: createdIndex, name });
  assertReadback(descriptor.type, type, 'track.type_readback', { track: name });
  if (!knownUnique) provisionTrackCache = undefined;
      routingDictionaryCache.clear();
  return descriptor;
}

function insertAudioTrack(name, index) {
  return createTrack(name, 'audio', { index });
}

function createResamplingTrack(name) {
  if (name !== SHOW_PRINT_TRACK) {
    throw failure('show_print.name', `ARR-Print must use the exact track name: ${SHOW_PRINT_TRACK}`);
  }
  const created = createTrack(name, 'audio', { allowShowPrint: true });
  return configureTrack(created.name, {
    inputRouting: 'Resampling',
    monitorState: 'off',
    muted: true,
  });
}

function setClipName(trackName, slot, name) {
  if (trackName !== SHOW_PRINT_TRACK) requireArrangerName(trackName);
  assertSlotIndex(slot);
  if (typeof name !== 'string' || !name) {
    throw failure('clip.name', 'clip name must be non-empty', { track: trackName, slot });
  }
  const before = getSlot(trackName, slot);
  if (!before.hasClip) {
    throw failure('clip.missing', 'clip naming requires an existing clip', { track: trackName, slot });
  }
  const track = resolveTrack(trackName);
  const clipApi = live(`${slotPath(track.index, slot)} clip`);
  try {
    clipApi.set('name', name);
    return assertReadback(
      stringProperty(clipApi, 'name'),
      name,
      'clip.name_readback',
      { track: trackName, slot },
    );
  } finally {
    release(clipApi);
  }
}

function createMidiClip(trackName, slot, options) {
  requireArrangerName(trackName);
  assertSlotIndex(slot);
  const settings = options || {};
  const lengthBeats = Number(settings.lengthBeats);
  if (!(Number.isFinite(lengthBeats) && lengthBeats > 0)) {
    throw failure('clip.length', 'MIDI clip length must be a positive finite number', {
      track: trackName,
      slot,
      lengthBeats: settings.lengthBeats,
    });
  }
  const track = resolveTrack(trackName);
  if (trackDescriptor(trackName).type !== 'midi') {
    throw failure('clip.track_type', 'MIDI clips require a MIDI track', { track: trackName });
  }
  const before = getSlot(trackName, slot);
  if (before.hasClip) {
    throw failure('clip.occupied', 'MIDI clip creation requires an empty slot', {
      track: trackName,
      slot,
    });
  }
  const slotApi = live(slotPath(track.index, slot));
  let clipApi;
  try {
    slotApi.call('create_clip', lengthBeats);
    clipApi = live(`${slotPath(track.index, slot)} clip`);
    if (settings.name !== undefined) {
      if (typeof settings.name !== 'string' || !settings.name) {
        throw failure('clip.name', 'clip name must be non-empty', { track: trackName, slot });
      }
      clipApi.set('name', settings.name);
      assertReadback(
        stringProperty(clipApi, 'name'),
        settings.name,
        'clip.name_readback',
        { track: trackName, slot },
      );
    }
    assertReadback(
      numberProperty(clipApi, 'length'),
      lengthBeats,
      'clip.length_readback',
      { track: trackName, slot },
    );
  } finally {
    release(clipApi);
    release(slotApi);
  }
  const created = getSlot(trackName, slot);
  assertReadback(created.hasClip, true, 'clip.create_readback', { track: trackName, slot });
  return created;
}

function addMidiNotes(trackName, slot, notes) {
  requireArrangerName(trackName);
  assertSlotIndex(slot);
  if (!Array.isArray(notes) || notes.length === 0) {
    throw failure('clip.notes', 'MIDI note insertion requires a non-empty note array', {
      track: trackName,
      slot,
    });
  }
  const track = resolveTrack(trackName);
  const before = getSlotForRecord(track, slot);
  if (trackDescriptor(trackName).type !== 'midi') {
    throw failure('clip.track_type', 'MIDI note insertion requires a MIDI track', {
      track: trackName,
      slot,
    });
  }
  if (!before.hasClip) {
    throw failure('clip.missing', 'MIDI note insertion requires an existing clip', {
      track: trackName,
      slot,
      before,
    });
  }
  const normalized = notes.map((note, index) => {
    const pitch = Number(note?.pitch);
    const startTime = Number(note?.startTime);
    const duration = Number(note?.duration);
    const velocity = note?.velocity === undefined ? 100 : Number(note.velocity);
    if (
      !Number.isInteger(pitch) || pitch < 0 || pitch > 127
      || !Number.isFinite(startTime) || startTime < 0
      || !Number.isFinite(duration) || duration <= 0
      || !Number.isFinite(velocity) || velocity < 0 || velocity > 127
    ) {
      throw failure('clip.note', 'MIDI note values are invalid', {
        track: trackName,
        slot,
        index,
      });
    }
    return {
      pitch,
      start_time: startTime,
      duration,
      velocity,
      mute: 0,
      probability: 1,
    };
  });
  const clipApi = live(`${slotPath(track.index, slot)} clip`);
  try {
    const wrapper = new Dict();
    wrapper.setparse('payload', JSON.stringify({ notes: normalized }));
    clipApi.call('add_new_notes', wrapper.get('payload'));
    const actualNotes = readNotesExtended(clipApi, before.lengthBeats);
    for (const expected of normalized) {
      const matched = actualNotes.some((actual) => (
        Number(actual.pitch) === expected.pitch
        && Math.abs(Number(actual.start_time) - expected.start_time) <= EPSILON
        && Math.abs(Number(actual.duration) - expected.duration) <= EPSILON
        && Math.abs(Number(actual.velocity) - expected.velocity) <= EPSILON
      ));
      if (!matched) {
        throw failure('clip.notes_readback', 'MIDI note insertion read-back did not match', {
          track: trackName,
          slot,
          expected,
          actualCount: actualNotes.length,
        });
      }
    }
    return { addedCount: normalized.length, noteCount: actualNotes.length };
  } finally {
    release(clipApi);
  }
}

// The clip's notes as get_notes_extended reports them, parsed from whatever
// shape Max hands back (an object, or a JSON string inside a list).
function readNotesExtended(clipApi, lengthBeats) {
  const raw = clipApi.call('get_notes_extended', 0, 128, 0, Math.max(Number(lengthBeats) || 0, 1));
  const candidates = Array.isArray(raw) ? raw : [raw];
  let readback;
  for (const candidate of candidates) {
    if (candidate && typeof candidate === 'object') {
      readback = candidate;
      break;
    }
    if (typeof candidate !== 'string' || !candidate.trim().startsWith('{')) continue;
    try {
      readback = JSON.parse(candidate);
      break;
    } catch {}
  }
  return Array.isArray(readback?.notes) ? readback.notes : [];
}

// Series TV (2026-09-19): every note of a MIDI clip, in the shape
// core/model/transpose.js takes (`start` in beats from the clip's start).
// The trace read below samples; the variant build reads everything.
function getClipNotesAll(trackName, slot) {
  const track = resolveTrack(trackName);
  const before = getSlotForRecord(track, slot);
  if (!before.hasClip) return { track: trackName, slot, hasClip: false, count: 0, notes: [] };
  const clipApi = live(`${slotPath(track.index, slot)} clip`);
  try {
    const notes = readNotesExtended(clipApi, before.lengthBeats)
      .map((note) => ({
        pitch: Number(note.pitch),
        start: Number(note.start_time),
        duration: Number(note.duration),
        velocity: Number(note.velocity),
        mute: Number(note.mute) === 1,
      }))
      .filter((note) => Number.isInteger(note.pitch) && Number.isFinite(note.start) && Number.isFinite(note.duration))
      .sort((a, b) => a.start - b.start || a.pitch - b.pitch);
    return {
      track: trackName,
      slot,
      hasClip: true,
      name: before.name,
      lengthBeats: before.lengthBeats,
      count: notes.length,
      notes,
    };
  } finally {
    release(clipApi);
  }
}

// Series TV, decision 8 (maintainer, 2026-09-19): the one Live call the transpose
// design adds. After a take, one composite command builds every variant of
// that loop: per variant a clip of the base clip's length in its own slot
// (the existing create path and its read-back), named, looping, filled with
// the notes core already transposed (add_new_notes), then read back in full
// and compared - the count and every pitch - so a variant that would play
// wrong is refused rather than launched. A target slot holding a clip is
// refused whole before any write (`clip.occupied`): the engine deletes first
// on a rebuild (core/sched/variants.js). One command, so the runtime's stall
// meter times the build as one call.
function buildTransposedClips(trackName, sourceSlot, variants) {
  requireArrangerName(trackName);
  assertSlotIndex(sourceSlot);
  if (!Array.isArray(variants) || variants.length === 0) {
    throw failure('clip.variants', 'a variant build requires a non-empty variant array', {
      track: trackName,
      slot: sourceSlot,
    });
  }
  const track = resolveTrack(trackName);
  if (trackDescriptor(trackName).type !== 'midi') {
    throw failure('clip.track_type', 'transposed variants require a MIDI track', { track: trackName });
  }
  const base = getSlotForRecord(track, sourceSlot);
  if (!base.hasClip || !(base.lengthBeats > 0)) {
    throw failure('clip.missing', 'a variant build requires a recorded base clip', {
      track: trackName,
      slot: sourceSlot,
      base,
    });
  }
  const targets = new Set();
  for (const variant of variants) {
    if (!Number.isInteger(variant?.slot) || variant.slot < 0 || variant.slot === sourceSlot || targets.has(variant.slot)) {
      throw failure('clip.variant_slot', 'a variant needs its own slot index', {
        track: trackName,
        slot: variant?.slot,
      });
    }
    targets.add(variant.slot);
    if (typeof variant.name !== 'string' || !variant.name) {
      throw failure('clip.name', 'a variant needs a non-empty name', { track: trackName, slot: variant.slot });
    }
    if (!Array.isArray(variant.notes)) {
      throw failure('clip.notes', 'a variant needs a note array', { track: trackName, slot: variant.slot });
    }
    if (getSlotForRecord(track, variant.slot).hasClip) {
      throw failure('clip.occupied', 'a variant slot already holds a clip', {
        track: trackName,
        slot: variant.slot,
      });
    }
  }
  const results = [];
  for (const variant of variants) {
    const created = createMidiClip(trackName, variant.slot, { lengthBeats: base.lengthBeats, name: variant.name });
    // A Session clip made by create_clip is expected to loop like the take;
    // a read-back saying otherwise is set right and read back again.
    if (created.looping !== true) {
      const clipApi = live(`${slotPath(track.index, variant.slot)} clip`);
      try {
        clipApi.set('looping', 1);
        assertReadback(booleanProperty(clipApi, 'looping'), true, 'clip.looping_readback', {
          track: trackName,
          slot: variant.slot,
        });
      } finally {
        release(clipApi);
      }
    }
    if (variant.notes.length > 0) {
      addMidiNotes(trackName, variant.slot, variant.notes.map((note) => ({
        pitch: note.pitch,
        startTime: note.start !== undefined ? note.start : note.startTime,
        duration: note.duration,
        velocity: note.velocity,
      })));
    }
    const readback = getClipNotesAll(trackName, variant.slot);
    const expectedPitches = variant.notes.map(({ pitch }) => Number(pitch)).sort((a, b) => a - b);
    const actualPitches = readback.notes.map(({ pitch }) => pitch).sort((a, b) => a - b);
    const firstDifference = expectedPitches.findIndex((pitch, index) => actualPitches[index] !== pitch);
    if (readback.count !== variant.notes.length || firstDifference >= 0) {
      throw failure('clip.variant_readback', 'a variant clip did not read back the notes it was built from', {
        track: trackName,
        slot: variant.slot,
        expectedCount: variant.notes.length,
        actualCount: readback.count,
        ...(firstDifference >= 0
          ? { firstDifference: { index: firstDifference, expected: expectedPitches[firstDifference], actual: actualPitches[firstDifference] ?? null } }
          : {}),
      });
    }
    results.push({
      slot: variant.slot,
      hasClip: true,
      name: readback.name,
      lengthBeats: readback.lengthBeats,
      looping: true,
      noteCount: readback.count,
      dropped: Number.isInteger(variant.dropped) ? variant.dropped : 0,
    });
  }
  return results;
}

function createAudioClip(trackName, slot, options) {
  requireArrangerName(trackName);
  assertSlotIndex(slot);
  const settings = options || {};
  if (typeof settings.filePath !== 'string' || !settings.filePath.startsWith('/')) {
    throw failure('clip.file', 'audio clip creation requires an absolute file path', {
      track: trackName,
      slot,
    });
  }
  const track = resolveTrack(trackName);
  if (trackDescriptor(trackName).type !== 'audio') {
    throw failure('clip.track_type', 'audio clips require an audio track', { track: trackName });
  }
  const before = getSlot(trackName, slot);
  if (before.hasClip) {
    throw failure('clip.occupied', 'audio clip creation requires an empty slot', {
      track: trackName,
      slot,
    });
  }
  const slotApi = live(slotPath(track.index, slot));
  let clipApi;
  try {
    slotApi.call('create_audio_clip', settings.filePath);
    clipApi = live(`${slotPath(track.index, slot)} clip`);
    if (settings.name !== undefined) {
      if (typeof settings.name !== 'string' || !settings.name) {
        throw failure('clip.name', 'clip name must be non-empty', { track: trackName, slot });
      }
      clipApi.set('name', settings.name);
      assertReadback(
        stringProperty(clipApi, 'name'),
        settings.name,
        'clip.name_readback',
        { track: trackName, slot },
      );
    }
    if (settings.looping !== undefined) {
      assertBoolean(settings.looping, 'clip.looping', 'looping');
      if (settings.looping) {
        clipApi.set('warping', 1);
        assertReadback(
          booleanProperty(clipApi, 'warping'),
          true,
          'clip.warping_readback',
          { track: trackName, slot },
        );
      }
      clipApi.set('looping', settings.looping ? 1 : 0);
      assertReadback(
        booleanProperty(clipApi, 'looping'),
        settings.looping,
        'clip.looping_readback',
        { track: trackName, slot },
      );
    }
  } finally {
    release(clipApi);
    release(slotApi);
  }
  const created = getSlot(trackName, slot);
  assertReadback(created.hasClip, true, 'clip.create_readback', { track: trackName, slot });
  if (settings.looping !== undefined) {
    assertReadback(
      created.looping,
      settings.looping,
      'clip.looping_readback',
      { track: trackName, slot },
    );
  }
  if (!created.filePath) {
    throw failure('clip.file_readback', 'created audio clip has no source file read-back', {
      track: trackName,
      slot,
    });
  }
  return created;
}

function deleteClip(trackName, slot) {
  requireArrangerName(trackName);
  assertSlotIndex(slot);
  const before = getSlot(trackName, slot);
  if (!before.hasClip) return before;
  const track = resolveTrack(trackName);
  const slotApi = live(slotPath(track.index, slot));
  try {
    slotApi.call('delete_clip');
  } finally {
    release(slotApi);
  }
  const deleted = getSlot(trackName, slot);
  assertReadback(deleted.hasClip, false, 'clip.delete_readback', { track: trackName, slot });
  return deleted;
}

// C11 F5: focus Live's (and therefore Push's) selection on a track — used
// to follow the instrument being recorded when a capture arms.
function selectTrack(trackName) {
  requireArrangerName(trackName);
  const track = resolveTrack(trackName);
  const trackApi = live(trackPath(track.index));
  let trackId;
  try {
    trackId = Number(trackApi.id);
  } finally {
    release(trackApi);
  }
  if (!Number.isFinite(trackId) || trackId <= 0) {
    throw failure('track.id', `track id is unavailable: ${trackName}`, { track: trackName });
  }
  const viewApi = live('live_set view');
  try {
    viewApi.set('selected_track', 'id', trackId);
    const selected = viewApi.get('selected_track');
    const selectedId = Number(Array.isArray(selected) ? selected[1] : selected);
    assertReadback(selectedId, trackId, 'track.select_readback', {
      track: trackName,
      expected: trackId,
      actual: selectedId,
    });
  } finally {
    release(viewApi);
  }
  return { track: trackName, id: trackId, selected: true };
}

// C11 F4: restore a reserved Stop Button row that lost its stop button.
function setSlotStopButton(trackName, slot, present) {
  requireArrangerName(trackName);
  assertSlotIndex(slot);
  const before = getSlot(trackName, slot);
  if (before.hasClip) {
    throw failure('slot.occupied', 'cannot change the stop button of an occupied slot', {
      track: trackName,
      slot,
    });
  }
  const track = resolveTrack(trackName);
  const slotApi = live(slotPath(track.index, slot));
  try {
    slotApi.set('has_stop_button', present ? 1 : 0);
  } finally {
    release(slotApi);
  }
  const after = getSlot(trackName, slot);
  assertReadback(after.hasStopButton, Boolean(present), 'slot.stop_button_readback', {
    track: trackName,
    slot,
  });
  return after;
}

function parseRoutingDictionary(raw, property) {
  let value = scalar(raw);
  if (typeof value === 'string') {
    try {
      value = JSON.parse(value);
    } catch {
      return { display_name: value, identifier: '' };
    }
  }
  if (value && typeof value === 'object' && property in value) value = value[property];
  return value && typeof value === 'object' ? value : {};
}

function routingMatches(actual, expected) {
  if (expected.identifier && actual.identifier) return actual.identifier === expected.identifier;
  return String(actual.display_name || '') === String(expected.display_name || '');
}

// S2R walk fix 4 (2026-09-09): a routing's name is its display_name and
// nothing else. This used to fall back to Live's numeric `identifier`, so a
// channel entry without a display name (No Input's sole channel, for one)
// reached the editor as a bare `119` / `121` / `84` that changed per session
// and per track, the picker offered it as a choice, and the stored
// `All Channels` fell to Custom… against it.
function routingName(routing) {
  return String(routing?.display_name || '');
}

function normalizedInputChannelName(value) {
  const name = String(value || '').trim();
  const legacy = /^Input\s+(\d+(?:\/\d+)?)$/i.exec(name);
  return legacy ? legacy[1] : name;
}

function inputChannelNamesMatch(actual, requested) {
  return normalizedInputChannelName(actual) === normalizedInputChannelName(requested);
}

function availableRoutingNames(api, property) {
  const value = parseRoutingDictionary(api.get(property), property);
  const entries = Array.isArray(value) ? value : Object.values(value);
  return entries.map(routingName).filter(Boolean);
}

// F7R gate fix: enumerating available routings is a large synchronous
// main-thread read, and gate flips re-request the same two dictionaries at
// bar-adjacent instants where Live is busiest — long enough to starve the
// launch trigger witnesses. A gate only ever flips between two known
// routings per track, so the parsed dictionaries are cached; any set
// read-back mismatch clears the cache and fails through the existing
// read-back guards.
const routingDictionaryCache = new Map();

function cachedAvailableRouting(track, api, property, source, direction) {
  const key = `${track.index}:${track.name}:${property}:${source}`;
  const cached = routingDictionaryCache.get(key);
  if (cached) return cached;
  const match = availableRouting(api, property, source, direction);
  routingDictionaryCache.set(key, match);
  return match;
}

function availableRouting(api, property, source, direction) {
  const value = parseRoutingDictionary(api.get(property), property);
  const entries = Array.isArray(value) ? value : Object.values(value);
  const exact = entries.find((entry) => (
    entry && (entry.identifier === source || entry.display_name === source)
  ));
  const match = exact || (direction === 'input channel'
    ? entries.find((entry) => entry && inputChannelNamesMatch(routingName(entry), source))
    : undefined);
  if (!match) {
    throw failure('routing.missing', `${direction} routing is unavailable: ${source}`, {
      direction,
      source,
    });
  }
  return match;
}

function setRoutingDictionary(api, property, routing) {
  const wrapped = { [property]: routing };
  const candidates = [
    JSON.stringify(wrapped),
    [JSON.stringify(wrapped)],
    JSON.stringify(routing),
  ];
  let lastError;
  for (const candidate of candidates) {
    try {
      api.set(property, candidate);
      const readback = parseRoutingDictionary(api.get(property), property);
      if (routingMatches(readback, routing)) return readback;
      lastError = failure('routing.readback', 'Live rejected the requested routing', {
        expected: routing,
        actual: readback,
      });
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError;
}

function deviceDescriptors(trackIndex, trackApi) {
  const devices = [];
  for (let deviceIndex = 0; deviceIndex < trackApi.getcount('devices'); deviceIndex += 1) {
    const deviceApi = live(`${trackPath(trackIndex)} devices ${deviceIndex}`);
    try {
      const parameters = [];
      for (let parameterIndex = 0; parameterIndex < deviceApi.getcount('parameters'); parameterIndex += 1) {
        const parameterApi = live(
          `${trackPath(trackIndex)} devices ${deviceIndex} parameters ${parameterIndex}`,
        );
        try {
          parameters.push({
            name: stringProperty(parameterApi, 'name'),
            originalName: stringProperty(parameterApi, 'original_name'),
            value: numberProperty(parameterApi, 'value'),
          });
        } finally {
          release(parameterApi);
        }
      }
      devices.push({
        name: stringProperty(deviceApi, 'name'),
        className: stringProperty(deviceApi, 'class_name'),
        classDisplayName: stringProperty(deviceApi, 'class_display_name'),
        parameters,
      });
    } finally {
      release(deviceApi);
    }
  }
  return devices;
}

// S2b: the first Instrument Rack on a track — the device whose class_name is
// InstrumentGroupDevice — with its chains by name, each chain's mute, and its
// chain_selector DeviceParameter (value over min..max). Null when the track
// holds none. S2R walk fix (2026-09-09): a sound is the one chain left
// unmuted, selector parked at 0. The selector alone cannot choose: which
// chains it reaches is each chain's Chain Select zone, Live's default zone
// sits at 0 (every chain sounds at 0, none anywhere else), and the LOM
// exposes no zone to read or write. Chain.mute it does expose, read back.
// Preset recall stays out (design note: unreliable).
const INSTRUMENT_RACK_CLASS = 'InstrumentGroupDevice';
const DRUM_RACK_CLASS = 'DrumGroupDevice';
// 2026-09-20 (the maintainer's rig): both Rack lookups take the first device of either
// class. A chooser built by dropping whole Drum Racks into one Rack's chain
// list works in Live — mute all but one and that kit plays across its pads —
// and a Drum Rack's chains carry `Chain.mute` like any other, so the chain
// walk matching `InstrumentGroupDevice` alone was a class name, not a
// capability. `variationRack` had accepted both since K2; the two lookups now
// agree by construction, where before a track holding a Drum Rack then an
// Instrument Rack drove chains from one device and variations from the other.
const RACK_CLASSES = new Set([INSTRUMENT_RACK_CLASS, DRUM_RACK_CLASS]);
// The one non-ARR track a Rack write may land on: the canonical Set's fixture
// host, whose two chains the conformance suite selects between and restores.
const RACK_FIXTURE_HOST = 'Rack Host';

function deviceClassSummary(trackIndex, trackApi) {
  const devices = [];
  for (let deviceIndex = 0; deviceIndex < trackApi.getcount('devices'); deviceIndex += 1) {
    const deviceApi = live(`${trackPath(trackIndex)} devices ${deviceIndex}`);
    try {
      devices.push({
        name: stringProperty(deviceApi, 'name'),
        className: stringProperty(deviceApi, 'class_name'),
      });
    } finally {
      release(deviceApi);
    }
  }
  return devices;
}

// 2026-09-25 (the maintainer's kits): a Drum Rack is a chooser only when a pad receives
// All Notes. His chooser `G-Modern Drums` saves every branch with
// ReceivingNote 0 (the file stores 128 - note, so 0 is past MIDI's range: All
// Notes), which is why the chosen kit plays across its own pads; a kit's pads
// each receive their own note, whether they hold a Simpler or a Selector Kit's
// wrapper Rack. A kit's pads are not sounds to choose, and listing them sent
// a 92-pad kit's every sample name through the bridge on each Source scan
// (adapter.response_too_large on two kits). DrumChain.in_note is the note a
// pad receives; anything outside 0..127 is All Notes.
function drumRackIsKit(devicePath, chainCount) {
  for (let chainIndex = 0; chainIndex < chainCount; chainIndex += 1) {
    const chainApi = live(`${devicePath} chains ${chainIndex}`);
    try {
      const note = numberProperty(chainApi, 'in_note');
      if (!(Number.isInteger(note) && note >= 0 && note <= 127)) return false;
    } finally {
      release(chainApi);
    }
  }
  return true;
}

function rackDescriptor(trackIndex, trackApi, devices = deviceClassSummary(trackIndex, trackApi)) {
  const deviceIndex = devices.findIndex(({ className }) => RACK_CLASSES.has(className));
  if (deviceIndex < 0) return null;
  const devicePath = `${trackPath(trackIndex)} devices ${deviceIndex}`;
  const deviceApi = live(devicePath);
  const chains = [];
  const chainStates = [];
  const drum = devices[deviceIndex].className === DRUM_RACK_CLASS;
  let kit = false;
  try {
    const chainCount = deviceApi.getcount('chains');
    kit = drum && drumRackIsKit(devicePath, chainCount);
    for (let chainIndex = 0; !kit && chainIndex < chainCount; chainIndex += 1) {
      const chainApi = live(`${devicePath} chains ${chainIndex}`);
      try {
        const name = stringProperty(chainApi, 'name');
        chains.push(name);
        chainStates.push({ name, muted: booleanProperty(chainApi, 'mute') });
      } finally {
        release(chainApi);
      }
    }
  } finally {
    release(deviceApi);
  }
  const selectorApi = live(`${devicePath} chain_selector`);
  try {
    return {
      device: { index: deviceIndex, ...devices[deviceIndex] },
      chains,
      chainStates,
      ...(drum ? { kit } : {}),
      selector: {
        value: numberProperty(selectorApi, 'value'),
        min: numberProperty(selectorApi, 'min'),
        max: numberProperty(selectorApi, 'max'),
      },
    };
  } finally {
    release(selectorApi);
  }
}

// A read on any track: the canonical Set's non-ARR `Rack Host` is what the
// conformance suite enumerates. Reports what it found when there is no Rack.
function rackChains(trackName) {
  const track = resolveTrack(trackName);
  return { track: trackName, ...requireRack(track) };
}

function requireRack(track) {
  const api = live(trackPath(track.index));
  try {
    const devices = deviceClassSummary(track.index, api);
    const rack = rackDescriptor(track.index, api, devices);
    if (!rack) {
      throw failure('rack.missing', `track holds no Instrument or Drum Rack: ${track.name}`, {
        track: track.name,
        devices,
      });
    }
    return rack;
  } finally {
    release(api);
  }
}

// The chain is a name the Rack shows: it is left unmuted and every other
// chain is muted, each mute written only when it differs and always read
// back; then the selector is parked at 0 (written only when it is elsewhere,
// read back) so Live's default zones reach every chain and the mutes alone
// decide. `null` unmutes every chain. The write lands only on an ARR- Source
// or the fixture host.
function setRackChain(trackName, chain) {
  if (trackName !== RACK_FIXTURE_HOST) requireArrangerName(trackName);
  const track = resolveTrack(trackName);
  const rack = requireRack(track);
  if (chain !== null && typeof chain !== 'string') {
    throw failure('rack.chain', 'rack chain must be a chain name or null', {
      track: trackName,
      chain,
    });
  }
  const index = chain === null ? -1 : rack.chains.indexOf(chain);
  if (chain !== null && index < 0) {
    throw failure('rack.chain_missing', `the Rack holds no chain named ${chain}`, {
      track: trackName,
      chain,
      chains: rack.chains,
    });
  }
  const devicePath = `${trackPath(track.index)} devices ${rack.device.index}`;
  const muted = [];
  for (let chainIndex = 0; chainIndex < rack.chains.length; chainIndex += 1) {
    const wanted = chain !== null && chainIndex !== index;
    const chainApi = live(`${devicePath} chains ${chainIndex}`);
    try {
      if (booleanProperty(chainApi, 'mute') !== wanted) chainApi.set('mute', wanted ? 1 : 0);
      const readback = booleanProperty(chainApi, 'mute');
      if (readback !== wanted) {
        throw failure('rack.mute_readback', 'a Rack chain mute did not read back', {
          track: trackName,
          chain: rack.chains[chainIndex],
          expected: wanted,
          actual: readback,
        });
      }
      muted.push(readback);
    } finally {
      release(chainApi);
    }
  }
  const selectorApi = live(`${devicePath} chain_selector`);
  try {
    if (numberProperty(selectorApi, 'value') !== 0) selectorApi.set('value', 0);
    const selector = assertReadback(
      numberProperty(selectorApi, 'value'),
      0,
      'rack.selector_readback',
      { track: trackName },
    );
    return { track: trackName, chain, chains: rack.chains, muted, selector };
  } finally {
    release(selectorApi);
  }
}

// T3 (2026-09-10): a named chain appended to an ARR- track's Instrument Rack,
// optionally holding one stock device, each step read back. The acceptance
// gate needs a Rack whose chains sound differently, and the canonical Set's
// `Rack Host` chains are empty. Whether Live 12.4.5 exposes
// RackDevice.insert_chain and Chain.insert_device is the capability this
// answers (docs/platform-capabilities.md).
function insertRackChain(trackName, chainName, deviceName) {
  requireArrangerName(trackName);
  if (typeof chainName !== 'string' || !chainName) {
    throw failure('rack.chain', 'a new chain needs a name', { track: trackName });
  }
  const track = resolveTrack(trackName);
  const before = requireRack(track);
  const devicePath = `${trackPath(track.index)} devices ${before.device.index}`;
  const deviceApi = live(devicePath);
  let count;
  try {
    deviceApi.call('insert_chain');
    count = deviceApi.getcount('chains');
  } finally {
    release(deviceApi);
  }
  if (count !== before.chains.length + 1) {
    throw failure('rack.chain_insert_readback', 'the Rack did not gain a chain', {
      track: trackName,
      before: before.chains.length,
      after: count,
    });
  }
  const chainApi = live(`${devicePath} chains ${count - 1}`);
  let devices = [];
  try {
    chainApi.set('name', chainName);
    assertReadback(stringProperty(chainApi, 'name'), chainName, 'rack.chain_name_readback', {
      track: trackName,
    });
    if (deviceName) {
      chainApi.call('insert_device', deviceName);
      for (let index = 0; index < chainApi.getcount('devices'); index += 1) {
        const chainDevice = live(`${devicePath} chains ${count - 1} devices ${index}`);
        try {
          devices.push(stringProperty(chainDevice, 'class_display_name') || stringProperty(chainDevice, 'name'));
        } finally {
          release(chainDevice);
        }
      }
      if (!devices.includes(deviceName)) {
        throw failure('rack.chain_device_readback', 'the chain did not take the device', {
          track: trackName,
          chain: chainName,
          deviceName,
          devices,
        });
      }
    }
  } finally {
    release(chainApi);
  }
  return { track: trackName, chain: chainName, devices, ...requireRack(resolveTrack(trackName)) };
}

function configureTrackForRecord(track, options, { compact = false } = {}) {
  const settings = options || {};
  const compactReadback = compact ? { name: track.name } : undefined;
  const api = live(trackPath(track.index));
  let volumeReadback;
  try {
    if (settings.inputRouting !== undefined) {
      let current = parseRoutingDictionary(api.get('input_routing_type'), 'input_routing_type');
      if (routingName(current) !== settings.inputRouting) {
        const input = cachedAvailableRouting(
          track,
          api,
          'available_input_routing_types',
          settings.inputRouting,
          'input',
        );
        current = setRoutingDictionary(api, 'input_routing_type', input);
        if (routingName(current) !== settings.inputRouting) routingDictionaryCache.clear();
      }
      if (compact) compactReadback.inputRouting = routingName(current);
    }
    if (settings.inputSubRouting !== undefined) {
      let current = parseRoutingDictionary(api.get('input_routing_channel'), 'input_routing_channel');
      if (!inputChannelNamesMatch(routingName(current), settings.inputSubRouting)) {
        const inputChannel = cachedAvailableRouting(
          track,
          api,
          'available_input_routing_channels',
          settings.inputSubRouting,
          'input channel',
        );
        current = setRoutingDictionary(api, 'input_routing_channel', inputChannel);
        if (!inputChannelNamesMatch(routingName(current), settings.inputSubRouting)) {
          routingDictionaryCache.clear();
        }
      }
      if (compact) compactReadback.inputSubRouting = routingName(current);
    }
    if (settings.outputRouting !== undefined) {
      let current = parseRoutingDictionary(api.get('output_routing_type'), 'output_routing_type');
      if (routingName(current) !== settings.outputRouting) {
        const output = cachedAvailableRouting(
          track,
          api,
          'available_output_routing_types',
          settings.outputRouting,
          'output',
        );
        current = setRoutingDictionary(api, 'output_routing_type', output);
        if (routingName(current) !== settings.outputRouting) routingDictionaryCache.clear();
      }
      if (compact) compactReadback.outputRouting = routingName(current);
    }
    if (settings.monitorState !== undefined) {
      if (!(settings.monitorState in MONITORING)) {
        throw failure('track.monitor', 'monitor state must be in, auto, or off', {
          state: settings.monitorState,
        });
      }
      if (numberProperty(api, 'current_monitoring_state') !== MONITORING[settings.monitorState]) {
        api.set('current_monitoring_state', MONITORING[settings.monitorState]);
      }
      const readback = assertReadback(
        numberProperty(api, 'current_monitoring_state'),
        MONITORING[settings.monitorState],
        'track.monitor_readback',
        { track: track.name },
      );
      if (compact) compactReadback.monitoringState = MONITORING_NAME[readback] || 'unknown';
    }
    if (settings.muted !== undefined) {
      assertBoolean(settings.muted, 'track.mute', 'muted');
      if (booleanProperty(api, 'mute') !== settings.muted) api.set('mute', settings.muted ? 1 : 0);
      const readback = assertReadback(
        booleanProperty(api, 'mute'),
        settings.muted,
        'track.mute_readback',
        { track: track.name },
      );
      if (compact) {
        compactReadback.muted = readback;
        compactReadback.thru = !readback;
      }
    }
  } finally {
    release(api);
  }
  if (settings.volume !== undefined) {
    if (!(typeof settings.volume === 'number' && Number.isFinite(settings.volume))) {
      throw failure('track.volume', 'track volume must be a finite number', {
        track: track.name,
        volume: settings.volume,
      });
    }
    const volume = live(`${trackPath(track.index)} mixer_device volume`);
    try {
      if (Math.abs(numberProperty(volume, 'value') - settings.volume) > EPSILON) {
        volume.set('value', settings.volume);
      }
      volumeReadback = assertReadback(
        numberProperty(volume, 'value'),
        settings.volume,
        'track.volume_readback',
        { track: track.name },
      );
    } finally {
      release(volume);
    }
  }
  const descriptor = compact ? compactReadback : trackDescriptorForRecord(track);
  return settings.volume === undefined ? descriptor : { ...descriptor, volume: volumeReadback };
}

function configureTrack(trackName, options) {
  return configureTrackForRecord(resolveTrack(trackName), options);
}

function ensureStockDevice(trackName, deviceName) {
  requireArrangerName(trackName);
  if (typeof deviceName !== 'string' || !deviceName) {
    throw failure('device.name', 'stock device name must be non-empty', { track: trackName });
  }
  const before = resolveTrack(trackName);
  const beforeApi = live(trackPath(before.index));
  let beforeDevices;
  try {
    beforeDevices = deviceDescriptors(before.index, beforeApi);
    const existing = beforeDevices.find((device) => (
      device.classDisplayName === deviceName || device.name === deviceName
    ));
    if (existing) return { ...existing, inserted: false };
    beforeApi.call('insert_device', deviceName);
  } finally {
    release(beforeApi);
  }
  const after = resolveTrack(trackName);
  const afterApi = live(trackPath(after.index));
  try {
    const devices = deviceDescriptors(after.index, afterApi);
    const inserted = devices.find((device) => (
      device.classDisplayName === deviceName || device.name === deviceName
    ));
    if (!inserted || devices.length !== beforeDevices.length + 1) {
      throw failure('device.insert_readback', 'stock device insertion read-back did not match', {
        track: trackName,
        deviceName,
        beforeCount: beforeDevices.length,
        afterCount: devices.length,
      });
    }
    return { ...inserted, inserted: true };
  } finally {
    release(afterApi);
  }
}

function configureTracks(specs) {
  if (!Array.isArray(specs)) {
    throw failure('track.configurations', 'bulk track configuration requires an array');
  }
  const records = provisioningTrackRecords();
  const names = [];
  return specs.map((spec) => {
    if (!spec || typeof spec !== 'object') {
      throw failure('track.configuration', 'bulk track configuration is invalid');
    }
    requireProvisionName(spec.name);
    if (names.indexOf(spec.name) !== -1) {
      throw failure('track.duplicate', `bulk track configuration repeats: ${spec.name}`, {
        track: spec.name,
      });
    }
    names.push(spec.name);
    const matches = records.filter(({ name }) => name === spec.name);
    if (matches.length === 0) {
      throw failure('track.missing', `track does not exist: ${spec.name}`, { track: spec.name });
    }
    if (matches.length > 1) {
      throw failure('track.ambiguous', `track name is not unique: ${spec.name}`, {
        track: spec.name,
      });
    }
    assertRecordName(matches[0], spec.name);
    return configureTrackForRecord(matches[0], spec, { compact: true });
  });
}

function getSlots(requests) {
  if (!Array.isArray(requests)) {
    throw failure('slot.requests', 'bulk slot read-back requires an array');
  }
  const records = provisioningTrackRecords();
  return requests.map((request) => {
    if (!request || typeof request !== 'object') {
      throw failure('slot.request', 'bulk slot read-back request is invalid');
    }
    requireProvisionName(request.track);
    assertSlotIndex(request.slot);
    const matches = records.filter(({ name }) => name === request.track);
    if (matches.length === 0) {
      throw failure('track.missing', `track does not exist: ${request.track}`, {
        track: request.track,
      });
    }
    if (matches.length > 1) {
      throw failure('track.ambiguous', `track name is not unique: ${request.track}`, {
        track: request.track,
      });
    }
    assertRecordName(matches[0], request.track);
    return getSlotForRecord(matches[0], request.slot);
  });
}

// V1b: the routing lists are every available Live input routing NAME, per track.
// preflight.js, provision.js and binding.js inspect all 27 rig tracks and never
// read them; only the Source scan and the editor do. Shipping them for every
// track is what crossed the Max message ceiling on 2026-09-06.
function inspectTracks(names, options) {
  const routings = Boolean(options && options.routings);
  // S2b: the Rack walk is opt-in like the routing lists; only the Source
  // refresh reads it.
  const rack = Boolean(options && options.rack);
  // K5: the Source refresh's variation summary — the first Instrument or Drum
  // Rack's count, selection and mapping, null for a track with no Rack.
  const variations = Boolean(options && options.variations);
  if (!Array.isArray(names)) {
    throw failure('track.requests', 'bulk track read-back requires an array');
  }
  const records = provisioningTrackRecords();
  const requested = [];
  return names.map((name) => {
    requireProvisionName(name);
    if (requested.indexOf(name) !== -1) {
      throw failure('track.duplicate', `bulk track read-back repeats: ${name}`, { track: name });
    }
    requested.push(name);
    const matches = records.filter((record) => record.name === name);
    if (matches.length === 0) {
      throw failure('track.missing', `track does not exist: ${name}`, { track: name });
    }
    if (matches.length > 1) {
      throw failure('track.ambiguous', `track name is not unique: ${name}`, { track: name });
    }
    assertRecordName(matches[0], name);
    const descriptor = trackConfigurationForRecord(matches[0]);
    if (!routings) {
      delete descriptor.availableInputRoutings;
      delete descriptor.availableInputSubRoutings;
    }
    const api = live(trackPath(matches[0].index));
    try {
      return {
        ...descriptor,
        armed: booleanProperty(api, 'arm'),
        canBeArmed: booleanProperty(api, 'can_be_armed'),
        isFrozen: booleanProperty(api, 'is_frozen'),
        ...(rack ? { rack: rackDescriptor(matches[0].index, api) } : {}),
        ...(variations ? { variations: variationSummary(name), firstDevice: firstDeviceSummary(matches[0].index, api) } : {}),
      };
    } finally {
      release(api);
    }
  });
}

function getTrackMeter(trackName) {
  const track = resolveTrack(trackName);
  const api = live(trackPath(track.index));
  try {
    return {
      track: trackName,
      input: numberProperty(api, 'input_meter_level'),
      output: numberProperty(api, 'output_meter_level'),
      outputLeft: numberProperty(api, 'output_meter_left'),
      outputRight: numberProperty(api, 'output_meter_right'),
    };
  } finally {
    release(api);
  }
}

function armTrackForRecord(track, armed) {
  assertBoolean(armed, 'track.arm', 'arm');
  const api = live(trackPath(track.index));
  try {
    if (booleanProperty(api, 'arm') !== armed) api.set('arm', armed ? 1 : 0);
    return assertReadback(booleanProperty(api, 'arm'), armed, 'track.arm_readback', {
      track: track.name,
    });
  } finally {
    release(api);
  }
}

function armTracks(trackNames, armed) {
  if (!Array.isArray(trackNames)) {
    throw failure('track.names', 'bulk arm requires a track-name array');
  }
  if (new Set(trackNames).size !== trackNames.length) {
    throw failure('track.duplicate', 'bulk arm repeats a track name');
  }
  return trackNames.map((trackName) => ({
    track: trackName,
    armed: armTrackForRecord(resolveTrack(trackName), armed),
  }));
}

function provisionTracks(specs) {
  if (!Array.isArray(specs)) {
    throw failure('provision.specs', 'bulk provisioning requires a track specification array');
  }
  const records = provisioningTrackRecords();
  const requestedNames = [];
  for (const spec of specs) {
    if (!spec || typeof spec !== 'object') {
      throw failure('provision.spec', 'bulk provisioning track specification is invalid');
    }
    requireProvisionName(spec.name);
    if (spec.type !== 'audio' && spec.type !== 'midi') {
      throw failure('track.type', 'provisioned track type must be audio or midi', {
        track: spec.name,
        type: spec.type,
      });
    }
    const stopSlots = spec.stopSlots ?? (spec.stopSlot === undefined ? [] : [spec.stopSlot]);
    if (!Array.isArray(stopSlots)) {
      throw failure('provision.stop_slots', 'bulk provisioning Stop rows must be an array', {
        track: spec.name,
      });
    }
    stopSlots.forEach(assertSlotIndex);
    if (requestedNames.indexOf(spec.name) !== -1) {
      throw failure('track.duplicate', `bulk provisioning name is repeated: ${spec.name}`, {
        track: spec.name,
      });
    }
    requestedNames.push(spec.name);
    const matches = records.filter((record) => record.name === spec.name);
    if (matches.length > 1) {
      throw failure('track.ambiguous', `track name is not unique: ${spec.name}`, { track: spec.name });
    }
    if (matches.length === 1) {
      assertRecordName(matches[0], spec.name);
      const existing = trackSummaryForRecord(matches[0]);
      if (existing.type !== spec.type) {
        throw failure('track.type', 'existing provisioned track has the wrong type', {
          track: spec.name,
          expected: spec.type,
          actual: existing.type,
        });
      }
    }
  }

  // Create the complete requested topology before configuring any routing.
  // Live does not expose a just-requested destination as an available routing
  // until that destination track exists, and fixed-Rig tracks intentionally
  // route to peers in this same request.
  const createdNames = [];
  for (const spec of specs) {
    let matches = records.filter((record) => record.name === spec.name);
    if (matches.length === 0) {
      const descriptor = createTrack(spec.name, spec.type, {
        allowShowPrint: spec.name === SHOW_PRINT_TRACK,
        knownUnique: true,
      });
      records.push({ index: descriptor.index, name: spec.name });
      createdNames.push(spec.name);
    }
  }

  const results = [];
  for (const spec of specs) {
    const matches = records.filter((record) => record.name === spec.name);
    const configured = configureTrackForRecord(matches[0], {
      ...(spec.inputRouting === undefined ? {} : { inputRouting: spec.inputRouting }),
      ...(spec.inputSubRouting === undefined ? {} : { inputSubRouting: spec.inputSubRouting }),
      ...(spec.outputRouting === undefined ? {} : { outputRouting: spec.outputRouting }),
      monitorState: spec.monitorState,
      muted: spec.muted,
    });
    const armed = armTrackForRecord(matches[0], spec.armed);
    const stopSlots = spec.stopSlots ?? (spec.stopSlot === undefined ? [] : [spec.stopSlot]);
    const slots = stopSlots.map((stopSlot) => getSlotForRecord(matches[0], stopSlot));
    results.push({
      created: createdNames.indexOf(spec.name) !== -1,
      track: { ...configured, armed },
      slots,
      ...(slots.length === 1 ? { slot: slots[0] } : {}),
      ...(spec.thru === undefined ? {} : { thru: !configured.muted }),
    });
  }
  return results;
}

function configureAudioTrack(trackName, source) {
  return configureTrack(trackName, { inputRouting: source, monitorState: 'off' });
}

function setInputGate(trackName, options) {
  const settings = options || {};
  assertBoolean(settings.enabled, 'input_gate.enabled', 'input gate enabled');
  const idleInputRouting = settings.idleInputRouting || 'No Input';
  if (settings.enabled && (typeof settings.captureInputRouting !== 'string'
    || !settings.captureInputRouting)) {
    throw failure('input_gate.route', 'enabled input gate requires a capture input route', {
      track: trackName,
    });
  }
  // Compact read-back: the gate is timing-critical (it rides the FIFO next
  // to guarded launches), so skip the full track-descriptor re-read — the
  // caller verifies routing and monitoring from the compact fields.
  const readback = configureTrackForRecord(resolveTrack(trackName), {
    inputRouting: settings.enabled ? settings.captureInputRouting : idleInputRouting,
    ...(settings.enabled && settings.captureInputSubRouting
      ? { inputSubRouting: settings.captureInputSubRouting }
      : {}),
    monitorState: 'in',
  }, { compact: true });
  return {
    track: trackName,
    enabled: settings.enabled,
    inputRouting: readback.inputRouting,
    inputSubRouting: readback.inputSubRouting,
    monitoringState: readback.monitoringState,
  };
}

// Every track whose playing slot is recording, armed or not (an implicitly
// armed selected track reads `arm` false). Read only on a refused off.
function recordingTrackNames() {
  return trackRecords().filter((record) => {
    const api = live(trackPath(record.index));
    try {
      const playingSlot = numberProperty(api, 'playing_slot_index');
      if (!(Number.isInteger(playingSlot) && playingSlot >= 0)) return false;
      const slotApi = live(slotPath(record.index, playingSlot));
      try {
        return booleanProperty(slotApi, 'has_clip') && booleanProperty(slotApi, 'is_recording');
      } finally {
        release(slotApi);
      }
    } finally {
      release(api);
    }
  }).map((record) => record.name);
}

function setTracksThru(trackNames, enabled) {
  if (!Array.isArray(trackNames) || trackNames.some((name) => typeof name !== 'string' || !name)) {
    throw failure('track.names', 'track names must be a non-empty string array');
  }
  assertBoolean(enabled, 'track.thru', 'thru');
  const records = trackRecords();
  return trackNames.map((trackName) => {
    const matches = records.filter(({ name }) => name === trackName);
    if (matches.length === 0) {
      throw failure('track.missing', `track does not exist: ${trackName}`, { track: trackName });
    }
    if (matches.length > 1) {
      throw failure('track.ambiguous', `track name is not unique: ${trackName}`, { track: trackName });
    }
    const api = live(trackPath(matches[0].index));
    try {
      api.set('mute', enabled ? 0 : 1);
      const muted = assertReadback(
        booleanProperty(api, 'mute'),
        !enabled,
        'track.thru_readback',
        { track: trackName },
      );
      return { track: trackName, thru: !muted };
    } finally {
      release(api);
    }
  });
}

function mixerParameter(trackName, target) {
  const track = resolveTrack(trackName);
  const normalized = target.toLowerCase();
  const child = normalized === 'volume' ? 'volume'
    : normalized === 'pan' ? 'panning'
      : normalized === 'activator' || normalized === 'track' ? 'song_track_activator'
        : undefined;
  if (!child) return undefined;
  return live(`${trackPath(track.index)} mixer_device ${child}`);
}

function findDeviceParameter(trackName, deviceName, parameterName) {
  const track = resolveTrack(trackName);
  const trackApi = live(trackPath(track.index));
  try {
    for (let deviceIndex = 0; deviceIndex < trackApi.getcount('devices'); deviceIndex += 1) {
      const deviceApi = live(`${trackPath(track.index)} devices ${deviceIndex}`);
      try {
        if (stringProperty(deviceApi, 'name') !== deviceName) continue;
        for (let parameterIndex = 0; parameterIndex < deviceApi.getcount('parameters'); parameterIndex += 1) {
          const parameterApi = live(
            `${trackPath(track.index)} devices ${deviceIndex} parameters ${parameterIndex}`,
          );
          const originalName = stringProperty(parameterApi, 'original_name');
          const displayName = stringProperty(parameterApi, 'name');
          if (originalName === parameterName || displayName === parameterName) return parameterApi;
          release(parameterApi);
        }
      } finally {
        release(deviceApi);
      }
    }
  } finally {
    release(trackApi);
  }
  throw failure('param.missing', `parameter does not exist: ${trackName}/${deviceName}/${parameterName}`, {
    track: trackName,
    device: deviceName,
    parameter: parameterName,
  });
}

// S3c: automation reaches Main, a track's sends and its Instrument Rack's
// macros. A send is named by the Set's own return track (the rig provisions
// none) and found by its position in `return_tracks`; a macro is a Rack
// parameter whose original_name is `Macro N` (N within the visible count),
// named as the performer named it. Hypothesis proved at the S3c semantics
// boot (core/adapter/conformance.js).
const MASTER_VOLUME_PATH = 'live_set master_track mixer_device volume';
const MACRO_ORIGINAL_NAME = /^Macro (\d+)$/u;
// Live reads a return's name back with its letter, `C-<name>` (S3c boot 1);
// the performer names the return without it.
const RETURN_LETTER = /^[A-Z]-/u;

function returnName(api) {
  return stringProperty(api, 'name').replace(RETURN_LETTER, '');
}

function returnTrackNames() {
  const names = [];
  for (let index = 0; index < song().getcount('return_tracks'); index += 1) {
    const api = live(`live_set return_tracks ${index}`);
    try {
      names.push(returnName(api));
    } finally {
      release(api);
    }
  }
  return names;
}

function sendParameterPath(trackName, returnName) {
  const track = resolveTrack(trackName);
  const index = returnTrackNames().indexOf(returnName);
  if (index < 0) {
    throw failure(
      'param.missing',
      `${trackName} · Send · ${returnName}: the Set has no return named ${returnName}`,
      { track: trackName, send: returnName },
    );
  }
  return `${trackPath(track.index)} mixer_device sends ${index}`;
}

// The macros of a track's first Instrument Rack, up to its visible count, by
// their current names. None when the track holds no Rack.
function rackMacros(track) {
  const trackApi = live(trackPath(track.index));
  let rackIndex = -1;
  try {
    rackIndex = deviceClassSummary(track.index, trackApi)
      .findIndex(({ className }) => className === INSTRUMENT_RACK_CLASS);
  } finally {
    release(trackApi);
  }
  if (rackIndex < 0) return [];
  const devicePath = `${trackPath(track.index)} devices ${rackIndex}`;
  const deviceApi = live(devicePath);
  const macros = [];
  try {
    const visible = numberProperty(deviceApi, 'visible_macro_count');
    for (let index = 0; index < deviceApi.getcount('parameters'); index += 1) {
      const path = `${devicePath} parameters ${index}`;
      const parameterApi = live(path);
      try {
        const macro = MACRO_ORIGINAL_NAME.exec(stringProperty(parameterApi, 'original_name'));
        if (macro && Number(macro[1]) <= visible) {
          macros.push({ name: stringProperty(parameterApi, 'name'), path });
        }
      } finally {
        release(parameterApi);
      }
    }
  } finally {
    release(deviceApi);
  }
  return macros;
}

// K2 (2026-09-15): a Rack's macro variations. The first Instrument or Drum
// Rack on a track, read on any track: `variation_count`,
// `selected_variation_index`, `has_macro_mappings` and the visible macros.
// A recall writes the index, reads it back, calls recall_selected_variation
// and reads the macros again; the caller compares them with the saved Set.
// Live recalls only mapped macros (bridge probe, 2026-09-15: an unmapped stock
// Drum Rack stored and indexed two variations and moved no macro), and the
// LOM exposes neither variation names nor snapshot values.
//
// The class set lives beside the chain walk (RACK_CLASSES), which has matched
// the same two since 2026-09-20; one definition keeps the two lookups from
// drifting apart and picking different devices off one track.
// The one non-ARR track a variation recall may land on: the canonical Set's
// copy of the Drum Machine Selector Kit (K1), which conformance recalls and
// restores.
const KIT_FIXTURE_HOST = 'Kit Host';

function variationRack(trackName) {
  const track = resolveTrack(trackName);
  const trackApi = live(trackPath(track.index));
  let devices;
  try {
    devices = deviceClassSummary(track.index, trackApi);
  } finally {
    release(trackApi);
  }
  const index = devices.findIndex(({ className }) => RACK_CLASSES.has(className));
  if (index < 0) {
    throw failure('rack.missing', `${trackName} holds no Instrument or Drum Rack`, { track: trackName, devices });
  }
  return { track, index, device: devices[index], devicePath: `${trackPath(track.index)} devices ${index}` };
}

function rackVariationState(trackName, rack) {
  const deviceApi = live(rack.devicePath);
  try {
    const visible = numberProperty(deviceApi, 'visible_macro_count');
    const macros = [];
    for (let index = 0; index < deviceApi.getcount('parameters'); index += 1) {
      const parameterApi = live(`${rack.devicePath} parameters ${index}`);
      try {
        const macro = MACRO_ORIGINAL_NAME.exec(stringProperty(parameterApi, 'original_name'));
        if (macro && Number(macro[1]) <= visible) {
          macros.push({
            index: Number(macro[1]) - 1,
            name: stringProperty(parameterApi, 'name'),
            value: numberProperty(parameterApi, 'value'),
          });
        }
      } finally {
        release(parameterApi);
      }
    }
    return {
      track: trackName,
      device: { index: rack.index, ...rack.device },
      variationCount: numberProperty(deviceApi, 'variation_count'),
      selectedVariationIndex: numberProperty(deviceApi, 'selected_variation_index'),
      hasMacroMappings: booleanProperty(deviceApi, 'has_macro_mappings'),
      macros,
    };
  } finally {
    release(deviceApi);
  }
}

// K7: the track's first device by name and class, so an editor card is named
// by what is loaded (the Rack or instrument), null for an empty track.
function firstDeviceSummary(trackIndex, trackApi) {
  if (trackApi.getcount('devices') === 0) return null;
  const deviceApi = live(`${trackPath(trackIndex)} devices 0`);
  try {
    return { name: stringProperty(deviceApi, 'name'), className: stringProperty(deviceApi, 'class_name') };
  } finally {
    release(deviceApi);
  }
}

function variationSummary(trackName) {
  let rack;
  try {
    rack = variationRack(trackName);
  } catch (error) {
    if (error && error.code === 'rack.missing') return null;
    throw error;
  }
  const deviceApi = live(rack.devicePath);
  try {
    return {
      device: { index: rack.index, ...rack.device },
      variationCount: numberProperty(deviceApi, 'variation_count'),
      selectedVariationIndex: numberProperty(deviceApi, 'selected_variation_index'),
      hasMacroMappings: booleanProperty(deviceApi, 'has_macro_mappings'),
    };
  } finally {
    release(deviceApi);
  }
}

function rackVariations(trackName) {
  return rackVariationState(trackName, variationRack(trackName));
}

function recallRackVariation(trackName, index) {
  if (trackName !== KIT_FIXTURE_HOST) requireArrangerName(trackName);
  const rack = variationRack(trackName);
  const deviceApi = live(rack.devicePath);
  try {
    const count = numberProperty(deviceApi, 'variation_count');
    if (!Number.isInteger(index) || index < 0 || index >= count) {
      throw failure('rack.variation_missing', `${trackName} has no variation ${index}`, {
        track: trackName, index, variationCount: count,
      });
    }
    deviceApi.set('selected_variation_index', index);
    const selected = numberProperty(deviceApi, 'selected_variation_index');
    if (selected !== index) {
      throw failure('rack.variation_readback', 'selected variation read-back did not match', {
        track: trackName, expected: index, actual: selected,
      });
    }
    deviceApi.call('recall_selected_variation');
  } finally {
    release(deviceApi);
  }
  return { index, ...rackVariationState(trackName, rack) };
}

function macroParameterPath(trackName, macroName) {
  const found = rackMacros(resolveTrack(trackName)).find(({ name }) => name === macroName);
  if (!found) {
    throw failure(
      'param.missing',
      `${trackName} · Macro · ${macroName}: the Rack has no macro named ${macroName}`,
      { track: trackName, macro: macroName },
    );
  }
  return found.path;
}

function readParameterValue(path) {
  const api = live(path);
  try {
    return numberProperty(api, 'value');
  } finally {
    release(api);
  }
}

function automationTargets(trackName) {
  if (trackName === 'Main') {
    return { track: 'Main', volume: { target: 'Main/volume', value: readParameterValue(MASTER_VOLUME_PATH) } };
  }
  const track = resolveTrack(trackName);
  const mixer = `${trackPath(track.index)} mixer_device`;
  return {
    track: trackName,
    volume: { target: `${trackName}/volume`, value: readParameterValue(`${mixer} volume`) },
    pan: { target: `${trackName}/pan`, value: readParameterValue(`${mixer} panning`) },
    sends: returnTrackNames().map((name, index) => ({
      name, target: `${trackName}/send/${name}`, value: readParameterValue(`${mixer} sends ${index}`),
    })),
    macros: rackMacros(track).map(({ name, path }) => ({
      name, target: `${trackName}/macro/${name}`, value: readParameterValue(path),
    })),
  };
}

function invalidateReturnPaths() {
  for (const [path, api] of [...liveCache.entries()]) {
    if (!path.startsWith('live_set return_tracks') && !path.includes('mixer_device sends')) continue;
    liveCache.delete(path);
    forceRelease(api);
  }
}

// S3c: the conformance suite's own return track, ARR- named, made and
// removed by name so the send assertion never touches the Set's returns.
function createReturnTrack(name) {
  requireArrangerName(name);
  song().call('create_return_track');
  invalidateReturnPaths();
  const index = song().getcount('return_tracks') - 1;
  const api = live(`live_set return_tracks ${index}`);
  try {
    api.set('name', name);
    assertReadback(returnName(api), name, 'return.name_readback', { name });
  } finally {
    release(api);
  }
  return { name, index };
}

function deleteReturnTrackByName(name) {
  requireArrangerName(name);
  const names = returnTrackNames();
  const index = names.indexOf(name);
  if (index < 0 || names.lastIndexOf(name) !== index) {
    throw failure('return.missing', `no single return track named ${name}`, { name, returns: names });
  }
  song().call('delete_return_track', index);
  invalidateReturnPaths();
  assertReadback(returnTrackNames().includes(name), false, 'return.delete_readback', { name });
  return true;
}

function resolveParameter(target, deviceOn) {
  if (typeof target !== 'string' || !target) {
    throw failure(deviceOn ? 'device.target' : 'param.target', 'target must be non-empty');
  }
  const parts = target.split('/');
  if (!deviceOn && parts.length === 2 && parts[0] === 'Main' && parts[1].toLowerCase() === 'volume') {
    return live(MASTER_VOLUME_PATH);
  }
  if (!deviceOn && parts.length >= 3 && parts[1] === 'send') {
    return live(sendParameterPath(parts[0], parts.slice(2).join('/')));
  }
  if (!deviceOn && parts.length >= 3 && parts[1] === 'macro') {
    return live(macroParameterPath(parts[0], parts.slice(2).join('/')));
  }
  if (parts.length === 2) {
    const parameter = mixerParameter(parts[0], parts[1]);
    if (parameter) return parameter;
  }
  // PFR housekeeping (2026-09-09): a device parameter's own name may hold a
  // slash ("Pause / Resume" since V7), so everything after Track/Device is
  // the parameter name.
  if (parts.length >= 3) {
    return findDeviceParameter(parts[0], parts[1], deviceOn ? 'Device On' : parts.slice(2).join('/'));
  }
  throw failure(deviceOn ? 'device.target' : 'param.target', 'target must be Track/Parameter or Track/Device/Parameter', {
    target,
  });
}

const operations = {
  // PFR (2026-09-08): what Live holds between one Start and the next. Two
  // failed Starts at the rig and two on the harness Set each followed a
  // Panic; Live's beat then sat at 0 for one bar after start_playing before
  // moving, so the play read-back timed out and the transition rolled back.
  // This reads the count-in and record flags of the Song and the launch
  // state of every ARR- track so the probe can name what a Panic leaves.
  getLaunchDiagnostics() {
    const api = song();
    const tracks = [];
    // Series CY4 (2026-09-22): the resolve cache's names (count-guarded),
    // not a re-read of every track's name on every diagnostic.
    for (const record of provisioningTrackRecords()) {
      if (!record.name.startsWith('ARR-')) continue;
      const trackApi = live(trackPath(record.index));
      try {
        tracks.push({
          name: record.name,
          arm: booleanProperty(trackApi, 'arm'),
          playingSlotIndex: numberProperty(trackApi, 'playing_slot_index'),
          firedSlotIndex: numberProperty(trackApi, 'fired_slot_index'),
        });
      } finally {
        release(trackApi);
      }
    }
    // Take traces (2026-09-19): the Set-level knobs a bad run could differ
    // on, and what the bridge still holds. `selectedTrack` is what Push and
    // the Launchpad follow.
    let selectedTrack = null;
    try {
      const viewApi = live('live_set view');
      try {
        const selected = viewApi.get('selected_track');
        const selectedId = Number(Array.isArray(selected) ? selected[1] : selected);
        if (Number.isFinite(selectedId) && selectedId > 0) {
          const selectedApi = live(`id ${selectedId}`);
          try {
            selectedTrack = stringProperty(selectedApi, 'name');
          } finally {
            release(selectedApi);
          }
        }
      } finally {
        release(viewApi);
      }
    } catch {
      selectedTrack = null;
    }
    return {
      isPlaying: booleanProperty(api, 'is_playing'),
      isCountingIn: booleanProperty(api, 'is_counting_in'),
      countInDuration: numberProperty(api, 'count_in_duration'),
      sessionRecord: booleanProperty(api, 'session_record'),
      recordMode: booleanProperty(api, 'record_mode'),
      clipTriggerQuantization: numberProperty(api, 'clip_trigger_quantization'),
      currentSongTime: numberProperty(api, 'current_song_time'),
      selectedTrack,
      deferredHolds: [...deferredHolds.values()],
      tracks,
    };
  },

  // 2026-09-19: revoke every held record; each hold rejects with
  // slot.launch_revoked at its next poll (a quarter second at most).
  revokeDeferredHolds(reason) {
    return { revoked: revokeDeferredHolds(reason) };
  },

  // Take traces (2026-09-19): what a recorded clip holds - how many notes,
  // where the first and last sit, and a sample - so the journal names which
  // lane got which notes and when, instead of a reader looking at Live.
  getClipNotes(trackName, slot, options) {
    const track = resolveTrack(trackName);
    const before = getSlotForRecord(track, slot);
    if (!before.hasClip) return { track: trackName, slot, hasClip: false, count: 0, notes: [] };
    const limit = Math.max(1, Math.min(64, Number(options?.limit) || 24));
    const clipApi = live(`${slotPath(track.index, slot)} clip`);
    try {
      const notes = readNotesExtended(clipApi, before.lengthBeats)
        .map((note) => ({ pitch: Number(note.pitch), start: Number(note.start_time), duration: Number(note.duration) }))
        .filter((note) => Number.isFinite(note.pitch) && Number.isFinite(note.start))
        .sort((a, b) => a.start - b.start || a.pitch - b.pitch);
      return {
        track: trackName,
        slot,
        hasClip: true,
        name: before.name,
        lengthBeats: before.lengthBeats,
        count: notes.length,
        first: notes[0]?.start ?? null,
        last: notes.at(-1)?.start ?? null,
        notes: notes.slice(0, limit).map(({ pitch, start, duration }) => [pitch, Number(start.toFixed(3)), Number(duration.toFixed(3))]),
      };
    } finally {
      release(clipApi);
    }
  },

  // Take traces (2026-09-19): what the bridge is still holding, read-only.
  getDeferredHolds() {
    return {
      songTime: numberProperty(song(), 'current_song_time'),
      holds: [...deferredHolds.values()],
    };
  },

  // Take traces (2026-09-19): one read per track of what a performer would
  // hear — MIDI arriving (input meter), sound leaving (output meter), and the
  // three switches between them. Sampled by the runtime for a short window
  // after a capture gate opens; a bass that reads "All Ins, unmuted,
  // monitoring in" and still shows no input for a beat is Live settling the
  // route, and shows here as exactly that.
  getTrackMeters(trackNames) {
    if (!Array.isArray(trackNames)) {
      throw failure('track.requests', 'meter read requires an array of track names');
    }
    const songTime = numberProperty(song(), 'current_song_time');
    const faderValue = (mixerPath) => {
      const volumeApi = live(`${mixerPath} volume`);
      try {
        return numberProperty(volumeApi, 'value');
      } finally {
        release(volumeApi);
      }
    };
    const tracks = trackNames.map((trackName) => {
      // Rig walk 2026-09-19 (second pass): the Source's own meters showed
      // sound leaving while the performer heard none, so the window also
      // reads the way down to the speakers — the Master by name, every
      // track's fader and its solo state.
      if (trackName === 'Master') {
        const api = live('live_set master_track');
        try {
          return {
            track: 'Master',
            output: numberProperty(api, 'output_meter_level'),
            volume: faderValue('live_set master_track mixer_device'),
          };
        } finally {
          release(api);
        }
      }
      const track = resolveTrack(trackName);
      const api = live(trackPath(track.index));
      try {
        return {
          track: trackName,
          input: numberProperty(api, 'input_meter_level'),
          output: numberProperty(api, 'output_meter_level'),
          muted: booleanProperty(api, 'mute'),
          solo: booleanProperty(api, 'solo'),
          mutedViaSolo: booleanProperty(api, 'muted_via_solo'),
          volume: faderValue(`${trackPath(track.index)} mixer_device`),
          monitoring: MONITORING_NAME[numberProperty(api, 'current_monitoring_state')] ?? null,
          inputRouting: routingName(parseRoutingDictionary(api.get('input_routing_type'), 'input_routing_type')),
          armed: booleanProperty(api, 'arm'),
          playingSlotIndex: numberProperty(api, 'playing_slot_index'),
          firedSlotIndex: numberProperty(api, 'fired_slot_index'),
        };
      } finally {
        release(api);
      }
    });
    return { songTime, tracks };
  },

  // PF1: what this bridge knows about its own cost. The tempo read is the one
  // fixed trivial call, timed here rather than inferred from a runtime
  // round-trip so the number is Live's answer and nothing else.
  getDiagnostics() {
    const api = song();
    const startedAt = nowMs();
    for (let sample = 0; sample < TEMPO_READ_SAMPLES; sample += 1) numberProperty(api, 'tempo');
    const totalMs = nowMs() - startedAt;
    return {
      liveObjectsHeld,
      liveObjectsCreated,
      liveObjectsCached: liveCache.size,
      liveCacheHits,
      calls: adapterCalls,
      tempoReadMs: Number((totalMs / TEMPO_READ_SAMPLES).toFixed(4)),
      tempoReadSamples: TEMPO_READ_SAMPLES,
      tempoReadTotalMs: Number(totalMs.toFixed(3)),
    };
  },

  // T2 (2026-09-10): no undo steps. PF2 called Song.begin_undo_step and
  // end_undo_step; Live 12.4.5 has neither (docs/platform-capabilities.md),
  // and every call logged an error to Live's log.

  // PF2 diagnosis: churn one kind of call in isolation so the probe can tell
  // which kind makes Live's answers slower. `reads` is the control; `objects`
  // creates and releases a live_set object per call; `sets` writes the tempo
  // alternating between two values (real edits); `setsSame` writes the same
  // value every time (what a re-provision mostly does).
  churnLiveCalls(kind, count) {
    if (!(Number.isInteger(count) && count > 0 && count <= 20000)) {
      throw failure('diagnostics.churn_count', 'churn count must be an integer from 1 to 20000', { count });
    }
    const api = song();
    const tempo = numberProperty(api, 'tempo');
    const startedAt = nowMs();
    if (kind === 'reads') {
      for (let i = 0; i < count; i += 1) numberProperty(api, 'tempo');
    } else if (kind === 'objects') {
      // Past the cache on purpose: this measures creation, which is the cost.
      for (let i = 0; i < count; i += 1) forceRelease(createLiveApi(() => {}, 'live_set'));
    } else if (kind === 'sets') {
      for (let i = 0; i < count; i += 1) api.set('tempo', i % 2 ? tempo + 0.5 : tempo);
      api.set('tempo', tempo);
    } else if (kind === 'setsSame') {
      for (let i = 0; i < count; i += 1) api.set('tempo', tempo);
    } else {
      throw failure('diagnostics.churn_kind', 'churn kind must be reads, objects, sets or setsSame', { kind });
    }
    const totalMs = nowMs() - startedAt;
    assertReadback(numberProperty(api, 'tempo'), tempo, 'transport.tempo_readback', {}, TEMPO_EPSILON);
    return {
      kind,
      count,
      totalMs: Number(totalMs.toFixed(3)),
      perCallMs: Number((totalMs / count).toFixed(4)),
      liveObjectsHeld,
      liveObjectsCreated,
    };
  },

  getTransport() {
    const api = song();
    return {
      isPlaying: booleanProperty(api, 'is_playing'),
      tempo: numberProperty(api, 'tempo'),
      sigNum: numberProperty(api, 'signature_numerator'),
      sigDen: numberProperty(api, 'signature_denominator'),
    };
  },

  setTempo(tempo) {
    if (!(Number.isFinite(tempo) && tempo > 0)) {
      throw failure('transport.tempo', 'tempo must be a positive finite number', { tempo });
    }
    song().set('tempo', tempo);
    return assertReadback(
      numberProperty(song(), 'tempo'),
      tempo,
      'transport.tempo_readback',
      {},
      TEMPO_EPSILON,
    );
  },

  getMetronome() {
    return booleanProperty(song(), 'metronome');
  },

  setMetronome(enabled) {
    assertBoolean(enabled, 'metronome.enabled', 'metronome enabled');
    song().set('metronome', enabled ? 1 : 0);
    return assertReadback(
      booleanProperty(song(), 'metronome'),
      enabled,
      'metronome.enabled_readback',
    );
  },

  // Overdub spike (2026-09-30): Live's Session Record switch, with read-back.
  // Session-level, so it reaches every armed track at once; the probe that
  // uses it (harness/live/session-record-probe.mjs) is what says whether a
  // playing MIDI clip on an armed track takes notes while it is on.
  getSessionRecord() {
    return booleanProperty(song(), 'session_record');
  },

  async setSessionRecord(enabled) {
    assertBoolean(enabled, 'session_record.enabled', 'session record enabled');
    const beatAtWrite = numberProperty(song(), 'current_song_time');
    const startedAt = Date.now();
    song().set('session_record', enabled ? 1 : 0);
    // Boot one (2026-09-30): the write lands after the call returns, so the
    // same-call read-back is stale. Poll it like a stop read-back.
    let readback = booleanProperty(song(), 'session_record');
    let polls = 0;
    while (readback !== enabled && polls < 25) {
      await delayReadback(READBACK_POLL_MS);
      polls += 1;
      readback = booleanProperty(song(), 'session_record');
    }
    // 2026-10-01 night (the maintainer's rig, 3 runs in 10): Live holds an off to the
    // bar line while some track records a FRESH clip under the switch — an
    // armed empty track with MIDI arriving, or the selected MIDI track, which
    // Live arms implicitly while `arm` reads false. A refused off names every
    // track recording right now, so the engine can say which one held it.
    assertReadback(readback, enabled, 'session_record.readback', {
      polls,
      ...(enabled ? {} : { recording: recordingTrackNames() }),
    });
    return {
      enabled: readback,
      polls,
      settleMs: Date.now() - startedAt,
      beatAtWrite,
      beatAtReadback: numberProperty(song(), 'current_song_time'),
      recordMode: booleanProperty(song(), 'record_mode'),
    };
  },

  setTimeSignature(numerator, denominator) {
    if (!(Number.isInteger(numerator) && numerator > 0 && Number.isInteger(denominator) && denominator > 0)) {
      throw failure('transport.signature', 'time signature must contain positive integers');
    }
    song().set('signature_numerator', numerator);
    song().set('signature_denominator', denominator);
    return {
      sigNum: assertReadback(
        numberProperty(song(), 'signature_numerator'),
        numerator,
        'transport.signature_readback',
      ),
      sigDen: assertReadback(
        numberProperty(song(), 'signature_denominator'),
        denominator,
        'transport.signature_readback',
      ),
    };
  },

  // S2d: a key is `Root Scale` as Live's control bar shows it — the Song's
  // root_note (0–11, 0 = C) and scale_name. T7 (2026-09-10, the proof audit):
  // scale_mode is the control bar's Scale toggle, and Push lays its pads out
  // in key only while it is on; S2d read it and never wrote it, so a Song's
  // key reached the Set and not the pads. A key write sets it too.
  // K3 (2026-09-15): the open Set's file path, '' for a Set never saved — the
  // runtime reads the saved Set's variation names from it (bridge probe: the
  // canonical Set's exact path).
  getSetFilePath() {
    return stringProperty(song(), 'file_path');
  },

  getSetScale() {
    const api = song();
    return {
      rootNote: numberProperty(api, 'root_note'),
      scaleName: stringProperty(api, 'scale_name'),
      scaleMode: booleanProperty(api, 'scale_mode'),
    };
  },

  // The adapter base (device/src/lom-bridge/live-adapter-base.mjs) has already
  // refused a root or scale name Live does not have, from core/model/key.js;
  // here root_note and scale_name are written together and both read back.
  // Live's own rejection — a name it keeps unchanged — is scale.readback.
  setSetScale(rootNote, scaleName, scaleMode) {
    if (!(Number.isInteger(rootNote) && rootNote >= 0 && rootNote <= 11)) {
      throw failure('scale.root_invalid', 'root note must be an integer 0-11', { rootNote });
    }
    if (typeof scaleName !== 'string' || !scaleName) {
      throw failure('scale.name', 'scale name must be a non-empty string', { scaleName });
    }
    const mode = scaleMode === undefined ? true : scaleMode;
    assertBoolean(mode, 'scale.mode', 'scale mode');
    song().set('root_note', rootNote);
    song().set('scale_name', scaleName);
    song().set('scale_mode', mode ? 1 : 0);
    const readRoot = assertReadback(
      numberProperty(song(), 'root_note'),
      rootNote,
      'scale.readback',
      { property: 'root_note' },
      0,
    );
    const readName = assertReadback(
      stringProperty(song(), 'scale_name'),
      scaleName,
      'scale.readback',
      { property: 'scale_name' },
    );
    const readMode = assertReadback(
      booleanProperty(song(), 'scale_mode'),
      mode,
      'scale.readback',
      { property: 'scale_mode' },
    );
    return { rootNote: readRoot, scaleName: readName, scaleMode: readMode };
  },

  async setSongTime(beats) {
    if (!(Number.isFinite(beats) && beats >= 0)) {
      throw failure('transport.time', 'song time must be a non-negative finite number', { beats });
    }
    song().set('current_song_time', beats);
    return waitForNumberReadback(
      song(),
      'current_song_time',
      beats,
      'transport.time_readback',
    );
  },

  async play() {
    song().call('start_playing');
    return waitForPlayingReadback('transport.play_readback');
  },

  async continuePlaying() {
    song().call('continue_playing');
    return waitForPlayingReadback('transport.continue_readback');
  },

  async stop() {
    song().call('stop_playing');
    return waitForBooleanReadback(
      song(),
      'is_playing',
      false,
      'transport.stop_readback',
    );
  },

  createAudioTrack(name) {
    return createTrack(name, 'audio');
  },

  createMidiTrack(name) {
    return createTrack(name, 'midi');
  },

  createResamplingTrack,

  insertAudioTrack,

  ensureSceneCount(count) {
    if (!Number.isInteger(count) || count < 1) {
      throw failure('scene.count', 'scene count must be a positive integer', { count });
    }
    while (sceneCount() < count) song().call('create_scene', -1);
    const readback = sceneCount();
    if (readback < count) {
      throw failure('scene.count_readback', 'Live did not create enough Session rows', {
        expectedMinimum: count,
        actual: readback,
      });
    }
    return readback;
  },

  createMidiClip,

  addMidiNotes,

  // Series TV: the full note read and the composite variant build.
  getClipNotesAll,
  buildTransposedClips,

  createAudioClip,

  configureTrack,

  ensureStockDevice,

  rackChains,

  setRackChain,
  insertRackChain,

  automationTargets,
  rackVariations,
  recallRackVariation,
  createReturnTrack,
  deleteReturnTrackByName,

  configureTracks,

  provisionTracks,

  configureAudioTrack,

  inspectTrack(name) {
    return trackDescriptor(name);
  },

  inspectTracks,

  getTrackMeter,

  deleteTrackByName(name) {
    requireArrangerName(name);
    const current = resolveTrack(name);
    const reResolved = resolveTrack(name);
    if (current.index !== reResolved.index || reResolved.name !== name) {
      throw failure('track.changed', 'track identity changed before deletion', { track: name });
    }
    song().call('delete_track', reResolved.index);
    invalidateLiveCache();
    cachedTrackCount = null;
    provisionTrackCache = undefined;
      routingDictionaryCache.clear();
    const remains = trackRecords().some((record) => record.name === name);
    assertReadback(remains, false, 'track.delete_readback', { track: name });
    return true;
  },

  // PF5: group tracks. Live refuses to select a track inside a folded group
  // (2026-09-08, track.select_readback with the group folded; fine once it
  // was unfolded by hand), so preflight unfolds every group. Members are the
  // tracks whose group_track is this group.
  findGroupTracks() {
    const records = trackRecords();
    const groups = [];
    const groupIds = new Map();
    for (const record of records) {
      const api = live(trackPath(record.index));
      try {
        if (!booleanProperty(api, 'is_foldable')) continue;
        groupIds.set(Number(api.id), record.name);
        groups.push({
          name: record.name,
          index: record.index,
          foldState: numberProperty(api, 'fold_state'),
          members: [],
        });
      } finally {
        release(api);
      }
    }
    if (!groups.length) return groups;
    const byName = new Map(groups.map((group) => [group.name, group]));
    for (const record of records) {
      if (byName.has(record.name)) continue;
      const api = live(trackPath(record.index));
      try {
        const parent = api.get('group_track');
        const parentId = Number(Array.isArray(parent) ? parent[1] : parent);
        const groupName = groupIds.get(parentId);
        if (groupName) byName.get(groupName).members.push(record.name);
      } finally {
        release(api);
      }
    }
    return groups;
  },

  unfoldGroupTracks() {
    const groups = operations.findGroupTracks();
    const unfolded = [];
    for (const group of groups) {
      if (group.foldState === 0) continue;
      const api = live(trackPath(group.index));
      try {
        api.set('fold_state', 0);
        assertReadback(numberProperty(api, 'fold_state'), 0, 'group.fold_readback', {
          track: group.name,
        });
      } finally {
        release(api);
      }
      unfolded.push(group.name);
    }
    return { unfolded, groups: groups.map(({ name }) => name) };
  },

  findTracks() {
    // The track listing is a binding operation, so keep each entry to the
    // fields binding actually consumes. Full routing/device descriptors for a
    // show-sized Set can exceed Max's single-message response capacity; callers
    // that need those details use inspectTrack for the selected track.
    return trackRecords().map(trackSummaryForRecord);
  },

  arm(trackName, armed) {
    return armTrackForRecord(resolveTrack(trackName), armed);
  },

  // Series OD, ODR fix (2026-10-01): every armed track in the Set, the
  // Arranger's or not. Session record is Set-wide, so a track the performer
  // armed records a fresh clip during an OVERDUB and Live then holds the off
  // to that clip's bar line; the engine disarms these around the window.
  // ODR walk two (2026-10-01): a track already recording its own clip — the
  // whole-song print, a take in flight — is no session-record hazard and
  // is left out, so the window never disarms a recording.
  armedTracks() {
    return trackRecords().filter((record) => {
      const api = live(trackPath(record.index));
      try {
        if (!booleanProperty(api, 'can_be_armed') || !booleanProperty(api, 'arm')) return false;
        const playingSlot = numberProperty(api, 'playing_slot_index');
        if (Number.isInteger(playingSlot) && playingSlot >= 0) {
          const slotApi = live(slotPath(record.index, playingSlot));
          try {
            if (booleanProperty(slotApi, 'has_clip') && booleanProperty(slotApi, 'is_recording')) return false;
          } finally {
            release(slotApi);
          }
        }
        return true;
      } finally {
        release(api);
      }
    }).map((record) => record.name);
  },

  armTracks,

  setMonitor(trackName, state) {
    if (!(state in MONITORING)) {
      throw failure('track.monitor', 'monitor state must be in, auto, or off', { state });
    }
    const track = resolveTrack(trackName);
    const api = live(trackPath(track.index));
    try {
      api.set('current_monitoring_state', MONITORING[state]);
      const readback = numberProperty(api, 'current_monitoring_state');
      assertReadback(readback, MONITORING[state], 'track.monitor_readback', { track: trackName });
      return MONITORING_NAME[readback];
    } finally {
      release(api);
    }
  },

  setInputGate,

  setThru(trackName, enabled) {
    assertBoolean(enabled, 'track.thru', 'thru');
    const track = resolveTrack(trackName);
    const api = live(trackPath(track.index));
    try {
      api.set('mute', enabled ? 0 : 1);
      const muted = assertReadback(
        booleanProperty(api, 'mute'),
        !enabled,
        'track.thru_readback',
        { track: trackName },
      );
      return !muted;
    } finally {
      release(api);
    }
  },

  setTracksThru,

  setParam(target, value) {
    if (!(typeof value === 'number' && Number.isFinite(value))) {
      throw failure('param.value', 'Live parameters require a finite numeric value', { target, value });
    }
    const parameter = resolveParameter(target, false);
    try {
      parameter.set('value', value);
      return assertReadback(numberProperty(parameter, 'value'), value, 'param.value_readback', { target });
    } finally {
      release(parameter);
    }
  },

  getParam(target) {
    const parameter = resolveParameter(target, false);
    try {
      return numberProperty(parameter, 'value');
    } finally {
      release(parameter);
    }
  },

  setDeviceOn(target, enabled) {
    assertBoolean(enabled, 'device.enabled', 'device enabled');
    const parameter = resolveParameter(target, true);
    try {
      parameter.set('value', enabled ? 1 : 0);
      return assertReadback(
        booleanProperty(parameter, 'value'),
        enabled,
        'device.enabled_readback',
        { target },
      );
    } finally {
      release(parameter);
    }
  },

  async fireSlot(trackName, slot, options) {
    const settings = options || {};
    await waitForDeferredBarLaunchWindow(settings, { track: trackName, slot });
    const quantization = quantizationValue(settings.quantization);
    // Series CY4 (2026-09-22): one resolve and one beat per request; the
    // beat stamps the request and is the launch guard's observation.
    const track = resolveTrack(trackName);
    const before = launchObservationForRecord(track, slot);
    const requestedAtBeat = numberProperty(song(), 'current_song_time');
    const launchGuard = assertLaunchGuard(trackName, track, settings, requestedAtBeat);
    if (settings.idempotentIfPlaying === true && launchAlreadyPlaying(before, slot)) {
      return alreadyPlayingReadback(before, requestedAtBeat, launchGuard);
    }
    const finiteRecord = settings.recordLengthBeats !== undefined;
    if (finiteRecord && !(
      Number.isFinite(settings.recordLengthBeats) && settings.recordLengthBeats > 0
    )) {
      throw failure('slot.record_length', 'record length must be a positive finite number');
    }
    const triggerWitness = createTriggerWitness(track, slot);
    let slotApi;
    let firedAtBeat;
    try {
      slotApi = live(slotPath(track.index, slot));
      triggerWitness?.activate();
      if (finiteRecord) {
        slotApi.call('fire', settings.recordLengthBeats, quantization);
      } else {
        withLaunchQuantization(quantization, () => slotApi.call('fire'));
      }
      noteRecentFire(trackName);
      firedAtBeat = numberProperty(song(), 'current_song_time');
      release(slotApi);
      slotApi = undefined;
      return {
        ...await waitForTriggeredSlot(
          track,
          slot,
          before,
          settings.targetBeat,
          finiteRecord,
          triggerWitness,
        ),
        requestedAtBeat,
        firedAtBeat,
        ...(launchGuard ? { launchGuard } : {}),
      };
    } finally {
      release(slotApi);
      triggerWitness?.close();
    }
  },

  async armAndFireSlot(trackName, slot, options) {
    // Arming while the deferred request holds its Node-to-Max headroom would
    // let an intervening Stop Button fire record into the stop row, so a
    // deferred record arms only inside its proven launch window. fireSlot
    // re-checks the same window and returns immediately once it is reached.
    await waitForDeferredBarLaunchWindow(options || {}, { track: trackName, slot });
    const armed = armTrackForRecord(resolveTrack(trackName), true);
    return { ...await operations.fireSlot(trackName, slot, options), armed };
  },

  async armAndFireSlots(requests) {
    if (!Array.isArray(requests) || requests.length === 0) {
      throw failure('slot.requests', 'bulk recording launch requires a non-empty request array');
    }
    const tracks = requests.map((request) => {
      if (!request || typeof request !== 'object') {
        throw failure('slot.request', 'bulk recording launch request is invalid');
      }
      requireArrangerName(request.track);
      assertSlotIndex(request.slot);
      if (!(Number.isFinite(request.options?.recordLengthBeats)
        && request.options.recordLengthBeats > 0)) {
        throw failure('slot.record_length', 'bulk recording launch requires a positive record length');
      }
      return request.track;
    });
    if (new Set(tracks).size !== tracks.length) {
      throw failure('track.duplicate', 'bulk recording launch repeats a track name');
    }
    // Arm each track only inside its own deferred launch window so an
    // intervening Stop Button fire cannot record into the stop row while a
    // deferred request holds its Node-to-Max headroom.
    return collectLaunchReadbacks(
      requests.map(async ({ track, slot, options }) => {
        await waitForDeferredBarLaunchWindow(options || {}, { track, slot });
        const armed = armTrackForRecord(resolveTrack(track), true);
        return { ...await operations.fireSlot(track, slot, options), armed };
      }),
      requests,
      'slot.bulk_record_trigger_readback',
    );
  },

  async fireSlots(requests) {
    if (!Array.isArray(requests) || requests.length === 0) {
      throw failure('slot.requests', 'bulk slot launch requires a non-empty request array');
    }
    // Series CY4 (2026-09-22): each track is resolved once and its slot read
    // once - the observation's descriptor carries has_clip - and the song
    // time is read once for every lane's pre-fire checks.
    const prepared = requests.map((request) => {
      if (!request || typeof request !== 'object') {
        throw failure('slot.request', 'bulk slot launch request is invalid');
      }
      requireArrangerName(request.track);
      assertSlotIndex(request.slot);
      if (request.options?.recordLengthBeats !== undefined) {
        throw failure('slot.bulk_recording', 'bulk slot launch is playback-only');
      }
      const track = resolveTrack(request.track);
      const before = launchObservationForRecord(track, request.slot);
      if (!before.actual.hasClip) {
        throw failure('slot.empty', 'bulk slot launch requires an existing clip', {
          track: request.track,
          slot: request.slot,
        });
      }
      return {
        track,
        before,
        trackName: request.track,
        slot: request.slot,
        quantization: quantizationValue(request.options?.quantization),
        settings: request.options || {},
      };
    });
    if (new Set(prepared.map(({ trackName }) => trackName)).size !== prepared.length) {
      throw failure('track.duplicate', 'bulk slot launch repeats a track name');
    }
    if (new Set(prepared.map(({ quantization }) => quantization)).size !== 1) {
      throw failure('slot.quantization_mixed', 'bulk slot launches require one quantization');
    }
    const requestedAtBeat = numberProperty(song(), 'current_song_time');
    for (const request of prepared) {
      request.launchGuard = assertLaunchGuard(
        request.trackName,
        request.track,
        request.settings,
        requestedAtBeat,
      );
      request.alreadyPlaying = (
        request.settings.idempotentIfPlaying === true
        && launchAlreadyPlaying(request.before, request.slot)
      );
    }
    const pending = prepared.filter(({ alreadyPlaying }) => !alreadyPlaying);
    let firedAtBeat = requestedAtBeat;
    try {
      if (pending.length > 0) {
        for (const request of pending) {
          request.triggerWitness = createTriggerWitness(request.track, request.slot);
          request.triggerWitness.activate();
        }
        const slotApis = pending.map(({ track, slot }) => live(slotPath(track.index, slot)));
        try {
          withLaunchQuantization(pending[0].quantization, () => {
            for (const slotApi of slotApis) slotApi.call('fire');
          });
          firedAtBeat = numberProperty(song(), 'current_song_time');
        } finally {
          for (const slotApi of slotApis) release(slotApi);
        }
      }
      return await collectLaunchReadbacks(
        prepared.map(async (request) => (
          request.alreadyPlaying
            ? alreadyPlayingReadback(request.before, requestedAtBeat, request.launchGuard)
            : {
              ...await waitForTriggeredSlot(
                request.track,
                request.slot,
                request.before,
                request.settings.targetBeat,
                false,
                request.triggerWitness,
              ),
              requestedAtBeat,
              firedAtBeat,
              ...(request.launchGuard ? { launchGuard: request.launchGuard } : {}),
            }
        )),
        prepared.map(({ trackName: track, slot }) => ({ track, slot })),
        'slot.bulk_trigger_readback',
      );
    } finally {
      for (const request of pending) request.triggerWitness?.close();
    }
  },

  async queueStopTrack(trackName, slot, options) {
    const quantization = quantizationValue(options?.quantization);
    const requestedAtBeat = numberProperty(song(), 'current_song_time');
    // Series CY4 (2026-09-22): one resolve per request, used by every read.
    const track = resolveTrack(trackName);
    const before = getSlotForRecord(track, slot);
    if (before.hasClip || !before.hasStopButton) {
      throw failure('slot.stop_button', 'scheduled stop requires an empty Stop Button slot', {
        track: trackName,
        slot,
      });
    }
    const beforePlayingSlotIndex = trackPlayingSlotIndex(track);
    if (beforePlayingSlotIndex < 0) {
      return {
        ...before,
        requestedAtBeat,
        launchAccepted: false,
        alreadyStopped: true,
        stopped: true,
        playingSlotIndex: beforePlayingSlotIndex,
      };
    }
    const slotApi = live(slotPath(track.index, slot));
    try {
      withLaunchQuantization(quantization, () => slotApi.call('fire'));
    } finally {
      release(slotApi);
    }
    return {
      ...await waitForQueuedOrCompletedStop(track, slot, beforePlayingSlotIndex, before),
      requestedAtBeat,
    };
  },

  async queueStopTracks(requests) {
    if (!Array.isArray(requests) || requests.length === 0) {
      throw failure('slot.requests', 'bulk scheduled stop requires a non-empty request array');
    }
    const requestedAtBeat = numberProperty(song(), 'current_song_time');
    const prepared = requests.map((request) => {
      if (!request || typeof request !== 'object') {
        throw failure('slot.request', 'bulk scheduled stop request is invalid');
      }
      requireArrangerName(request.track);
      assertSlotIndex(request.slot);
      // Series CY4 (2026-09-22): one resolve per request, used by every read.
      const track = resolveTrack(request.track);
      const before = getSlotForRecord(track, request.slot);
      if (before.hasClip || !before.hasStopButton) {
        throw failure('slot.stop_button', 'scheduled stop requires an empty Stop Button slot', {
          track: request.track,
          slot: request.slot,
        });
      }
      return {
        before,
        track,
        trackName: request.track,
        slot: request.slot,
        quantization: quantizationValue(request.options?.quantization),
        beforePlayingSlotIndex: trackPlayingSlotIndex(track),
      };
    });
    if (new Set(prepared.map(({ trackName }) => trackName)).size !== prepared.length) {
      throw failure('track.duplicate', 'bulk scheduled stop repeats a track name');
    }
    if (new Set(prepared.map(({ quantization }) => quantization)).size !== 1) {
      throw failure('slot.quantization_mixed', 'bulk scheduled stops require one quantization');
    }
    const active = prepared.filter(({ beforePlayingSlotIndex }) => beforePlayingSlotIndex >= 0);
    const slotApis = active.map(({ track, slot }) => live(slotPath(track.index, slot)));
    try {
      if (slotApis.length > 0) {
        withLaunchQuantization(prepared[0].quantization, () => {
          for (const slotApi of slotApis) slotApi.call('fire');
        });
      }
    } finally {
      for (const slotApi of slotApis) release(slotApi);
    }
    return Promise.all(prepared.map(async (request) => {
      if (request.beforePlayingSlotIndex < 0) {
        return {
          ...request.before,
          requestedAtBeat,
          launchAccepted: false,
          alreadyStopped: true,
          stopped: true,
          playingSlotIndex: request.beforePlayingSlotIndex,
        };
      }
      return {
        ...await waitForQueuedOrCompletedStop(
          request.track,
          request.slot,
          request.beforePlayingSlotIndex,
          request.before,
        ),
        requestedAtBeat,
      };
    }));
  },

  async stopTrackNow(trackName) {
    const track = resolveTrack(trackName);
    const api = live(trackPath(track.index));
    try {
      // PFR (2026-09-08): "nothing playing" is not "nothing to stop". A queued
      // launch (fired_slot_index >= 0, playing_slot_index < 0) used to pass
      // this early return untouched, survive Panic and Reset, and make Live
      // count in on the next Start. The unquantized stop clears it too.
      // 2026-09-19: and a record trigger on an empty slot shows in neither
      // index; the slot scan and the post-fire grace are what catch it.
      const state = await trackIdleForStop(api, track);
      if (state.idle) {
        return { stopped: true, playingSlots: [], clearedLaunch: false, clearedTrigger: false };
      }
      api.call('stop_all_clips', 0);
      await waitForTrackStopReadback(api, trackName, track.index);
      return {
        stopped: true,
        playingSlots: [],
        clearedLaunch: state.firedSlotIndex >= 0 && state.playingSlotIndex < 0,
        clearedTrigger: state.triggered.length > 0,
      };
    } finally {
      release(api);
    }
  },

  // T5 (2026-09-10): Panic's one round trip. The same unquantized stop and
  // queued-launch clear as stopTrackNow, for every lane: each stop is fired
  // before any read-back is awaited, then each track's own read-back holds.
  async stopTracksNow(trackNames) {
    if (!Array.isArray(trackNames)) {
      throw failure('track.requests', 'bulk stop requires an array of track names');
    }
    const apis = [];
    try {
      const readbacks = [];
      const results = await Promise.all(trackNames.map(async (trackName) => {
        const track = resolveTrack(trackName);
        const api = live(trackPath(track.index));
        apis.push(api);
        const state = await trackIdleForStop(api, track);
        if (state.idle) {
          return { track: trackName, stopped: true, playingSlots: [], clearedLaunch: false, clearedTrigger: false };
        }
        api.call('stop_all_clips', 0);
        readbacks.push(waitForTrackStopReadback(api, trackName, track.index));
        return {
          track: trackName,
          stopped: true,
          playingSlots: [],
          clearedLaunch: state.firedSlotIndex >= 0 && state.playingSlotIndex < 0,
          clearedTrigger: state.triggered.length > 0,
        };
      }));
      await Promise.all(readbacks);
      return results;
    } finally {
      for (const api of apis) release(api);
    }
  },

  // Series CY3 (maintainer, 2026-09-19: every track in the Set is the Arranger's,
  // so a Set-wide stop touches nothing else). Panic and Stop's one call: ONE
  // Song.stop_all_clips(0), then a read-back of only the slots the plan names
  // on the tracks it names. On his rig (2026-09-22 journal) stopTracksNow
  // took 179 ms p50 - a 10 ms poll with a 32-slot is_triggered scan per
  // track, every track at once on Live's one Max thread. Each track and each
  // named slot is resolved once; a named slot past the track's last is
  // reported in `skippedSlots`, never read. No re-assert loop: a track still
  // not idle at the deadline is track.stop_readback.
  //
  // The 2026-09-19 grace rule, as trackIdleForStop keeps it: a track the
  // bridge fired inside STOP_TRIGGER_GRACE_MS that still LOOKS idle may be
  // about to show its record trigger, so only such tracks are polled at
  // READBACK_POLL_MS until each shows something or its own grace ends. A
  // track already showing its trigger costs the stop nothing.
  //
  // Read-back cadence: once right after the call, again at
  // STOP_FIRST_REREAD_MS in case Live applies the stop on its next tick, then
  // at the launch path's TRIGGER_READBACK_POLL_MS.
  async stopAllClipsNow(requests) {
    const valid = Array.isArray(requests) && requests.every((request) => (
      request && typeof request.track === 'string' && Array.isArray(request.slots)
      && request.slots.every((slot) => Number.isInteger(slot) && slot >= 0)
    ));
    if (!valid) {
      throw failure('track.requests', 'Set-wide stop requires [{ track, slots: [n, ...] }] requests');
    }
    const apis = [];
    try {
      const lanes = requests.map((request) => {
        const track = resolveTrack(request.track);
        const api = live(trackPath(track.index));
        apis.push(api);
        const count = api.getcount('clip_slots');
        const named = [...new Set(request.slots)];
        const slots = named.filter((slot) => slot < count).map((slot) => {
          const slotApi = live(slotPath(track.index, slot));
          apis.push(slotApi);
          return { slot, api: slotApi };
        });
        const firedAt = recentFires.get(request.track);
        return {
          name: request.track,
          api,
          slots,
          skippedSlots: named.filter((slot) => slot >= count),
          graceUntil: firedAt === undefined ? 0 : firedAt + STOP_TRIGGER_GRACE_MS,
          idle: false,
        };
      });
      let graced = lanes.filter(({ graceUntil }) => Date.now() < graceUntil);
      while (graced.length > 0) {
        graced = graced.filter((lane) => readLane(lane) && Date.now() < lane.graceUntil);
        if (graced.length > 0) await delayReadback(READBACK_POLL_MS);
      }
      song().call('stop_all_clips', 0);
      const deadline = Date.now() + STOP_READBACK_TIMEOUT_MS;
      let pending = lanes;
      let rereads = 0;
      while (true) {
        pending = pending.filter((lane) => !readLane(lane));
        if (pending.length === 0) break;
        if (Date.now() >= deadline) {
          const [lane] = pending;
          throw failure('track.stop_readback', 'Live track did not stop before timeout', {
            track: lane.name,
            expected: 'negative playing_slot_index and fired_slot_index, no named slot triggered',
            actual: lane.playingSlotIndex,
            fired: lane.firedSlotIndex,
            triggered: lane.triggered,
            ...(pending.length > 1 ? { tracks: pending.map(({ name }) => name) } : {}),
          });
        }
        await delayReadback(rereads === 0 ? STOP_FIRST_REREAD_MS : TRIGGER_READBACK_POLL_MS);
        rereads += 1;
      }
      return lanes.map(({ name, skippedSlots }) => ({
        track: name,
        stopped: true,
        playingSlots: [],
        ...(skippedSlots.length > 0 ? { skippedSlots } : {}),
      }));
    } finally {
      for (const api of apis) release(api);
    }
  },

  getSlot,

  getSlots,

  witnessSlotStop,

  startAssetObserverProbe,

  getAssetObserverProbe,

  stopAssetObserverProbe,

  startAssetInventoryObservation,

  stopAssetInventoryObservation,

  resetObservation,

  setClipName,

  deleteClip,

  setSlotStopButton,

  selectTrack,
};

function dispatch(command) {
  if (!command || typeof command !== 'object' || typeof command.method !== 'string') {
    throw failure('adapter.command', 'adapter command is invalid');
  }
  const operation = operations[command.method];
  if (typeof operation !== 'function') {
    throw failure('adapter.method', `adapter method is unsupported: ${command.method}`, {
      method: command.method,
    });
  }
  return operation(...(Array.isArray(command.args) ? command.args : []));
}

// V1b: 2^15-1 is a Max message ceiling. On 2026-09-06 an inspectTracks envelope
// hit it exactly; Max truncated it, the cut landed inside a %XX escape, and
// decodeURIComponent threw "URI malformed" on the Node side. A size failure
// therefore presented as an encoding fault and failed the ten-song gate as a
// 422. Refuse to send an oversized envelope at all, and say what it was.
const MAX_ADAPTER_ENVELOPE = 30000;

this.adapter_command = function adapterCommand(requestIdValue, encodedValue) {
  adapterCalls += 1;
  const requestId = String(requestIdValue);
  let method = 'unknown';
  Promise.resolve().then(() => {
    const command = JSON.parse(decodeURIComponent(String(encodedValue)));
    if (command && typeof command.method === 'string') method = command.method;
    return dispatch(command);
  }).then((result) => {
    let envelope = encodeURIComponent(JSON.stringify({ ok: true, result }));
    if (envelope.length > MAX_ADAPTER_ENVELOPE) {
      envelope = encodeURIComponent(JSON.stringify({
        ok: false,
        error: {
          code: 'adapter.response_too_large',
          message: 'Live adapter response exceeded the bridge message limit',
          details: {
            method,
            encodedLength: envelope.length,
            limit: MAX_ADAPTER_ENVELOPE,
          },
        },
      }));
    }
    report('adapter_result', requestId, envelope);
  }).catch((error) => {
    const envelope = encodeURIComponent(JSON.stringify({
      ok: false,
      error: {
        code: error?.code || 'adapter.failed',
        message: error?.message || String(error),
        details: error?.details || {},
      },
    }));
    report('adapter_result', requestId, envelope);
  });
};

this.probe = function probe() {
  nodeReady = true;
  Promise.resolve().then(() => {
    try {
      songApi = live('live_set');
      const tempo = numberProperty(songApi, 'tempo');
      report('bridge_ready', BUILD, 'tempo', tempo);
    } catch (error) {
      report('bridge_error', BUILD, error?.code || 'bridge.probe', String(error));
    }
  });
};

this.shutdown = function shutdown() {
  nodeReady = false;
  // PFR housekeeping (2026-09-09): this message is deferred by Max, and once
  // the device's track has been deleted it can still arrive - Live then
  // crashed inside v8 after ~900 "bad object" errors, one per cached object
  // this release would have touched (Live-2026-09-09-093310.ips). If the
  // patcher is already gone, drop the references and leave; Max frees the
  // objects with the instance.
  let patcherAlive = !patcherGone;
  if (patcherAlive) {
    try {
      const probe = new LiveAPI(() => {}, 'live_set');
      patcherAlive = Boolean(probe && probe.valid);
      if (patcherAlive) probe.id = 0;
    } catch (error) {
      patcherAlive = false;
    }
  }
  if (!patcherAlive) {
    markPatcherGone();
    return;
  }
  try {
    stopAssetObserverProbe();
    stopAssetInventoryObservation();
    closeStopWitnesses('bridge.shutdown');
    songApi = undefined;
    invalidateLiveCache({ all: true });
    cachedTrackCount = null;
    report('bridge_stopped', BUILD);
  } catch (error) {
    report('bridge_error', BUILD, error?.code || 'bridge.shutdown', String(error));
  }
};

this.build = function build() {
  report('bridge_build', BUILD);
};
