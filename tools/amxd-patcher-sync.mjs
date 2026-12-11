/**
 * Keep a frozen container's patcher wiring in step with the source patcher.
 *
 * A frozen `.amxd` carries a snapshot of `device/Arranger.maxpat` taken
 * whenever someone last opened Max and froze it. Nothing checked that snapshot
 * afterwards, so it could drift from the source patcher indefinitely — and it
 * did. `cec74d2` (S10) rewired the transport tick through the v8 bridge so it
 * carries a timestamp:
 *
 *     source & production:  plugsync~ -> prepend transport_clock -> v8
 *     harness test device:  plugsync~ -> prepend transport_tick  -> node.script
 *
 * The runtime's `transport_tick` handler drops any tick without a finite
 * `observedAtUnixMs`, so the harness device could never mark the transport
 * ready and every `getTransport` failed with `transport.tick_unavailable`.
 * `npm run test:live:semantics` has been unrunnable since S10 for that reason
 * alone. Nothing reported it, because a frozen patcher was never compared with
 * anything.
 *
 * Rewrites are exact whole-string substitutions of one box's text, required to
 * be unique in the patcher bytes — the same discipline as
 * `amxd-normalize-paths.mjs`, and for the same reason: re-serialising a Max
 * patcher would rewrite tens of thousands of lines we have no business
 * touching.
 */
import { parseContainer, readPatcher, replacePatcher } from './amxd-container.mjs';

/**
 * Boxes whose TEXT legitimately differs per build. `obj-v8` and `obj-node`
 * name their build's payload (`tools/build-shell-runtime.mjs` writes them),
 * and `obj-status` holds whatever the device last displayed when it was
 * frozen, which the runtime overwrites on load.
 *
 * Text only. Their identity as connection endpoints is not variable at all,
 * and exempting connections that touch them is how the first draft of this
 * tool skipped the one edge it existed to repair: S10 moved the transport tick
 * from `obj-node` to `obj-v8`, and both are on this list.
 */
export const VARIABLE_BOXES = Object.freeze(['obj-v8', 'obj-node', 'obj-status']);

/**
 * Every connection, as a set of `source:outlet->destination:inlet`.
 *
 * A set, not a map keyed by source: a Max outlet fans out freely, and this
 * patcher's `obj-route:2` alone drives three destinations. Keying by source
 * collapsed them and invented drift on a device that matched perfectly.
 */
export function patcherEdges(patcher) {
  return new Set(
    (patcher?.lines ?? [])
      .map(({ patchline }) => patchline)
      .filter((line) => Array.isArray(line?.source) && Array.isArray(line?.destination))
      .map((line) => (
        `${line.source[0]}:${line.source[1]}->${line.destination[0]}:${line.destination[1]}`
      )),
  );
}

const parseEdge = (edge) => {
  const [source, destination] = edge.split('->');
  const [sourceId, outlet] = source.split(':');
  const [destinationId, inlet] = destination.split(':');
  return { sourceId, outlet, destinationId, inlet };
};

/**
 * Connections the frozen patcher should gain or lose, paired up per source
 * outlet. A pair is a repointing and can be repaired; anything unpaired is a
 * connection added or removed outright, which only a Max refreeze can supply.
 */
export function edgeDifferences(frozenEdges, sourceEdges) {
  const missing = [...sourceEdges].filter((edge) => !frozenEdges.has(edge));
  const extra = [...frozenEdges].filter((edge) => !sourceEdges.has(edge));
  const repointable = [];
  const unpaired = [];
  const byOutlet = new Map();
  for (const edge of missing) {
    const { sourceId, outlet } = parseEdge(edge);
    const key = `${sourceId}:${outlet}`;
    byOutlet.set(key, [...(byOutlet.get(key) ?? []), edge]);
  }
  const claimed = new Set();
  for (const edge of extra) {
    const { sourceId, outlet } = parseEdge(edge);
    const key = `${sourceId}:${outlet}`;
    const wanted = (byOutlet.get(key) ?? []).filter((candidate) => !claimed.has(candidate));
    // Exactly one on each side, or the intent is not determinable from here.
    if (wanted.length === 1 && extra.filter((other) => (
      `${parseEdge(other).sourceId}:${parseEdge(other).outlet}` === key
    )).length === 1) {
      claimed.add(wanted[0]);
      repointable.push({ from: edge, to: wanted[0] });
    } else unpaired.push({ frozen: edge });
  }
  for (const edge of missing) if (!claimed.has(edge)) unpaired.push({ source: edge });
  return { repointable, unpaired };
}

