/** Error raised when a LiveAdapter operation cannot satisfy its contract. */
export class AdapterError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'AdapterError';
    this.code = code;
    this.details = { ...details };
  }
}

const OMIT_SAFE_VALUE = Symbol('omit-safe-value');

function safeErrorValue(value, seen) {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'bigint') return String(value);
  if (value === undefined || typeof value === 'function' || typeof value === 'symbol') {
    return OMIT_SAFE_VALUE;
  }
  if (seen.has(value)) return '[Circular]';
  seen.add(value);
  try {
    if (value instanceof Date) return value.toISOString();
    if (value instanceof Error) return serializeErrorRecord(value, {}, seen, false);
    if (Array.isArray(value)) {
      return value.map((entry) => {
        const safe = safeErrorValue(entry, seen);
        return safe === OMIT_SAFE_VALUE ? null : safe;
      });
    }
    const safe = {};
    for (const key of Object.keys(value)) {
      try {
        const entry = safeErrorValue(value[key], seen);
        if (entry !== OMIT_SAFE_VALUE) safe[key] = entry;
      } catch {
        safe[key] = '[Unserializable]';
      }
    }
    return safe;
  } finally {
    seen.delete(value);
  }
}

function serializeErrorRecord(error, {
  defaultCode = 'operation.failed',
  defaultMessage = 'Operation failed',
} = {}, seen = new WeakSet(), ownSeen = true) {
  const object = error !== null && (typeof error === 'object' || typeof error === 'function')
    ? error
    : null;
  if (object && ownSeen) seen.add(object);
  try {
    const message = object?.message ?? (error === undefined ? defaultMessage : String(error));
    const code = object?.code ?? defaultCode;
    const rawDetails = object?.details;
    const rawCause = object?.cause ?? rawDetails?.cause;
    const rawRollbackErrors = object?.rollbackErrors ?? rawDetails?.rollbackErrors;
    const details = rawDetails === undefined ? OMIT_SAFE_VALUE : safeErrorValue(rawDetails, seen);
    const cause = rawCause === undefined ? OMIT_SAFE_VALUE : safeErrorValue(rawCause, seen);
    const rollbackErrors = rawRollbackErrors === undefined
      ? OMIT_SAFE_VALUE
      : safeErrorValue(rawRollbackErrors, seen);
    return {
      code: String(code || defaultCode),
      message: String(message || defaultMessage),
      ...(details === OMIT_SAFE_VALUE ? {} : { details }),
      ...(cause === OMIT_SAFE_VALUE ? {} : { cause }),
      ...(rollbackErrors === OMIT_SAFE_VALUE ? {} : { rollbackErrors }),
    };
  } finally {
    if (object && ownSeen) seen.delete(object);
  }
}

/** Convert adapter/show failures into JSON-safe evidence. */
export function serializeError(error, defaults = {}) {
  return serializeErrorRecord(error, defaults);
}

