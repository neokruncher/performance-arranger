/**
 * @typedef {'bar'|'beat'} Quantization
 * @typedef {'audio'|'midi'} SourceType
 * @typedef {'clip'|'oneShot'} AssetKind
 * @typedef {'auto'|'autoAfterPart'|'wait'} TransitionMode
 * @typedef {'off'|'leadIn'|'firstRecord'|'allRecords'|'always'} CaptureMetronomeMode
 * @typedef {
 *   'recordLoop'|'playLoop'|'monitorOn'|'launchClip'|'triggerOneShot'|
 *   'setParam'|'rampParam'|'cue'|'holdAtEnd'|'continueToNext'|'metronome'
 * } ActionType
 *
 * @typedef {object} Source
 * @property {string} alias
 * @property {SourceType} type
 * @property {string[]} loops
 * @property {boolean} [rerecord]
 * @property {string} [sourceBankId]
 * @property {string[]} [laneIds] Advanced ordered compatible-lane pins; ordinary Sources omit it.
 * @property {string} [sound] S2c: the Rack chain name a MIDI Source plays for this Song.
 * @property {number} [variation] K4: the index of the Rack macro variation this Song recalls on the Source's track (labels come from the saved Set).
 *
 * @typedef {object} Asset
 * @property {string} alias
 * @property {AssetKind} kind
 * @property {Quantization} quantization
 * @property {string} [laneId]
 * @property {number} [slot]
 * @property {string} [preparedId]
 * @property {string} [label]
 * @property {string} [fileIdentity]
 *
 * S3b: a block (BLOCK_ACTIONS) carries `bar` and `durationBars` and ends
 * inside its Part; its end is its stop. A point carries no length.
 *
 * @typedef {object} Action
 * @property {string} id
 * @property {ActionType} type
 * @property {number} bar
 * @property {number} [durationBars] Required on a block, absent on a point.
 * @property {Quantization} quantization
 * @property {number} warningBars
 * @property {string} [color]
 * @property {string} [source]
 * @property {string} [loop]
 * @property {string} [asset]
 * @property {string} [target]
 * @property {number|boolean|string} [value]
 * @property {number} [from]
 * @property {number} [to]
 * @property {number} [row] Automation row 0-3 within its track's group (setParam, rampParam).
 * @property {string} [text]
 * @property {Transpose} [transpose] Series TV: on `playLoop` only, a MIDI Source; the take plays shifted.
 *
 * @typedef {object} Transpose Series TV (maintainer, 2026-09-19): a PLAY of a
 * MIDI loop may play a copy of the take shifted by `amount` semitones, or by
 * `amount` steps of the scale in force at its bar (the Part's key, else the
 * Song's). −12..12, never 0: no transpose is the absence of the field.
 * @property {'semitones'|'degrees'} unit
 * @property {number} amount
 *
 * @typedef {object} Key S2d: `Root Scale` as Live's control bar shows it.
 * @property {string} root One of the twelve pitch classes as Live names them (sharps).
 * @property {string} scale One of Live 12's scale names.
 *
 * @typedef {object} Part
 * @property {string} id
 * @property {string} name
 * @property {number} bars
 * @property {Action[]} actions
 * @property {Key} [key] S2d: overrides the Song's key for this Part.
 *
 * @typedef {object} ArrangementEntry
 * @property {string} partId
 * @property {number} repeats
 *
 * @typedef {object} Transition
 * @property {TransitionMode} mode
 * @property {string} [partId]
 *
 * @typedef {object} Song
 * @property {string} id
 * @property {string} name
 * @property {number} bpm
 * @property {{num:number, den:number}} timeSig
 * @property {CaptureMetronomeMode} captureMetronome
 * @property {Source[]} sources
 * @property {Asset[]} assets
 * @property {Part[]} parts
 * @property {ArrangementEntry[]} arrangement
 * @property {Transition} transition
 * @property {Key} [key] S2d: the Set's scale for this Song; absent leaves it alone.
 *
 * @typedef {object} Show
 * @property {1|2} schemaVersion
 * @property {string} name
 * @property {number} warningBars
 * @property {object} [rig]
 * @property {Song[]} songs
 *
 * Schema-v2 Source Bank entries may carry `captureInputRouting` and
 * `captureInputSubRouting`. Legacy `inputRouting` fields remain readable aliases
 * for that prepared capture metadata; Source tracks themselves idle at No Input.
 */