export function patcherBoxTexts(patcher) {
  return new Map(
    (patcher?.boxes ?? [])
      .map(({ box }) => box)
      .filter((box) => box?.id !== undefined && typeof box.text === 'string')
      .map((box) => [box.id, box.text]),
  );
}

/**
 * 2026-09-19: the Monitor live.menu's items (Off + one per MIDI Source of the
 * profile) live in the box's saved parameter attributes, not its text, so the
 * text-and-edges sync above carried nothing when the Source Bank grew from
 * six MIDI to eight: the patcher said MIDI 8, the frozen container still
 * offered six, and Push could not reach the two new Sources. One entry per
 * box that carries a `parameter_enum`: the items and the `parameter_mmax`
 * that must equal items - 1.
 */
export function patcherMenuEnums(patcher) {
  return new Map(
    (patcher?.boxes ?? [])
      .map(({ box }) => box)
      .filter((box) => box?.id !== undefined
        && Array.isArray(box.saved_attribute_attributes?.valueof?.parameter_enum))
      .map((box) => [box.id, {
        items: [...box.saved_attribute_attributes.valueof.parameter_enum],
        mmax: box.saved_attribute_attributes.valueof.parameter_mmax,
      }]),
  );
}

function frozenPatcher(buffer) {
  const parsed = parseContainer(buffer);
  const { json } = readPatcher(buffer, parsed);
  return JSON.parse(json.toString('utf8')).patcher;
}

export function frozenPatcherBoxTexts(buffer) {
  return patcherBoxTexts(frozenPatcher(buffer));
}

export function frozenPatcherEdges(buffer) {
  return patcherEdges(frozenPatcher(buffer));
}

export function frozenPatcherMenuEnums(buffer) {
  return patcherMenuEnums(frozenPatcher(buffer));
}

const sameMenu = (left, right) => (
  JSON.stringify(left.items) === JSON.stringify(right.items) && left.mmax === right.mmax
);

const escapeRegExp = (value) => String(value).replaceAll(/[.*+?^${}()|[\]\\]/gu, String.raw`\$&`);

/**
 * Repoint one connection in the raw patcher text.
 *
 * A patchline is `{"destination": [id, inlet], "source": [id, outlet]}`, and a
 * source outlet appears in exactly one of them, so matching on the pair pins
 * the line without re-serialising anything around it. Both field orders are
 * tried and the match must be unique, or the rewrite is refused.
 */
function repointConnection(text, sourceKey, from, to) {
  const [sourceId, outlet] = sourceKey.split(':');
  const sourceArray = String.raw`"source"\s*:\s*\[\s*"${escapeRegExp(sourceId)}"\s*,\s*${escapeRegExp(outlet)}\s*\]`;
  const fromArray = String.raw`"destination"\s*:\s*\[\s*"${escapeRegExp(from[0])}"\s*,\s*${escapeRegExp(from[1])}\s*\]`;
  const candidates = [
    new RegExp(`(${fromArray})([^}]*?${sourceArray})`, 'gu'),
    new RegExp(`(${sourceArray}[^}]*?)(${fromArray})`, 'gu'),
  ];
  const matches = candidates.map((pattern) => [...text.matchAll(pattern)]);
  const total = matches.reduce((sum, found) => sum + found.length, 0);
  if (total !== 1) {
    throw new Error(
      `BLOCKED: connection from ${sourceKey} matched ${total} patchlines; `
      + 'refusing an ambiguous rewrite',
    );
  }
  const replacement = `"destination": [ "${to[0]}", ${to[1]} ]`;
  const index = matches.findIndex((found) => found.length === 1);
  return index === 0
    ? text.replace(candidates[0], (whole, destination, rest) => `${replacement}${rest}`)
    : text.replace(candidates[1], (whole, lead) => `${lead}${replacement}`);
}

/**
 * Bring `buffer`'s frozen patcher wiring into line with `sourcePatcher`,
 * leaving the per-build boxes and every embedded payload alone. Returns the
 * new container and what it changed; idempotent once in step.
 */
/**
 * Rewrite one box's `parameter_enum` items and `parameter_mmax` inside the raw
 * patcher text, within that box's own declaration so another parameter's
 * identical max is never touched. Max serialises the array on one line
 * (`[ "Off", "MIDI 1" ]`); the bracket spacing it used is kept.
 */