/**
 * LiveAdapter contract. Implementations are asynchronous and every mutation
 * resolves to an independently read-back value or throws AdapterError.
 *
 * @typedef {object} LiveAdapter
 * @property {() => Promise<{isPlaying:boolean,tempo:number,sigNum:number,sigDen:number,beats:number,bar:number,beatInBar:number}>} getTransport
 * @property {(tempo:number) => Promise<number>} setTempo
 * @property {() => Promise<boolean>} getMetronome
 * @property {(enabled:boolean) => Promise<boolean>} setMetronome
 * @property {() => Promise<boolean>} play
 * @property {() => Promise<boolean>} [continuePlaying]
 * @property {() => Promise<boolean>} stop
 * @property {(track:string, slot:number, options:{recordLengthBeats?:number,quantization:'bar'|'beat'}) => Promise<object & {requestedAtBeat:number}>} fireSlot
 * @property {(track:string, stopSlot:number, options:{quantization:'bar'|'beat'}) => Promise<object>} queueStopTrack
 * @property {(track:string) => Promise<object>} stopTrackNow
 * @property {(requests:Array<{track:string,slots:number[]}>) => Promise<Array<{track:string,stopped:boolean,playingSlots:number[],skippedSlots?:number[]}>>} stopAllClipsNow Series CY3: one Set-wide unquantized stop (Song.stop_all_clips), then every named track read back with nothing playing or queued and none of its named slots triggered. A track that does not read back idle is `stopped: false` (the Fake) or throws `track.stop_readback` (the bridge); callers check both. `skippedSlots` names requested slots past the track's last, which were not read. Every track in the Set is the Arranger's (maintainer, 2026-09-19).
 * @property {(track:string, slot:number) => Promise<object>} getSlot
 * @property {(requests:Array<{track:string,slot:number}>) => Promise<object[]>} getSlots
 * @property {(track:string, slot:number) => Promise<object>} deleteClip
 * @property {(track:string, armed:boolean) => Promise<boolean>} arm
 * @property {(source:string, enabled:boolean) => Promise<boolean>} setThru
 * @property {(track:string, state:string) => Promise<string>} [setMonitor]
 * @property {(track:string,options:{enabled:boolean,captureInputRouting?:string,captureInputSubRouting?:string,idleInputRouting?:string}) => Promise<object>} setInputGate
 * @property {(target:string, value:number|string|boolean) => Promise<number|string|boolean>} setParam
 * @property {(target:string) => Promise<number|string|boolean>} getParam
 * @property {(target:string, enabled:boolean) => Promise<boolean>} setDeviceOn
 * @property {(track:string) => Promise<{track:string,device:{index:number,name:string,className:string},chains:string[],chainStates:{name:string,muted:boolean}[],selector:{value:number,min:number,max:number},kit?:boolean}>} rackChains S2b/S2R: the first Instrument or Drum Rack on a track — chain names, each chain's mute, the chain selector. Widened to Drum Racks 2026-09-20: a Drum Rack of whole kits is a chooser in Live, its branches carry `Chain.mute` like any other, and `rackVariations` had taken both classes since K2. 2026-09-25: a Drum Rack whose every pad receives its own note (DrumChain.in_note in 0..127) is a kit, not a chooser: it reads with `kit: true` and no chains; a Drum Rack with any pad on All Notes lists every chain with `kit: false`.
 * @property {(track:string, chain:string|null) => Promise<{track:string,chain:string|null,chains:string[],muted:boolean[],selector:number}>} setRackChain S2R walk fix (2026-09-09): a sound is the one chain left unmuted — every other chain muted, each mute read back — with the selector parked at 0, where Live's default Chain Select zones live. `null` unmutes every chain. The selector alone cannot choose: zones decide what it reaches and the LOM cannot read them.
 * @property {(track:string) => Promise<{track:string,device:{index:number,name:string,className:string},variationCount:number,selectedVariationIndex:number,hasMacroMappings:boolean,macros:{index:number,name:string,value:number}[]}>} rackVariations K2: the first Instrument or Drum Rack on a track — its stored macro variations by count (Live exposes no names), the selected index, whether any macro is mapped, and the visible macros.
 * @property {(track:string, index:number) => Promise<{index:number,track:string,device:object,variationCount:number,selectedVariationIndex:number,hasMacroMappings:boolean,macros:{index:number,name:string,value:number}[]}>} recallRackVariation K2: select a variation, read the index back, recall it, and return the macros Live then holds. Live recalls only mapped macros; the caller compares them with the saved Set's values.
 * @property {(track:string, slot:number, options:{lengthBeats:number,name?:string}) => Promise<object>} [createMidiClip] An empty MIDI clip of a length, read back; refuses an occupied slot (`clip.occupied`).
 * @property {(track:string, slot:number, notes:Array<{pitch:number,startTime:number,duration:number,velocity?:number}>) => Promise<{addedCount:number,noteCount:number}>} [addMidiNotes] Inserts notes into an existing MIDI clip and reads every one back.
 * @property {(track:string, slot:number, options?:{limit?:number}) => Promise<{track:string,slot:number,hasClip:boolean,count:number,first?:number|null,last?:number|null,notes:Array<[number,number,number]>}>} [getClipNotes] Take traces: a count and a bounded sample of `[pitch, start, duration]`.
 * @property {(track:string, slot:number) => Promise<{track:string,slot:number,hasClip:boolean,name?:string,lengthBeats?:number,count:number,notes:Array<{pitch:number,start:number,duration:number,velocity:number,mute:boolean}>}>} [getClipNotesAll] Series TV: every note of a MIDI clip, the shape `transposeNotes` takes.
 * @property {(track:string, sourceSlot:number, variants:Array<{slot:number,name:string,notes:object[],dropped?:number}>) => Promise<Array<{slot:number,hasClip:boolean,name:string,lengthBeats:number,noteCount:number,dropped:number}>>} [buildTransposedClips] Series TV, decision 8: one composite call after the take — per variant a clip of the base clip's length in its own slot, named, filled with notes core already transposed, and read back (count and pitches); an occupied target is `clip.occupied`. `dropped` is echoed from the variant for the journal.
 * @property {() => Promise<string>} getSetFilePath K3: the open Set's file path as Live reports it, '' for a Set never saved; the runtime reads the saved Set's variation names from it.
 * @property {(track:string) => Promise<{track:string,volume:{target:string,value:number},pan?:{target:string,value:number},sends?:{name:string,target:string,value:number}[],macros?:{name:string,target:string,value:number}[]}>} automationTargets S3c: what a track's automation rows can target — volume, pan, one send per return track in the Set (by the return's name) and its Instrument Rack's visible macros (by their current names); `'Main'` is Live's master, volume only.
 * @property {() => Promise<{root:string,rootNote:number,scale:string,scaleMode:boolean}>} getSetScale S2d: the Set's scale as the control bar shows it.
 * @property {(key:{root:string,scale:string}) => Promise<{root:string,rootNote:number,scale:string,scaleMode:boolean}>} setSetScale S2d: writes root_note and scale_name, reads both back.
 * @property {(name:string) => Promise<object>} createAudioTrack
 * @property {(name:string) => Promise<object>} createMidiTrack
 * @property {(name:string,options:{inputRouting?:string,inputSubRouting?:string,outputRouting?:string,monitorState?:string,muted?:boolean}) => Promise<object>} configureTrack
 * @property {(name:string) => Promise<object>} inspectTrack
 * @property {(name:string) => Promise<boolean>} deleteTrackByName
 * @property {() => Promise<Array<{name:string,type:string,index:number}>>} findTracks
 * @property {(listener:Function) => Promise<Function>} onTransportTick
 * @property {(listener:Function) => Promise<Function>} onBar
 */

