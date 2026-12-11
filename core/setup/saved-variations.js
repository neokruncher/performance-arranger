// K3 (2026-09-15): a Rack's macro variations as the saved Set records them.
//
// Live's object model gives a Rack's variation count and selected index but no
// names and no stored values. The `.als` (gzip XML) does: under the Rack,
// `MacroVariations/MacroSnapshots/MacroSnapshot` holds `SnapshotName` and
// `MacroValues.N`, in index order. The maintainer (2026-09-15): labels come from the
// saved Set, assuming variations are not reordered without a save.
//
// A macro is mapped when some parameter carries `<KeyMidi>` with Channel 16
// (Live's macro channel) and `NoteOrController` equal to the macro's index,
// and the Rack that macro belongs to is the one the mapping reaches: the
// nearest Rack ABOVE the parameter's device, except that a Rack's own
// parameters (its Chain Selector) map to its own macros. A nested Rack's
// `MacroControls.N` are its parent's targets — the Selector Kit's pad wrappers
// relay the top macro that way, and map their own macro 15 to each Simpler's
// Sample Selector, which must not count as the top Rack's macro 15.
//
// Pure: no I/O. The runtime gunzips the Set and passes the XML.

const RACK_CLASSES = new Set(['InstrumentGroupDevice', 'DrumGroupDevice']);
const ANY_RACK = new Set([...RACK_CLASSES, 'AudioEffectGroupDevice', 'MidiEffectGroupDevice']);
const TRACK_TAGS = new Set(['MidiTrack', 'AudioTrack']);
const TAG = /<(\/?)([A-Za-z_][\w.]*)((?:\s+[\w.:-]+="[^"]*")*)\s*(\/?)>/gu;

function attribute(attributes, name) {
  return new RegExp(`\\s${name}="([^"]*)"`, 'u').exec(attributes)?.[1];
}

function unescape(value) {
  return value
    .replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&quot;', '"')
    .replaceAll('&apos;', "'").replaceAll('&amp;', '&');
}

/**
 * @param {string} xml the saved Set, decompressed
 * @param {string} trackName a track's `EffectiveName`
 * @returns {{ className: string, variations: { name: string, macroValues: number[] }[], mappedMacros: number[] } | null}
 *   null when the Set has no such track or the track's device chain holds no
 *   Instrument or Drum Rack at its top level.
 */
export function savedRackVariations(xml, trackName) {
  const stack = [];
  let track = null;
  let rack = null;
  let snapshot = null;
  let keyMidi = null;
  const mapped = new Set();
  const variations = [];

  const isDevice = (index) => stack[index - 1]?.name === 'Devices';
  const closeElement = (element) => {
    if (element === keyMidi?.element) {
      if (keyMidi.channel === 16 && Number.isInteger(keyMidi.controller)) mapped.add(keyMidi.controller);
      keyMidi = null;
    }
    if (element === snapshot?.element) {
      variations.push({
        name: snapshot.name,
        macroValues: [...snapshot.values.entries()].sort(([a], [b]) => a - b).map(([, value]) => value),
      });
      snapshot = null;
    }
    if (element === track?.element) track.closed = true;
  };

  for (const match of xml.matchAll(TAG)) {
    const [, closing, name, attributes, selfClosing] = match;
    if (closing) {
      const element = stack.pop();
      closeElement(element);
      if (track?.closed) break;
      if (element === rack?.element) rack.closed = true;
      continue;
    }
    const element = { name, attributes };
    stack.push(element);
    const depth = stack.length - 1;

    if (TRACK_TAGS.has(name) && !track) track = { element, matched: false };
    if (track && !track.matched && name === 'EffectiveName' && stack[depth - 2]?.name === track.element.name) {
      track.matched = unescape(attribute(attributes, 'Value') ?? '') === trackName;
      if (!track.matched) track = null;
    }

    if (track?.matched && !rack && RACK_CLASSES.has(name) && isDevice(depth)
      && stack[depth - 2]?.name === 'DeviceChain' && stack[depth - 3]?.name === 'DeviceChain'
      && stack[depth - 4] === track.element) {
      rack = { element, className: name, depth };
    }

    if (rack && !rack.closed) {
      if (name === 'MacroSnapshot' && stack[depth - 2]?.name === 'MacroVariations' && stack[depth - 3] === rack.element) {
        snapshot = { element, name: '', values: new Map() };
      }
      if (snapshot) {
        if (name === 'SnapshotName') snapshot.name = unescape(attribute(attributes, 'Value') ?? '');
        const value = /^MacroValues\.(\d+)$/u.exec(name);
        if (value) snapshot.values.set(Number(value[1]), Number(attribute(attributes, 'Value')));
      }
      if (name === 'KeyMidi' && mapsToRack(stack, depth, rack.element)) keyMidi = { element, channel: null, controller: null };
      if (keyMidi && stack[depth - 1] === keyMidi.element) {
        if (name === 'Channel') keyMidi.channel = Number(attribute(attributes, 'Value'));
        if (name === 'NoteOrController') keyMidi.controller = Number(attribute(attributes, 'Value'));
      }
    }

    if (selfClosing) {
      stack.pop();
      closeElement(element);
      if (track?.closed) break;
    }
  }

  if (!rack) return null;
  return {
    className: rack.className,
    variations,
    mappedMacros: [...mapped].sort((a, b) => a - b),
  };
}

// The Rack whose macro a KeyMidi at `depth` names: find the device that owns
// the parameter (the innermost element sitting directly in a `Devices`). A
// Rack's own `MacroControls.N` are targets of the Rack above it; any other
// parameter of a Rack is a target of that Rack; a non-Rack device's
// parameters are targets of the nearest Rack above the device.
function mapsToRack(stack, depth, rackElement) {
  let owner = -1;
  for (let index = depth - 1; index > 0; index -= 1) {
    if (stack[index - 1]?.name === 'Devices') { owner = index; break; }
  }
  if (owner < 0) return false;
  const inOwnMacros = stack.slice(owner + 1, depth).some(({ name }) => /^MacroControls\.\d+$/u.test(name));
  if (ANY_RACK.has(stack[owner].name) && !inOwnMacros) return stack[owner] === rackElement;
  for (let index = owner - 1; index > 0; index -= 1) {
    if (stack[index - 1]?.name === 'Devices' && ANY_RACK.has(stack[index].name)) return stack[index] === rackElement;
  }
  return false;
}

/**
 * K5: what the editor shows for a Source's Rack — the live summary (from the
 * Source refresh's inspectTracks) joined with the saved names. Null when the
 * track holds no Rack, or the reply is not a summary.
 * @param {{ variationCount: number, hasMacroMappings: boolean } | null} live
 * @param {{ variations: { name: string }[] } | null} saved
 */
export function variationReading(live, saved) {
  if (!live || !Number.isInteger(live.variationCount)) return null;
  const savedNames = Boolean(saved) && saved.variations.length === live.variationCount;
  return {
    count: live.variationCount,
    labels: labelVariations(saved, live.variationCount),
    hasMacroMappings: live.hasMacroMappings === true,
    savedNames,
  };
}

/**
 * Labels for a Rack's live variations: the saved names when the saved Set
 * holds exactly as many, otherwise `Variation N` (1-based) for each.
 * @param {{ variations: { name: string }[] } | null} saved
 * @param {number} liveCount
 */
export function labelVariations(saved, liveCount) {
  if (saved && saved.variations.length === liveCount) return saved.variations.map(({ name }) => name);
  return Array.from({ length: liveCount }, (_, index) => `Variation ${index + 1}`);
}
