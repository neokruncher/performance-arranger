// S3d: what a block says, which lane takes which chip, and the PLAY block's
// loop default. Pure: the editor passes the Song and reads the answers.
import { BLOCK_ACTIONS, RECORD_LENGTHS } from './types.js';
import { transposeLabel } from './transpose.js';

export const BLOCKS = new Set(BLOCK_ACTIONS);

const LOOP_KINDS = new Set(['recordLoop', 'playLoop', 'overdubLoop']);
const ASSET_KINDS = new Set(['launchClip', 'triggerOneShot']);
const CUE_KINDS = new Set(['cue', 'holdAtEnd', 'continueToNext']);
const AUTOMATION_KINDS = new Set(['setParam', 'rampParam']);
const partEnd = (kind, label, testId, extra = {}) => ({
  kind, durationBars: 'partEnd', label, testId, ...extra,
});

/**
 * The palette (maintainer, 2026-09-10): one chip each, dropped to run to the Part's
 * end and shortened by its edges; only REC offers 1, 2 and 4, a capture's
 * length being fixed when it is taken. AB (maintainer, 2026-09-23): the Assets
 * this Song uses are chips, a launch each (its ▾ turns it into a one-shot);
 * every other discovered Asset is behind one Browse chip, so a rig with
 * dozens of clips is one row; the Browse list drops down under the chips
 * (maintainer at the rig: "move assets under automation"). Three rows: loops (with
 * the performer cue), automation, assets; a row holds labelled groups.
 * @param {object[]} assetEntries the discovered Assets
 * @param {{ usedPreparedIds?: Set<string> }} [options] the Song's prepared ids
 */
export function paletteRows(assetEntries = [], { usedPreparedIds = new Set() } = {}) {
  const used = assetEntries.filter(({ id }) => usedPreparedIds.has(id));
  return [
    {
      id: 'loops',
      groups: [{
        label: 'LOOPS',
        chips: [
          ...RECORD_LENGTHS.map((durationBars) => ({
            kind: 'recordLoop', durationBars, label: `REC ${durationBars} bar${durationBars === 1 ? '' : 's'}`, testId: `chip-recordLoop-${durationBars}`,
          })),
          partEnd('playLoop', 'PLAY', 'chip-playLoop'),
          // Series OD (maintainer, 2026-09-30): adds notes into the loop's clip while
          // it plays; drops as one cycle of the loop, resizes in cycles.
          { kind: 'overdubLoop', durationBars: 'cycle', label: 'OVERDUB', testId: 'chip-overdubLoop' },
          partEnd('monitorOn', 'MONITOR', 'chip-monitorOn'),
          // Maintainer, 2026-09-18: the performer cue sits with the loop chips.
          { kind: 'cue', label: 'Cue', testId: 'chip-cue' },
          // Maintainer, 2026-09-18: CLICK forces the click on over its bars, whatever
          // the Song's capture-click mode says; it clicks exactly where it sits.
          partEnd('metronome', 'CLICK', 'chip-metronome'),
        ],
      }],
    },
    // Maintainer, 2026-09-18: no CUES row. HOLD AT END is the Part row's checkbox
    // (the same action, and the clearer per-Part control) and CONTINUE was a
    // label the runtime never read — a Part continues by default.
    {
      id: 'automation',
      groups: [{
        label: 'AUTOMATION',
        toggle: 'automation',
        chips: [
          { kind: 'setParam', label: 'Set', testId: 'chip-setParam' },
          partEnd('rampParam', 'Ramp ↓', 'chip-rampParam-down', { direction: 'down' }),
          partEnd('rampParam', 'Ramp ↑', 'chip-rampParam-up', { direction: 'up' }),
        ],
      }],
    },
    {
      id: 'assets',
      groups: [{
        label: 'CLIPS',
        empty: 'No prerecorded clips found · Refresh banks',
        chips: [
          ...used.map((asset) => partEnd('launchClip', asset.label, `chip-asset-${asset.id}`, { asset })),
          ...(assetEntries.length ? [{
            kind: 'browseAssets', label: `Browse ${assetEntries.length}`, testId: 'chip-browse-assets',
          }] : []),
        ],
      }],
    },
  ];
}

/** Every chip in the palette, in reading order. */
export function paletteChips(rows) {
  return rows.flatMap(({ groups }) => groups.flatMap(({ chips }) => chips));
}

/**
 * A lane takes the chips of its own kind; the capture click takes CLICK. S3e:
 * a Source's loop lane takes REC and PLAY; MONITOR goes to its Monitor lane
 * and automation to its rows, or to its collapsed margin, which finds the
 * row. A dim Bank lane still takes a MONITOR (the drop creates the Song Source).
 */
export function acceptsChip(lane, chip) {
  if (!lane || !chip) return false;
  if (LOOP_KINDS.has(chip.kind)) return lane.kind === 'source' || lane.kind === 'bank';
  if (chip.kind === 'monitorOn') return lane.kind === 'monitor' || lane.kind === 'bank';
  if (ASSET_KINDS.has(chip.kind)) return lane.kind === 'asset' && lane.laneId === chip.asset?.laneId;
  if (CUE_KINDS.has(chip.kind)) return lane.kind === 'cue';
  if (chip.kind === 'metronome') return lane.kind === 'captureClick';
  if (AUTOMATION_KINDS.has(chip.kind)) return lane.kind === 'automation' || lane.kind === 'group';
  return false;
}