export const LIVE_ADAPTER_METHODS = Object.freeze([
  'getTransport',
  'setTempo',
  'getMetronome',
  'setMetronome',
  'play',
  'stop',
  'fireSlot',
  'queueStopTrack',
  'stopTrackNow',
  'stopAllClipsNow',
  'getSlot',
  'getSlots',
  'witnessSlotStop',
  'deleteClip',
  'arm',
  'setThru',
  'setInputGate',
  'setParam',
  'getParam',
  'setDeviceOn',
  'rackChains',
  'setRackChain',
  'rackVariations',
  'recallRackVariation',
  'getSetFilePath',
  'automationTargets',
  'getSetScale',
  'setSetScale',
  'createAudioTrack',
  'createMidiTrack',
  'configureTrack',
  'inspectTrack',
  'deleteTrackByName',
  'findTracks',
  'onTransportTick',
  'onBar',
]);

// Optional, feature-tested by callers like `armTracks`:
// Series OD (2026-09-30) — Live's session record, the overdub switch.
//   getSessionRecord() → boolean
//   setSessionRecord(enabled) → { enabled, polls, settleMs, beatAtWrite,
//     beatAtReadback, recordMode } with the read-back polled; a mismatch
//     throws `session_record.readback`.
//   armedTracks() → string[] — every armed track in the Set, the plan's or
//     not (ODR fix, 2026-10-01: the window disarms them all).

export function assertLiveAdapter(adapter) {
  for (const method of LIVE_ADAPTER_METHODS) {
    if (typeof adapter?.[method] !== 'function') {
      throw new AdapterError('adapter.method_missing', `LiveAdapter is missing ${method}`, { method });
    }
  }
  return adapter;
}