export const ACTION_TYPES = Object.freeze([
  'recordLoop',
  'playLoop',
  // Series OD (maintainer, 2026-09-30): an OVERDUB adds notes into a MIDI loop's
  // own clip through Live's session record while the loop plays. Whole
  // cycles, author-sized; runs once like REC; MIDI only.
  'overdubLoop',
  'monitorOn',
  'launchClip',
  'triggerOneShot',
  'setParam',
  'rampParam',
  'cue',
  'holdAtEnd',
  'continueToNext',
  // Maintainer, 2026-09-18: a CLICK block forces the click on over its bars,
  // whatever the Song's capture-click mode says (core/model/click-windows.js).
  'metronome',
]);

// S3b: a block is where something sounds, and nowhere else.
export const BLOCK_ACTIONS = Object.freeze(['recordLoop', 'playLoop', 'overdubLoop', 'monitorOn', 'launchClip', 'rampParam', 'metronome']);
// Series OD: the kinds that are a capture of the player (the click's lead-in,
// the capture monitor, "runs once" in a repeated Part).
export const CAPTURE_ACTIONS = Object.freeze(['recordLoop', 'overdubLoop']);
// Series OD: the kinds under which a loop sounds on its lane.
export const SOUNDING_LOOP_ACTIONS = Object.freeze(['playLoop', 'overdubLoop']);
export const POINT_ACTIONS = Object.freeze(
  ACTION_TYPES.filter((type) => !BLOCK_ACTIONS.includes(type)),
);
export const RECORD_LENGTHS = Object.freeze([1, 2, 4]);
export const AUTOMATION_ROWS = 4;

// S3b: refused on load by name, with the reason in words (no migration).
export const RETIRED_ACTIONS = Object.freeze({
  stopLoop: 'a block\'s end is its stop',
  stopSourceLoops: 'a block\'s end is its stop',
  stopAsset: 'an Asset launch is a block whose end is its stop',
  monitorOff: 'a Monitor block\'s end turns monitoring off',
  deviceOnOff: 'automation sets parameters; turning a device on or off is not authored',
});

export const QUANTIZATIONS = Object.freeze(['bar', 'beat']);

// Series TV: the two ways a PLAY may shift its take, and how far.
export const TRANSPOSE_UNITS = Object.freeze(['semitones', 'degrees']);
export const TRANSPOSE_RANGE = 12;
export const TRANSITION_MODES = Object.freeze(['auto', 'autoAfterPart', 'wait']);

// Maintainer, 2026-09-18: the Song's capture click, in his words. The windows each
// mode opens are computed in one place, core/model/click-windows.js, for the
// runtime, the editor's lane and the HUD's song map alike.
// The editor's select (hud/edit/index.html) names them: Lead-in only, Lead-in
// + first record, Lead-in + all records, Always, Off.
export const CAPTURE_METRONOME_MODES = Object.freeze(['leadIn', 'firstRecord', 'allRecords', 'always', 'off']);
export const DEFAULT_CAPTURE_METRONOME = 'firstRecord';
// The values before 2026-09-18, read back into today's; nothing writes them.
export const LEGACY_CAPTURE_METRONOME = Object.freeze({ auto: 'allRecords', keep: 'always' });

// Maintainer, 2026-09-18: the HUD warns one bar before a recording and not at all
// before anything else. The plan-level `warningBars` stays in the schema but
// no longer seeds an action's default.
export function defaultWarningBars(type) {
  return CAPTURE_ACTIONS.includes(type) ? 1 : 0;
}
