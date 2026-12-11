// S3e: per track, under its loop lane, a thin Monitor lane (always shown) and
// an automation disclosure: collapsed, a thin margin ticked where automation
// starts; open, its four rows. Master is a group of the same shape (E2), so
// open (maintainer, S3e walk, 2026-09-10). A row exists in the plan only through its
// blocks' `row`. Collapse state is per browser, never in the plan. Pure,
// except the localStorage reads.
import { AUTOMATION_ROWS } from './types.js';

export const MASTER_KEY = 'master';
const AUTOMATION_KINDS = new Set(['setParam', 'rampParam']);
const STORAGE_KEY = 'arranger.editor.groups';

const lastBar = (action) => action.bar + (action.durationBars ?? 1) - 1;
const covers = (action, bar) => action.bar <= bar && bar <= lastBar(action);

/** The Source that owns a target authored `<alias>/…`; anything else is Master's. */
export function automationOwner(target, sources) {
  const text = String(target ?? '');
  return [...sources].sort((left, right) => right.alias.length - left.alias.length)
    .find(({ alias }) => text.startsWith(`${alias}/`))?.alias ?? null;
}

function automationRows(key, actions, label, extra) {
  return Array.from({ length: AUTOMATION_ROWS }, (_, row) => ({
    id: `auto-${key}-${row}`, kind: 'automation', group: key, row, label: label(row),
    actions: actions.filter((action) => (action.row ?? 0) === row), ...extra,
  }));
}

/**
 * The lanes of one Part below its loop lanes: per Source, its Monitor lane
 * and its automation group; then Master's four rows.
 */
export function trackLanes(song, part, { label = (alias) => alias } = {}) {
  const automation = part.actions.filter(({ type }) => AUTOMATION_KINDS.has(type));
  const owner = (action) => automationOwner(action.target, song.sources);
  const sources = song.sources.map((source) => {
    const bank = new Set(song.sources.filter(({ sourceBankId }) => (
      sourceBankId && sourceBankId === source.sourceBankId
    )).map(({ alias }) => alias));
    const monitor = {
      id: `monitor-${source.alias}`, kind: 'monitor', source: source.alias, label: 'Monitor',
      actions: part.actions.filter(({ type, source: alias }) => type === 'monitorOn' && alias === source.alias),
      // Two Sources on one bank share its gate (any-on): each lane shows the other's.
      ghosts: part.actions.filter(({ type, source: alias }) => (
        type === 'monitorOn' && alias !== source.alias && bank.has(alias)
      )),
    };
    const owned = automation.filter((action) => owner(action) === source.alias);
    const group = {
      id: `group-${source.alias}`, kind: 'group', key: source.alias, source: source.alias,
      label: 'Automation',
      rows: automationRows(source.alias, owned, (row) => `Automation ${row + 1}`, { source: source.alias }),
    };
    return { source: source.alias, monitor, group };
  });
  // E2 (maintainer, 2026-09-15): Master collapses like a track. It was a plain
  // heading with four rows always open beneath it, so a Song that automates
  // nothing on Master carried four empty rows at the foot of every Part.
  const master = {
    id: `group-${MASTER_KEY}`, kind: 'group', key: MASTER_KEY, master: true,
    label: 'Master',
    rows: automationRows(
      MASTER_KEY,
      automation.filter((action) => owner(action) === null),
      (row) => `Automation ${row + 1}`,
      { master: true },
    ),
  };
  return { sources, master };
}

/** Every automation block a group holds, across its rows. */
export function groupAutomation(group) {
  return group.rows.flatMap(({ actions }) => actions);
}

/** The first row with no automation block at `bar`, or undefined when all four are taken there. */
export function rowForDrop(group, bar) {
  const taken = new Set(groupAutomation(group).filter((action) => covers(action, bar)).map(({ row }) => row));
  for (let row = 0; row < AUTOMATION_ROWS; row += 1) if (!taken.has(row)) return row;
  return undefined;
}

/**
 * A collapsed group's margin: a cell per bar, coloured where an automation
 * block runs (S3e walk: its length, as the Monitor band shows monitoring; S3R
 * walk: one band, no separate start tick).
 */
export function marginCells(group, bars) {
  const automation = groupAutomation(group);
  return Array.from({ length: bars }, (_, index) => ({
    bar: index + 1,
    automated: automation.some((action) => covers(action, index + 1)),
  }));
}

const sendLetter = (index) => String.fromCharCode(65 + index);

/**
 * What a Source's automation row can target, from what Live read for its
 * track (`automationTargets[sourceBankId]`): volume and pan always; a send
 * per return, lettered as Live letters them; each Rack macro by name.
 */
export function sourceTargetChoices(alias, read) {
  return [
    { value: `${alias}/volume`, label: 'Volume' },
    { value: `${alias}/pan`, label: 'Pan' },
    ...(read?.sends ?? []).map(({ name }, index) => ({
      value: `${alias}/send/${name}`, label: `Send ${sendLetter(index)} · ${name}`,
    })),
    ...(read?.macros ?? []).map(({ name }) => ({ value: `${alias}/macro/${name}`, label: name })),
  ];
}

export const MASTER_TARGET_CHOICES = Object.freeze([
  { value: 'Song Bus/volume', label: 'Song Bus volume' },
  { value: 'Main/volume', label: 'Main volume — carries the live input' },
]);

/** The first target no automation block in the Part uses across the new block's bars. */
export function defaultTarget(choices, partActions, bar, durationBars = 1) {
  const end = bar + durationBars - 1;
  const busy = new Set(partActions.filter((action) => (
    AUTOMATION_KINDS.has(action.type) && action.bar <= end && bar <= lastBar(action)
  )).map(({ target }) => target));
  return (choices.find(({ value }) => !busy.has(value)) ?? choices[0])?.value;
}

/** A chip's values: Set 0.85; Ramp ↓ 0.85 → 0; Ramp ↑ 0 → 0.85. */
export function automationValues(chip) {
  if (chip.kind === 'setParam') return { value: 0.85 };
  return chip.direction === 'up' ? { from: 0, to: 0.85 } : { from: 0.85, to: 0 };
}

export function readGroupState() {
  try {
    const state = JSON.parse(globalThis.localStorage?.getItem(STORAGE_KEY) ?? '{}');
    return state && typeof state === 'object' && !Array.isArray(state) ? state : {};
  } catch {
    return {};
  }
}

function writeGroupState(state) {
  try {
    globalThis.localStorage?.setItem(STORAGE_KEY, JSON.stringify(state));
  } catch {
    // A browser that keeps nothing keeps every group collapsed.
  }
}

/** Collapsed by default; a group's own choice wins over "all". */
export function groupOpen(songId, key, state = readGroupState()) {
  const own = state[`${songId}:${key}`];
  return typeof own === 'boolean' ? own : state.all === true;
}

export function setGroupOpen(songId, key, open) {
  writeGroupState({ ...readGroupState(), [`${songId}:${key}`]: open });
}

/** "All" sets every group of every Song; the Song's own choices give way. */
export function setAllGroupsOpen(songId, open) {
  const state = Object.fromEntries(Object.entries(readGroupState())
    .filter(([key]) => !key.startsWith(`${songId}:`)));
  writeGroupState({ ...state, all: open });
}