function rewriteMenuEnum(text, id, wanted) {
  const idPattern = new RegExp(String.raw`"id"\s*:\s*${escapeRegExp(JSON.stringify(id))}`, 'gu');
  const idMatches = [...text.matchAll(idPattern)];
  if (idMatches.length !== 1) {
    throw new Error(
      `BLOCKED: box ${id} is declared ${idMatches.length} times in the frozen patcher; `
      + 'refusing an ambiguous menu rewrite',
    );
  }
  const start = idMatches[0].index;
  const nextBox = text.slice(start + idMatches[0][0].length).search(/"id"\s*:/u);
  const end = nextBox < 0 ? text.length : start + idMatches[0][0].length + nextBox;
  let region = text.slice(start, end);
  const enumPattern = /"parameter_enum"\s*:\s*\[(\s*)([^\]]*?)(\s*)\]/gu;
  const enums = [...region.matchAll(enumPattern)];
  const mmaxPattern = /"parameter_mmax"\s*:\s*(-?\d+(?:\.\d+)?)/gu;
  const mmaxes = [...region.matchAll(mmaxPattern)];
  if (enums.length !== 1 || mmaxes.length !== 1) {
    throw new Error(
      `BLOCKED: box ${id} carries ${enums.length} parameter_enum and ${mmaxes.length} `
      + 'parameter_mmax in the frozen patcher; refusing an ambiguous menu rewrite',
    );
  }
  const [whole, lead, , trail] = enums[0];
  region = region.replace(
    whole,
    `"parameter_enum": [${lead}${wanted.items.map((item) => JSON.stringify(item)).join(', ')}${trail}]`,
  );
  region = region.replace(mmaxes[0][0], `"parameter_mmax": ${wanted.mmax}`);
  return text.slice(0, start) + region + text.slice(end);
}

export function syncFrozenPatcher(buffer, sourcePatcher, {
  variableBoxes = VARIABLE_BOXES,
} = {}) {
  const parsed = parseContainer(buffer);
  const { json, terminated } = readPatcher(buffer, parsed);
  const frozen = JSON.parse(json.toString('utf8'));
  const skip = new Set(variableBoxes);
  const wanted = patcherBoxTexts(sourcePatcher);
  const present = patcherBoxTexts(frozen.patcher);

  let text = json.toString('latin1');
  const rewrites = [];

  // Connections first: S10's rewiring moved the transport tick's destination
  // from node.script to the v8 bridge, and the box text alone was only half of
  // it. A patcher whose text says transport_clock but still routes to
  // node.script is worse than one that is simply old.
  const wantedEdges = patcherEdges(sourcePatcher);
  const presentEdges = patcherEdges(frozen.patcher);
  const { repointable } = edgeDifferences(presentEdges, wantedEdges);
  for (const { from, to } of repointable) {
    const before = parseEdge(from);
    const after = parseEdge(to);
    text = repointConnection(
      text,
      `${before.sourceId}:${before.outlet}`,
      [before.destinationId, before.inlet],
      [after.destinationId, after.inlet],
    );
    rewrites.push({ connection: `${before.sourceId}:${before.outlet}`, from, to });
  }

  for (const [id, sourceText] of wanted) {
    if (skip.has(id)) continue;
    const frozenText = present.get(id);
    if (frozenText === undefined || frozenText === sourceText) continue;
    // Whole JSON string values, so a box text can never be confused with a
    // substring of some other field.
    const from = JSON.stringify(frozenText);
    const to = JSON.stringify(sourceText);
    const occurrences = text.split(from).length - 1;
    if (occurrences !== 1) {
      throw new Error(
        `BLOCKED: box ${id} text ${from} appears ${occurrences} times in the `
        + 'frozen patcher; refusing an ambiguous rewrite',
      );
    }
    text = text.replace(from, to);
    rewrites.push({ id, from: frozenText, to: sourceText });
  }

  const wantedMenus = patcherMenuEnums(sourcePatcher);
  const presentMenus = patcherMenuEnums(frozen.patcher);
  for (const [id, wanted] of wantedMenus) {
    const frozenMenu = presentMenus.get(id);
    if (!frozenMenu || sameMenu(frozenMenu, wanted)) continue;
    text = rewriteMenuEnum(text, id, wanted);
    rewrites.push({
      id: `${id} menu`,
      from: `${frozenMenu.items.join(' | ')} (mmax ${frozenMenu.mmax})`,
      to: `${wanted.items.join(' | ')} (mmax ${wanted.mmax})`,
    });
  }
  if (!rewrites.length) return { buffer, rewrites };

  const replacement = Buffer.from(text, 'latin1');
  const payload = terminated
    ? Buffer.concat([replacement, Buffer.from([0])])
    : replacement;
  const out = replacePatcher(buffer, payload);

  const after = frozenPatcherBoxTexts(out);
  for (const [id, sourceText] of wanted) {
    if (skip.has(id) || !after.has(id)) continue;
    if (after.get(id) !== sourceText) {
      throw new Error(`BLOCKED: self-verify: box ${id} did not take the source text`);
    }
  }
  const afterMenus = frozenPatcherMenuEnums(out);
  for (const [id, wanted] of wantedMenus) {
    if (!afterMenus.has(id)) continue;
    if (!sameMenu(afterMenus.get(id), wanted)) {
      throw new Error(`BLOCKED: self-verify: box ${id} did not take the source menu items`);
    }
  }
  const afterEdges = frozenPatcherEdges(out);
  if (afterEdges.size !== presentEdges.size) {
    throw new Error('BLOCKED: self-verify: the connection count changed');
  }
  for (const { to } of repointable) {
    if (!afterEdges.has(to)) {
      throw new Error(`BLOCKED: self-verify: connection ${to} did not repoint`);
    }
  }
  return { buffer: out, rewrites };
}