/**
 * A chip's length where it lands: `partEnd` runs to the Part's end; `cycle`
 * (OVERDUB) is one cycle of its loop, or the room left when a cycle does not
 * fit (the compiler then refuses it by name); a point has none.
 */
export function chipDuration(chip, partBars, bar, { cycleBars = null } = {}) {
  if (chip.durationBars === undefined) return undefined;
  if (chip.durationBars === 'partEnd') return partBars - bar + 1;
  if (chip.durationBars === 'cycle') return Math.min(cycleBars ?? 1, partBars - bar + 1);
  return chip.durationBars;
}

/** `Guitar/send/Verb` → `Send · Verb`; a target with no track reads as written. */
export function paramLabel(target) {
  if (target === 'Main/volume') return 'Main volume';
  if (target === 'Song Bus/volume') return 'Song Bus volume';
  const parts = String(target ?? '').split('/');
  if (parts.length === 1) return parts[0];
  const [, kind, ...rest] = parts;
  if (kind === 'volume') return 'Volume';
  if (kind === 'pan') return 'Pan';
  if (kind === 'send') return `Send · ${rest.join('/')}`;
  if (kind === 'macro') return rest.join('/');
  return parts.at(-1);
}

/**
 * The words on a block (maintainer, S3d gate, 2026-09-10). KR walk (2026-09-15): no
 * bar count — `Loop 1 · 3` read as a loop number; the block's width is its
 * length, and its aria-label still says it.
 */
export function blockLabel(action, { assetLabel = (alias) => alias } = {}) {
  switch (action.type) {
    // Maintainer, 2026-09-18: the take's name alone; the red says REC.
    case 'recordLoop': return action.loop;
    // Series TV: a transposed PLAY says its shift, `Bass A +7`, `Bass A +4°`.
    case 'playLoop': return action.transpose ? `${action.loop} ${transposeLabel(action.transpose)}` : action.loop;
    // Series OD: the loop's name; the hatch says OVERDUB.
    case 'overdubLoop': return action.loop;
    case 'monitorOn': return 'Monitor';
    case 'launchClip': return assetLabel(action.asset);
    case 'triggerOneShot': return assetLabel(action.asset);
    case 'setParam': return `Set · ${paramLabel(action.target)} · ${action.value}`;
    case 'rampParam': {
      const direction = Number(action.to) < Number(action.from) ? '↓' : '↑';
      return `Ramp ${direction} · ${paramLabel(action.target)}`;
    }
    case 'cue': return action.text ?? '';
    case 'holdAtEnd': return 'Hold at end';
    case 'continueToNext': return 'Continue';
    case 'captureClick': return 'Capture click';
    case 'metronome': return 'Click';
    default: return action.type;
  }
}

function blockEnd(action) {
  return action.bar + (action.durationBars ?? 1);
}

function partActions(song, partId) {
  return song.parts.find(({ id }) => id === partId)?.actions ?? [];
}

// The Parts played before this Part's first occurrence, nearest first.
function earlierPartIds(song, partId) {
  const index = song.arrangement.findIndex((entry) => entry.partId === partId);
  if (index <= 0) return [];
  return song.arrangement.slice(0, index).map((entry) => entry.partId).reverse();
}

function latestEnding(actions) {
  return [...actions].sort((left, right) => blockEnd(right) - blockEnd(left))[0];
}

/** Loops with a REC on this Source completed before `bar` in the expanded arrangement. */
export function recordedLoopsBefore(song, partId, bar, source) {
  const isRecord = (action) => action.type === 'recordLoop' && action.source === source;
  const recorded = new Set([
    ...partActions(song, partId).filter((action) => isRecord(action) && blockEnd(action) <= bar),
    ...earlierPartIds(song, partId).flatMap((id) => partActions(song, id).filter(isRecord)),
  ].map(({ loop }) => loop));
  const loops = song.sources.find(({ alias }) => alias === source)?.loops ?? [];
  return loops.filter((loop) => recorded.has(loop));
}

/**
 * A PLAY block's loop, in order: the loop whose PLAY on this lane ends latest
 * before `bar` in this Part; else the PLAY that reaches the previous
 * arrangement entry's end on this lane; else the loop most recently RECorded
 * before `bar`, walking the arrangement backwards; else the Source's first loop.
 */
export function playLoopDefault(song, partId, bar, source) {
  const onLane = (type) => (action) => action.type === type && action.source === source;
  const here = partActions(song, partId);
  const playedBefore = latestEnding(here.filter((action) => onLane('playLoop')(action) && blockEnd(action) <= bar));
  if (playedBefore) return playedBefore.loop;
  const [previousId] = earlierPartIds(song, partId);
  const previous = song.parts.find(({ id }) => id === previousId);
  if (previous) {
    const reaching = latestEnding(previous.actions.filter((action) => (
      onLane('playLoop')(action) && blockEnd(action) === previous.bars + 1
    )));
    if (reaching) return reaching.loop;
  }
  const recordedHere = latestEnding(here.filter((action) => onLane('recordLoop')(action) && blockEnd(action) <= bar));
  if (recordedHere) return recordedHere.loop;
  for (const id of earlierPartIds(song, partId)) {
    const recorded = latestEnding(partActions(song, id).filter(onLane('recordLoop')));
    if (recorded) return recorded.loop;
  }
  return song.sources.find(({ alias }) => alias === source)?.loops[0];
}