/**
 * S2R walk fix 3 (2026-09-09): the frozen container's saved parameter banks
 * against the source's. live.banks re-serialises its own state on every Max
 * save, and every committed container carried bank 0 alone while the source
 * declared two — Push 3 showed one bank and nothing noticed, because the
 * wiring sync above reads box texts and edges only. A missing or differing
 * bank is drift a release refuses on; the sync cannot add a bank, only a
 * refreeze whose loadbang created it can.
 */
export function frozenBankDrift(buffer, sourcePatcher) {
  const parsed = parseContainer(buffer);
  const { json } = readPatcher(buffer, parsed);
  const frozen = JSON.parse(json.toString('utf8')).patcher?.parameters?.parameterbanks ?? {};
  const wanted = sourcePatcher?.parameters?.parameterbanks ?? {};
  const drift = [];
  for (const [index, bank] of Object.entries(wanted)) {
    const present = frozen[index];
    if (!present) {
      drift.push({ id: `bank ${index} (${bank.name})`, frozen: '(absent)', source: JSON.stringify(bank) });
    } else if (JSON.stringify(present) !== JSON.stringify(bank)) {
      drift.push({ id: `bank ${index} (${bank.name})`, frozen: JSON.stringify(present), source: JSON.stringify(bank) });
    }
  }
  for (const index of Object.keys(frozen)) {
    if (!(index in wanted)) drift.push({ id: `bank ${index}`, frozen: JSON.stringify(frozen[index]), source: '(absent)' });
  }
  return drift;
}

/** Boxes that still differ and are not per-build — for a gate to refuse on. */
export function unexplainedBoxDrift(buffer, sourcePatcher, {
  variableBoxes = VARIABLE_BOXES,
} = {}) {
  const skip = new Set(variableBoxes);
  const wanted = patcherBoxTexts(sourcePatcher);
  const present = frozenPatcherBoxTexts(buffer);
  const drift = [];
  for (const [id, sourceText] of wanted) {
    if (skip.has(id)) continue;
    if (present.has(id) && present.get(id) !== sourceText) {
      drift.push({ id, frozen: present.get(id), source: sourceText });
    }
  }
  const presentMenus = frozenPatcherMenuEnums(buffer);
  for (const [id, wanted] of patcherMenuEnums(sourcePatcher)) {
    const frozenMenu = presentMenus.get(id);
    if (frozenMenu && !sameMenu(frozenMenu, wanted)) {
      drift.push({
        id: `${id} menu`,
        frozen: `${frozenMenu.items.join(' | ')} (mmax ${frozenMenu.mmax})`,
        source: `${wanted.items.join(' | ')} (mmax ${wanted.mmax})`,
      });
    }
  }
  const { repointable, unpaired } = edgeDifferences(
    frozenPatcherEdges(buffer),
    patcherEdges(sourcePatcher),
  );
  for (const { from, to } of repointable) drift.push({ id: from, frozen: from, source: to });
  for (const entry of unpaired) {
    drift.push({
      id: entry.frozen ?? entry.source,
      frozen: entry.frozen ?? '(absent)',
      source: entry.source ?? '(absent)',
    });
  }
  return drift;
}
