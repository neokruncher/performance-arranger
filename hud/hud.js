import {
  PERFORMANCE_STATES as PERFORMANCE_STATE_NAMES,
  createHudView,
  isHudEvent,
  mergeHudView,
  reduceHudEvent,
} from './event-contract.js';
import { TransportClock } from './transport-clock.js';
// E6: one wording for a refused Source, shared with the editor.
import { refusedSourcesText } from './source-readiness.js';
import { errorClass, internalFaultText } from './error-class.js';

const TOKEN_PATTERN = /^[a-f0-9]{64}$/u;
const PERFORMANCE_STATES = new Set(PERFORMANCE_STATE_NAMES);
const TONES = new Set([
  'recording',
  'imminent',
  'playing',
  'queued',
  'warning',
  'monitoring',
  'stopped',
  'unavailable',
  'override',
  'error',
]);

const elements = {
  hud: document.querySelector('[data-testid="hud"]'),
  showPosition: document.querySelector('[data-testid="show-position"]'),
  songName: document.querySelector('[data-testid="song-name"]'),
  tempo: document.querySelector('[data-testid="tempo"]'),
  cue: document.querySelector('[data-testid="cue"]'),
  actionFace: document.querySelector('[data-testid="action-face"]'),
  status: document.querySelector('[data-testid="status"]'),
  showFollow: document.querySelector('[data-testid="show-follow"]'),
  setList: document.querySelector('[data-testid="set-list"]'),
  setListName: document.querySelector('[data-testid="set-list-name"]'),
  setListRows: document.querySelector('[data-testid="set-list-rows"]'),
  statusCue: document.querySelector('[data-testid="status-cue"]'),
  statusKicker: document.querySelector('[data-testid="status-kicker"]'),
  statusPrimary: document.querySelector('[data-testid="status-primary"]'),
  statusSecondary: document.querySelector('[data-testid="status-secondary"]'),
  beatCell: document.querySelector('[data-testid="beat-cell"]'),
  beatCount: document.querySelector('[data-testid="beat-count"]'),
  barCount: document.querySelector('[data-testid="bar-count"]'),
  songLayout: document.querySelector('[data-testid="song-layout"]'),
  layoutGrid: document.querySelector('[data-testid="layout-grid"]'),
  layoutCaption: document.querySelector('[data-testid="layout-caption"]'),
  runtimeMessage: document.querySelector('[data-testid="runtime-message"]'),
  staleOverlay: document.querySelector('[data-testid="stale-overlay"]'),
  staleText: document.querySelector('[data-testid="stale-text"]'),
  connection: document.querySelector('[data-testid="connection"]'),
  monitorRail: document.querySelector('[data-testid="monitor-rail"]'),
  monitorAudio: document.querySelector('[data-testid="monitor-audio"]'),
  monitorMidi: document.querySelector('[data-testid="monitor-midi"]'),
};

const EMPTY_VIEW = createHudView();

let view = structuredClone(EMPTY_VIEW);
// V1a: bumped whenever an event writes the cue; captured before a /state
// request and compared when it answers.
// V1a/H9: one revision per top-level view key, counted when the event stream
// changes it. A /state snapshot captures the map when it is asked for and,
// when it answers, drops every key whose count moved in between.
let eventRevisions = {};
// H9: each row control follows the engine's own rule (core/sched/
// state-machine.js): Hold requires Running, Skip requires Running or Holding,
// Continue requires Holding. A control that cannot act must look like it.
const CONTROL_STATES = {
  hold: new Set(['Running']),
  skip: new Set(['Running', 'Holding']),
  continue: new Set(['Holding']),
  // S2e: the monitor rail at Idle and Ready; S2f (maintainer, 2026-09-09: "policy
  // yes"): and while a Song is Running (count-in included), Paused or
  // Holding — the runtime routes it through the show's own gate controller.
  // A Song change (Transitioning) owns the gates for the moment.
  monitor: new Set(['Idle', 'Ready', 'Running', 'CountIn', 'Paused', 'Holding']),
};
// H9: controls with a request in flight, by name, so a second tap waits.
const pendingControls = new Set();
let sessionToken = null;
let socket = null;
let startupTransportAction = null;
let performanceBusy = false;
let lastEventAt = 0;
let reconnectDelayMs = 1_000;
let reconnectTimer = null;
let watchdogBusy = false;
let hasConnectedBefore = false;

// S10: only source-stamped transport samples anchor display time. Semantic
// event beats retain their meaning without becoming accidental clock resets.
const clock = new TransportClock();

// One displayed (meter-denominator) beat, in Live quarter-note beats.
function denominatorBeat(map) {
  const num = Number(map?.timeSig?.num);
  return num > 0 && map.barBeats > 0 ? map.barBeats / num : 1;
}

// Absolute song position projected from the compiled part index and its
// absolute start beat published in hudState.
function songPosition() {
  const map = view.songMap;
  const beat = clock.value();
  const index = view.part?.index;
  const startBeat = view.part?.startBeat;
  if (
    !map || !(map.barBeats > 0) || !Number.isFinite(beat)
    || !Number.isInteger(index) || !Number.isFinite(startBeat)
  ) return null;
  const part = map.parts?.[index];
  if (!part) return null;
  const absBarFloat = (part.startBar - 1) + (beat - startBeat) / map.barBeats;
  return { map, part, beat, absBarFloat, bar: Math.floor(absBarFloat) + 1 };
}

// Series OD: an OVERDUB is a capture the performer prepares for, like a REC.
const CAPTURE_MARKER_KINDS = new Set(['recordLoop', 'overdubLoop']);

function nextRecordMarker(map, afterBar) {
  return (map?.markers ?? []).find((marker) => (
    CAPTURE_MARKER_KINDS.has(marker.kind) && marker.songBar > afterBar
  )) ?? null;
}

function nextAssetMarker(map, fromBar) {
  return (map?.markers ?? []).find((marker) => (
    ['launchClip', 'triggerOneShot'].includes(marker.kind) && marker.songBar >= fromBar
  )) ?? null;
}

let renderedSongMap = null;
let renderedSongMapKey = null;
let playheadElement = null;

function layoutBlock(map, cls, startBar, bars, text, spoken = text) {
  const block = document.createElement('div');
  block.className = `layout-block ${cls}`;
  block.dataset.startBar = String(startBar);
  block.dataset.bars = String(bars);
  block.style.left = `${((startBar - 1) / map.totalBars) * 100}%`;
  block.style.width = `calc(${(bars / map.totalBars) * 100}% - 2px)`;
  block.textContent = text;
  if (spoken !== text) {
    block.title = spoken;
    block.setAttribute('aria-label', spoken);
  }
  return block;
}

// S3R walk (maintainer, 2026-09-11): each row is sized by the grid, not stretched:
// the ruler hugs its numbers, Parts and Click are thin, and the Source and
// Asset lanes share what is left, twice as tall as Parts at most and shrinking
// alike so every lane stays in view.
// Item 1 (maintainer, 2026-09-16, in two steps). First the rows were given fr shares
// so they spent the whole block instead of leaving dead space under the last
// lane. Then the thin controls row handed the block another 134px and that
// turned pathological at the sparse end: a one-Source Song drew a single 459px
// slab. The maintainer: "we need to cap".
//
// So the maxima are capped in px and the minima stay at 10px. A lane never
// exceeds `--layout-lane-max`; below that it still shrinks alike as lanes are
// added, which is what keeps the maintainer's invariant -- always see every track --
// true at ten Sources. The cost, deliberately accepted, is that a sparse Song
// leaves space under its last lane. `.layout-grid` is `align-content: start`
// so that space collects at the bottom rather than spreading between rows.
const LAYOUT_ROW_SIZES = Object.freeze({
  ruler: '16px',
  thin: 'minmax(10px, var(--layout-thin))',
  lane: 'minmax(10px, var(--layout-lane-max))',
});
let layoutRowSizes = [];

function layoutRow(label, laneName = null, size = 'lane', labelNode = null) {
  const rowLabel = labelNode ?? document.createElement('div');
  if (!labelNode) {
    rowLabel.className = 'layout-row-label';
    rowLabel.textContent = label;
  }
  const track = document.createElement('div');
  track.className = 'layout-track';
  if (laneName !== null) track.dataset.lane = laneName;
  elements.layoutGrid.append(rowLabel, track);
  layoutRowSizes.push(LAYOUT_ROW_SIZES[size]);
  elements.layoutGrid.style.gridTemplateRows = layoutRowSizes.join(' ');
  return track;
}

// Maintainer, 2026-09-25/30 (candidate A, ~/Desktop/hud-mockups/lane-mute): a
// Source lane's label is its mute. It names the track the lane plays on —
// `M5`, the rail's own shortening of `ARR-S5-MIDI` — over the Source's name,
// and the whole cell is the target, so it can still be hit when ten Sources
// shrink the lanes. One tap mutes the lane's loop tracks, a second un-mutes;
// Stop and Panic clear it and so does the end of the Song. Pressed is what the
// runtime reports (`view.laneMutes`), never what was tapped.
function laneLabelButton(source, shown, track) {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'layout-row-label lane-label';
  button.dataset.laneMute = source;
  button.dataset.laneTrack = track ? shortMonitorLabel(track) : '';
  button.setAttribute('aria-pressed', 'false');
  const meta = document.createElement('span');
  meta.className = 'lane-meta';
  meta.textContent = button.dataset.laneTrack;
  const name = document.createElement('span');
  name.className = 'lane-name';
  name.textContent = shown;
  button.append(meta, name);
  button.addEventListener('click', () => {
    const muted = button.getAttribute('aria-pressed') === 'true';
    void sendControlCommand(
      'laneMute',
      `${muted ? 'Un-mute' : 'Mute'} ${shown}`,
      button,
      { source, muted: !muted },
      `laneMute:${source}`,
    );
  });
  return button;
}

// Offered while a Song engine plays, paused or holding — the Show refuses it
// at Ready, at Complete and mid-transition, so the HUD does not offer it there.
const LANE_MUTE_STATES = new Set(['Running', 'CountIn', 'Paused', 'Holding']);

function renderLaneMutes(state) {
  const muted = new Set(Array.isArray(view.laneMutes) ? view.laneMutes : []);
  const available = LANE_MUTE_STATES.has(state);
  document.querySelectorAll('[data-lane-mute]').forEach((button) => {
    const source = button.dataset.laneMute;
    const isMuted = muted.has(source);
    button.setAttribute('aria-pressed', String(isMuted));
    button.disabled = !available || pendingControls.has(`laneMute:${source}`);
    button.nextElementSibling?.classList.toggle('lane-muted', isMuted);
    const meta = [button.dataset.laneTrack, isMuted ? 'Muted' : null].filter(Boolean).join(' \u00b7 ');
    const metaNode = button.querySelector('.lane-meta');
    if (metaNode && metaNode.textContent !== meta) metaNode.textContent = meta;
    button.title = isMuted ? 'Tap to un-mute this lane' : 'Tap to mute this lane';
  });
}

// A finite playback marker spans its own duration; an open-ended one runs to
// the next matching stop marker, else to the end of the song.
function playbackSpanBars(map, marker, stopKind, matches) {
  if (Number.isInteger(marker.durationBars)) return marker.durationBars;
  const stop = (map.markers ?? []).find((candidate) => (
    candidate.kind === stopKind
    && candidate.songBar > marker.songBar
    && matches(candidate)
  ));
  return (stop?.songBar ?? map.totalBars + 1) - marker.songBar;
}

function rebuildSongLayout(map) {
  renderedSongMap = map;
  renderedSongMapKey = map ? JSON.stringify(map) : null;
  elements.layoutGrid.replaceChildren();
  layoutRowSizes = [];
  elements.layoutGrid.style.removeProperty('grid-template-rows');
  playheadElement = null;
  elements.songLayout.hidden = !map;
  if (!map) return;

  const ruler = layoutRow('', null, 'ruler');
  ruler.classList.add('layout-ruler');
  ruler.dataset.testid = 'layout-ruler';
  const tickStep = map.totalBars <= 16 ? 1 : map.totalBars <= 32 ? 2 : 4;
  for (let bar = 1; bar <= map.totalBars; bar += tickStep) {
    const tick = document.createElement('span');
    tick.style.left = `${((bar - 1) / map.totalBars) * 100}%`;
    tick.textContent = String(bar);
    ruler.append(tick);
  }

  const partsTrack = layoutRow('Parts', null, 'thin');
  partsTrack.classList.add('layout-thin');
  partsTrack.dataset.testid = 'layout-parts';
  for (const part of map.parts ?? []) {
    partsTrack.append(layoutBlock(map, 'part', part.startBar, part.bars, part.name));
  }

  // Maintainer, 2026-09-18: the Click row is the windows the runtime opens — the
  // Song's capture-click mode and its CLICK blocks — carried by the song map
  // (hud/event-contract.js deriveSongMap), not a bar guessed before each REC.
  const clickWindows = map.clickWindows ?? [];
  if (clickWindows.length) {
    const clickTrack = layoutRow('Click', null, 'thin');
    clickTrack.classList.add('layout-thin');
    clickTrack.dataset.testid = 'layout-click';
    for (const { startBar, bars } of clickWindows) {
      clickTrack.append(layoutBlock(map, 'click', startBar, bars, 'Click'));
    }
  }

  const lanes = new Map();
  for (const marker of map.markers ?? []) {
    if (!['recordLoop', 'playLoop', 'overdubLoop'].includes(marker.kind) || !marker.source) continue;
    if (!lanes.has(marker.source)) lanes.set(marker.source, []);
    lanes.get(marker.source).push(marker);
  }
  for (const [source, markers] of lanes) {
    // HP4 (2026-09-17): the lane is IDENTIFIED by the alias and LABELLED by
    // the one name the Source shows (T6), which the song map carries as
    // `sourceName` when the two differ. Renaming the Bank card to `Guitar`
    // used to leave the lane saying `Loop 1` while the editor said `Guitar`.
    const shown = markers.find(({ sourceName }) => sourceName)?.sourceName ?? source;
    const laneTrack = layoutRow(shown, source, 'lane', laneLabelButton(source, shown, map.sourceTracks?.[source]));
    laneTrack.dataset.laneKind = 'source';
    for (const marker of markers) {
      // Maintainer, 2026-09-20: a block says which take it is and nothing else —
      // red is a record and green is a play, as they are in the editor, so
      // the verb was two words of the lane's width spent saying the colour.
      // The spoken label keeps the verb; only the printed one drops it.
      const take = marker.loop ?? shown;
      if (marker.kind === 'recordLoop') {
        laneTrack.append(layoutBlock(
          map, 'record', marker.songBar,
          marker.durationBars ?? 1,
          take, `Record ${take}`,
        ));
      } else if (marker.kind === 'overdubLoop') {
        // Series OD: the loop plays and takes notes — green under a red hatch.
        laneTrack.append(layoutBlock(
          map, 'overdub', marker.songBar,
          marker.durationBars ?? 1,
          take, `Overdub ${take}`,
        ));
      } else {
        // A synthetic marker is sustained playback carried out of a capture
        // window — drawn as a play span, dimmed as a continuation.
        laneTrack.append(layoutBlock(
          map, marker.synthetic ? 'play continued' : 'play', marker.songBar,
          playbackSpanBars(map, marker, 'stopLoop', (stop) => (
            stop.source === marker.source && stop.loop === marker.loop
          )),
          take, `Play ${take}`,
        ));
      }
    }
  }

  // HP3 (maintainer, 2026-09-17): a lane per Asset, exactly like a Source.
  //
  // One shared `Assets` row used to hold every launchClip and triggerOneShot
  // in the Song, however many distinct Assets there were, with the blocks
  // positioned absolutely inside it from `songBar`/`bars`. Two Assets sounding
  // at the same bar therefore occupied the same pixels and only the last one
  // painted was visible. Proved, not assumed: a Song launching `Hit 1` and
  // `Pad Swell` both at bar 3 for two bars drew them at identical
  // `left: 592, right: 1004`, and `Pad Swell` covered `Hit 1` entirely.
  // Nothing warned — the HUD looked correct while showing one Asset where two
  // would sound.
  //
  // The maintainer chose a lane each over stacking sub-rows on collision and over
  // drawing the collision honestly, for the same reason Sources have one each:
  // "i want to always see all tracks". The cost is rows, and rows shrink every
  // lane alike toward the 10px floor — which is why the full-rig-plus-Assets
  // case is measured at both widths rather than argued about.
  const assetLanes = new Map();
  for (const marker of map.markers ?? []) {
    if (!['launchClip', 'triggerOneShot'].includes(marker.kind)) continue;
    // `asset` is the identity and `label` is what it is called. Either can be
    // missing; a marker with neither still gets its own lane rather than being
    // silently merged into another Asset's, because merging is the bug.
    const key = marker.asset ?? marker.label ?? 'Clip';
    if (!assetLanes.has(key)) {
      assetLanes.set(key, { label: marker.label ?? marker.asset ?? 'Clip', markers: [] });
    }
    assetLanes.get(key).markers.push(marker);
  }
  for (const [asset, { label, markers }] of assetLanes) {
    const assetTrack = layoutRow(label, asset);
    assetTrack.dataset.laneKind = 'asset';
    for (const marker of markers) {
      const bars = marker.kind === 'triggerOneShot'
        ? 1
        : playbackSpanBars(map, marker, 'stopAsset', (stop) => stop.asset === marker.asset);
      assetTrack.append(layoutBlock(
        map, 'asset', marker.songBar, bars, marker.label ?? marker.asset ?? 'Clip',
      ));
    }
  }

  playheadElement = document.createElement('div');
  playheadElement.className = 'playhead';
  playheadElement.dataset.testid = 'playhead';
  playheadElement.hidden = true;
  elements.layoutGrid.append(playheadElement);

  // Item 1 (maintainer, 2026-09-17): the "16 BARS · 120 BPM · 4/4" line is gone --
  // its room goes to the lanes. The bar count is legible from the ruler, the
  // tempo is already in the header, and the meter never changes mid-Song.
}

function authHeaders(extra = {}) {
  return sessionToken ? { authorization: `Bearer ${sessionToken}`, ...extra } : { ...extra };
}

// F7c: the overlay's secondary line distinguishes a network drop (reconnect
// will fix it) from an auth rejection after a runtime restart (only the new
// one-time link can fix it).
const STALE_DETAIL_RECONNECTING = 'Connection lost · reconnecting…';
const STALE_DETAIL_SESSION_REPLACED = 'session replaced — open the new link';

function setStale(stale, detail = STALE_DETAIL_RECONNECTING) {
  if (elements.staleOverlay) elements.staleOverlay.hidden = !stale;
  if (elements.staleText) elements.staleText.textContent = detail;
}

function staleDetailFor(error) {
  return error?.status === 401 ? STALE_DETAIL_SESSION_REPLACED : undefined;
}

function setPerformanceBusy(busy) {
  performanceBusy = busy;
  renderControlAvailability();
  // V1: the action face reads performanceBusy too, and only the row controls
  // were being repainted here. The face's last paint therefore happened while
  // the operation was still running, so it kept its disabled look after the
  // operation freed it — a control that CAN act must stop saying it cannot.
  renderActionFace();
}

function safeText(value, fallback = '—') {
  const text = String(value ?? '').trim();
  return text || fallback;
}

function tone(value, fallback = 'stopped') {
  return TONES.has(value) ? value : fallback;
}

function setTone(element, value) {
  for (const name of TONES) element.classList.remove(`tone-${name}`);
  const next = tone(value);
  element.classList.add(`tone-${next}`);
  element.dataset.tone = next;
}

// F12d: the runtime message is a transient toast for errors and warnings
// only; everything else the performer reads lives in the status cell.
const TOAST_MS = 4_000;
let toastTimer = null;
let toastText = null;

function renderToast(message) {
  const toast = message && ['error', 'warning'].includes(message.tone ?? 'error')
    ? message
    : null;
  elements.runtimeMessage.hidden = !toast;
  if (!toast) {
    toastText = null;
    clearTimeout(toastTimer);
    toastTimer = null;
    return;
  }
  elements.runtimeMessage.textContent = safeText(toast.text);
  setTone(elements.runtimeMessage, toast.tone ?? 'error');
  if (toast.text === toastText) return;
  toastText = toast.text;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    toastTimer = null;
    if (view.message?.text !== toastText) return;
    view = { ...view, message: null };
    render();
  }, TOAST_MS);
}

function syncSongLayout() {
  const map = view.songMap ?? null;
  if (map === renderedSongMap) return;
  // Identity changes on every serialized frame; rebuild only on real change.
  const key = map ? JSON.stringify(map) : null;
  if (key === renderedSongMapKey) {
    renderedSongMap = map;
    return;
  }
  rebuildSongLayout(map);
}

function render() {
  const state = PERFORMANCE_STATES.has(view.performanceState) ? view.performanceState : 'Idle';
  clock.setView({ performanceState: state, bpm: view.show?.bpm });
  elements.hud.dataset.state = state;
  syncSongLayout();
  // Item 1 (maintainer, 2026-09-16): the eyebrow row is gone and the count rides
  // the title. HP5 (maintainer, 2026-09-17): it moved again, to the column above the
  // flashing beat square, with the current Song's follow action stacked under
  // it — and it reads `1 of 8` rather than `1/8`, which beside a beat square
  // showing `6/12` and `118 · 4/4` could be read as a meter or an eighth note.
  elements.showPosition.textContent = view.show?.index && view.show?.total
    ? `${view.show.index} of ${view.show.total}`
    : '—';
  elements.songName.textContent = safeText(view.show?.song, 'Arranger');
  // HP2 (maintainer, 2026-09-17): "Just need small indicator as not monitored
  // much." The tempo and the meter are one small line in the beat square now,
  // not a box of their own in the header. The meter comes from the Song map
  // (`timeSig`), which is the only place it exists; with no map loaded the
  // line is the tempo alone.
  const sig = view.songMap?.timeSig;
  const meter = Number(sig?.num) > 0 && Number(sig?.den) > 0 ? `${sig.num}/${sig.den}` : null;
  const bpm = Number.isFinite(Number(view.show?.bpm)) ? String(view.show.bpm) : '—';
  setTextIfChanged(elements.tempo, meter ? `${bpm} \u00b7 ${meter}` : bpm);
  renderActionFace();
  renderStatus(pulseInputs());
  renderShowFollow();
  renderSetList();
  renderToast(view.message);
  renderControlAvailability();
  schedulePulse();
}

// S4e: the toggle's two glyphs, inline so the HUD needs no icon font.
const GLYPHS = {
  Pause: '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="6" y="5" width="4" height="14" rx="1"/><rect x="14" y="5" width="4" height="14" rx="1"/></svg>',
  Resume: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7 5v14l12-7z"/></svg>',
};

// HP2: Hear take is a glyph as well, so the word that used to be its face is
// now its accessible name, and the glyph itself says which way the action
// points — headphones to start listening, a stop square while it plays.
const LISTEN_GLYPHS = {
  'Hear take': '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 1c-4.97 0-9 4.03-9 9v7c0 1.66 1.34 3 3 3h3v-8H5v-2c0-3.87 3.13-7 7-7s7 3.13 7 7v2h-4v8h3c1.66 0 3-1.34 3-3v-7c0-4.97-4.03-9-9-9z"/></svg>',
  'Stop take': '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="6" y="6" width="12" height="12" rx="1.5"/></svg>',
};

function renderControlAvailability() {
  const state = PERFORMANCE_STATES.has(view.performanceState) ? view.performanceState : 'Idle';
  const active = ['Running', 'Holding', 'Transitioning', 'CountIn'].includes(state);
  const paused = state === 'Paused';
  const byAction = (action) => document.querySelector(`[data-performance-action="${action}"]`);
  const toggle = byAction('toggle');
  const previous = byAction('previous-song');
  const next = byAction('next-song');
  if (toggle) {
    const label = paused ? 'Resume' : 'Pause';
    if (toggle.getAttribute('aria-label') !== label) {
      toggle.innerHTML = GLYPHS[label];
      toggle.setAttribute('aria-label', label);
      toggle.title = label;
    }
    toggle.disabled = performanceBusy || (!active && !paused);
  }
  if (previous) previous.disabled = performanceBusy || !(Number(view.show?.index) > 1);
  if (next) {
    next.disabled = performanceBusy
      || !(Number(view.show?.index) < Number(view.show?.total));
  }
  // V2 (maintainer, 2026-09-07): Restart Song replaces Cancel rec and Re-record.
  //
  // Corrected at the rig on 2026-09-08. It was offered only while the Song was
  // moving or paused, which withdrew it at exactly the moment a performer
  // reaches for it: stopping mid-Song to redo a take leaves the show
  // `Complete`, and the button greyed out. The runtime never had that
  // restriction — `restartCurrentSong` handles the Idle/Complete case
  // explicitly and stops Live itself — so this was the HUD refusing a press the
  // engine would have honoured, and V1's "never offer a control that cannot do
  // anything" applied to a control that could.
  //
  // The cost was not one missing button. With this unreachable, the next Start
  // refused with `slot.capture_occupied`, whose message reads "Reset, then
  // Start", and Reset returns to the top of the Setlist — so the control added
  // to avoid a whole-Setlist reset vanished, and the error text then routed him
  // into that reset. What it actually needs is a Song to restart, and no
  // operation in flight — asked with the same signal Last/Next Song use, because
  // a published frame's `show` carries `{ index, total, song, bpm }` and need
  // not carry a songId at all.
  const restartSong = byAction('restart-song');
  if (restartSong) restartSong.disabled = performanceBusy || !(Number(view.show?.index) > 0);
  // PF6: Restart Set (today's reset) is a row button, disabled only while busy.
  const restartSet = byAction('reset');
  if (restartSet) restartSet.disabled = performanceBusy;
  // E4 (maintainer at the rig, 2026-09-15): at Complete the only face was RESTART
  // SONG, which DELETES this Song's takes — the one control offered at the
  // moment the performer wants to study the take destroyed it. This plays it
  // back from the top instead, and the same press stops it. Hidden everywhere
  // else, because nothing else can act on it (V1: never offer a control that
  // cannot do anything).
  // Item 1 (maintainer, 2026-09-16): it is the only control that comes and goes with
  // state, and on one line its collapse would shove every other button
  // sideways mid-show. So it RESERVES its slot: `visibility: hidden` keeps the
  // geometry while taking it out of the accessibility tree and the tab order,
  // and `disabled` keeps it unclickable. Nothing else moves.
  const listen = byAction('listen');
  if (listen) {
    const take = view.take;
    const reserved = state !== 'Complete' || !take;
    listen.classList.toggle('reserved', reserved);
    listen.setAttribute('aria-hidden', String(reserved));
    listen.tabIndex = reserved ? -1 : 0;
    listen.disabled = performanceBusy || reserved;
    const label = take?.listening === true ? 'Stop take' : 'Hear take';
    if (listen.getAttribute('aria-label') !== label) {
      listen.innerHTML = LISTEN_GLYPHS[label];
      listen.setAttribute('aria-label', label);
    }
    // The take's own name has nowhere to be read now that the button is a
    // shape, so it rides the tooltip behind the action.
    listen.title = take?.name ? `${label} \u00b7 ${take.name}` : label;
  }
  // F12b: Start, Stop, and Reset are faces of the action panel; the row
  // keeps only the capture controls, reachable while the set moves.
  document.querySelectorAll('[data-control]').forEach((button) => {
    const control = button.dataset.control;
    const allowed = CONTROL_STATES[control];
    button.disabled = performanceBusy
      || pendingControls.has(control)
      || !(allowed ? allowed.has(state) : active);
  });
  renderMonitorRail(state);
  renderLaneMutes(state);
  const edit = document.querySelector('[data-navigation="editor"]');
  if (edit) edit.disabled = performanceBusy;
}

// S2e: the monitor rail. Cells are rebuilt only when the Source list changes
// (ids, track names, sounds); a state frame otherwise just repaints pressed
// and disabled, so a tap never lands on a cell that was replaced under it.
// Pressed is what the runtime reports, never what was tapped.
let renderedMonitorKey = null;

// HP1 (maintainer, 2026-09-17): the rail is two 3x2 groups side by side, so a cell
// is ~36px wide and the track name cannot fit. `ARR-S1-MIDI` shows as `M1` by
// the rig's own ARR-S<n>-<Audio|MIDI> shape. Display only, and safe against a
// Source rename: the rail is fed the Live track name (`monitorSourceBank`,
// device/src/runtime-main.mjs), which is K11 — "the track a Source plays on
// says so". A track named anything else is shown as it is rather than
// abbreviated to something wrong.
const MONITOR_TRACK_SHAPE = /^ARR-S(\d+)-(Audio|MIDI)$/iu;

function shortMonitorLabel(track) {
  const match = MONITOR_TRACK_SHAPE.exec(track ?? '');
  if (!match) return track ?? '';
  return `${match[2].toLowerCase() === 'midi' ? 'M' : 'A'}${match[1]}`;
}

function monitorCell({ id, track, sound, type, routed }) {
  const cell = document.createElement('button');
  cell.type = 'button';
  cell.className = 'monitor-cell';
  cell.dataset.monitorSource = id;
  cell.dataset.monitorType = type;
  cell.dataset.monitorTrack = track ?? '';
  // HPR walk (maintainer, 2026-09-17): a Source with no capture input cannot be
  // opened — the runtime refuses it with `control.monitor_unrouted`. The rail
  // now knows, so it stops offering a tap that can only fail (V1: never offer
  // a control that cannot do anything). `undefined` means routable, so a frame
  // from anything that does not publish the flag behaves as before.
  if (routed === false) cell.dataset.unrouted = 'true';
  if (type === 'midi') cell.setAttribute('role', 'radio');
  const name = document.createElement('span');
  name.className = 'monitor-track';
  name.textContent = shortMonitorLabel(track);
  cell.append(name);
  // At this cell size the Song's sound (S2c) has no line of its own — "Grand
  // Piano" in 36px is `Gr…` — so it becomes the tooltip, which costs no width.
  // Maintainer, 2026-09-17: "Just need the instrument for hover. Not arr stuff" —
  // the tooltip is the instrument alone, never the Live track name. The
  // accessible name adds the label on the button's face so a screen reader
  // still knows which button it is on; a Source with no sound keeps no tooltip
  // and is named by that label. renderMonitorRail overrides the title when the
  // cell is locked or the Rig is unbound, because that is more urgent to say.
  if (sound) {
    cell.dataset.monitorSound = sound;
    cell.setAttribute('aria-label', `${shortMonitorLabel(track)} \u00b7 ${sound}`);
  }
  cell.addEventListener('click', () => void sendMonitorSelection(cell));
  return cell;
}

function buildMonitorRail(sources) {
  if (!elements.monitorAudio || !elements.monitorMidi) return;
  elements.monitorMidi.replaceChildren(
    ...sources.filter(({ type }) => type === 'midi').map(monitorCell),
  );
  // HP1 (maintainer, 2026-09-17): "a long multistate toggle for all on / all off. so
  // user can quickly audition everything, and quickly turn off selected
  // toggles, or just toggle one at a time." `OFF` is gone and this spans the
  // cells after the last audio Source, so both groups read as a clean 3x2. Two
  // states, read off the rail: anything open and it closes everything (the
  // MIDI selection included, which is the job OFF used to do); nothing open
  // and it opens every audio Source. renderMonitorRail writes its word.
  const all = document.createElement('button');
  all.type = 'button';
  all.className = 'monitor-cell monitor-all';
  all.dataset.monitorAction = 'all';
  all.dataset.testid = 'monitor-all';
  all.textContent = 'ALL ON';
  all.addEventListener('click', () => void sendMonitorSelection(all));
  elements.monitorAudio.replaceChildren(
    ...sources.filter(({ type }) => type === 'audio').map(monitorCell),
    all,
  );
}

function renderMonitorRail(state) {
  if (!elements.monitorRail) return;
  const monitor = view.monitor ?? { midi: null, audio: [], sources: [] };
  const sources = Array.isArray(monitor.sources) ? monitor.sources : [];
  const key = JSON.stringify(sources.map(({ id, track, type, sound, routed }) => (
    [id, track, type, sound ?? null, routed !== false]
  )));
  if (key !== renderedMonitorKey) {
    buildMonitorRail(sources);
    renderedMonitorKey = key;
  }
  // T1: until the Rig is bound there is nothing to open; the rail greys and
  // says so instead of answering a tap with a toast.
  const unbound = monitor.bound !== true;
  const disabled = performanceBusy
    || pendingControls.has('monitor')
    || !CONTROL_STATES.monitor.has(state)
    || unbound;
  const audio = new Set(Array.isArray(monitor.audio) ? monitor.audio : []);
  // What ALL says next. Mixed counts as open, so the escape hatch is always
  // one tap; a lone MIDI selection is enough to make it ALL OFF.
  const anyOpen = (monitor.midi ?? null) !== null || audio.size > 0;
  // S2f: a Source the show holds open (an authored Monitor On, a capture
  // window) is lit but locked — the overlay can add to the plan, never close
  // what it opened. Pressed/checked stays the overlay's own selection.
  const planned = new Set(sources.filter((source) => source.planned === true).map(({ id }) => id));
  // HPR walk: what ALL can actually open. A Source with no capture input is
  // refused by the runtime, so ALL must not send it and must not offer itself
  // as ALL ON when there is nothing routable to turn on.
  const openable = sources.filter((source) => source.type === 'audio' && source.routed !== false);
  elements.monitorRail.querySelectorAll('.monitor-cell').forEach((cell) => {
    const id = cell.dataset.monitorSource;
    const locked = id !== undefined && planned.has(id);
    const unrouted = cell.dataset.unrouted === 'true';
    const idle = cell.dataset.monitorAction === 'all' && !anyOpen && openable.length === 0;
    cell.disabled = disabled || locked || unrouted || idle;
    if (locked) {
      cell.dataset.locked = 'true';
      cell.title = 'Opened by the plan';
    } else if (unbound) {
      delete cell.dataset.locked;
      cell.title = 'Waiting for the Rig to bind';
    } else if (unrouted) {
      delete cell.dataset.locked;
      cell.title = 'No capture input — set one in the editor';
    } else if (idle) {
      delete cell.dataset.locked;
      cell.title = 'No Source has a capture input';
    } else {
      delete cell.dataset.locked;
      const sound = cell.dataset.monitorSound;
      if (sound) cell.title = sound;
      else cell.removeAttribute('title');
    }
    if (cell.dataset.monitorAction === 'all') {
      cell.textContent = anyOpen ? 'ALL OFF' : 'ALL ON';
    } else if (cell.dataset.monitorType === 'midi') {
      cell.setAttribute('aria-checked', String(monitor.midi === id));
    } else {
      cell.setAttribute('aria-pressed', String(audio.has(id)));
    }
  });
}

// A tap sends the whole selection the runtime should hold next: the MIDI
// column is a radio whose lit cell deselects, an audio cell toggles itself,
// and ALL sends every audio Source or nothing at all.
function sendMonitorSelection(cell) {
  const monitor = view.monitor ?? { midi: null, audio: [], sources: [] };
  const id = cell.dataset.monitorSource;
  const audio = Array.isArray(monitor.audio) ? [...monitor.audio] : [];
  const midi = monitor.midi ?? null;
  let selection;
  let label;
  if (cell.dataset.monitorAction === 'all') {
    // HP1: MIDI stays a radio — one Source at a time — so ALL ON opens every
    // audio Source and leaves the MIDI selection where it is. ALL OFF clears
    // both, so "off" means the rig is genuinely quiet.
    const sources = Array.isArray(monitor.sources) ? monitor.sources : [];
    const anyOpen = midi !== null || audio.length > 0;
    // Only the routable ones: sending a Source with no capture input made the
    // runtime refuse the whole selection (HPR walk, 2026-09-17).
    selection = anyOpen
      ? { midi: null, audio: [] }
      : {
        midi,
        audio: sources
          .filter((source) => source.type === 'audio' && source.routed !== false)
          .map((source) => source.id),
      };
    label = anyOpen ? 'off' : 'all audio Sources';
  } else if (cell.dataset.monitorType === 'midi') {
    // HP1: `OFF` was this group's `none` option. With it gone, tapping the lit
    // cell is how MIDI clears without closing an audio Source.
    selection = { midi: midi === id ? null : id, audio };
    label = cell.dataset.monitorTrack || 'Monitor';
  } else {
    selection = {
      midi,
      audio: audio.includes(id) ? audio.filter((entry) => entry !== id) : [...audio, id],
    };
    label = cell.dataset.monitorTrack || 'Monitor';
  }
  return sendControlCommand('monitor', `Monitor ${label}`, cell, selection);
}

// V1a: view.cue has two writers — the event stream through reduceHudEvent, and
// the /state snapshot through here. requestState() runs after every action and
// on reconnect, which is exactly when an operation is publishing metrics, so a
// snapshot asked for BEFORE an event can answer AFTER it and reinstate older
// news. That is how a terminal kicker ended up over "CLEARING TAKES AND
// PREPARING" (2026-09-06). The rule: a response may not overwrite state that
// changed while it was in flight.
//
// This drops only the stale fields. Suppressing snapshots during operations
// would trade a stale cue for a stale everything-else, and the snapshot exists
// because it is authoritative for everything the event stream did not send.
//
// H9: V1a applied the rule to `cue` alone, so a late snapshot could still put
// an older STOP face (performanceState, recoveryAction, Song data) over a
// newer CONTINUE while keeping the newer cue. The same count-at-request,
// compare-at-response guard now covers every key the event stream wrote.
function mergeSnapshot(snapshot, { revisionsAtRequest } = {}) {
  const candidate = snapshot?.hud ?? snapshot;
  if (!candidate || typeof candidate !== 'object') return;
  let accepted = candidate;
  if (revisionsAtRequest) {
    const overtaken = Object.keys(candidate)
      .filter((key) => (eventRevisions[key] ?? 0) !== (revisionsAtRequest[key] ?? 0));
    if (overtaken.length) {
      accepted = { ...candidate };
      for (const key of overtaken) delete accepted[key];
    }
  }
  view = mergeHudView(view, accepted);
  render();
}

function sameValue(a, b) {
  return a === b || JSON.stringify(a) === JSON.stringify(b);
}

function displayConnection(connected, label) {
  elements.connection.dataset.connected = String(connected);
  elements.connection.querySelector('strong').textContent = label;
}

function displayError(text) {
  view = {
    ...view,
    cue: { kicker: 'Error', text, tone: 'error' },
    message: { text, tone: 'error' },
  };
  render();
}

function displayControlError(text) {
  view = {
    ...view,
    message: { text, tone: 'warning' },
  };
  render();
}

function applyEvent(event) {
  if (!isHudEvent(event)) return;
  const before = view;
  view = reduceHudEvent(view, event);
  // The event stream is the newer writer by definition: it is pushed, not
  // fetched. Counting its writes, per key, is what lets an in-flight snapshot
  // know which of its fields have been overtaken.
  for (const key of new Set([...Object.keys(before), ...Object.keys(view)])) {
    if (!sameValue(before[key], view[key])) eventRevisions[key] = (eventRevisions[key] ?? 0) + 1;
  }
  if (event.type === 'setupMetric' && event.status === 'started') noteSetupPhase(event);
  // A settled performance state or a preflight verdict ends the operation; a
  // Reset fired from the editor has no local tap to close it.
  if (event.type === 'preflight' && ['passed', 'failed', 'prepared', 'not_run'].includes(event.status)) {
    endStartProgress();
  }
  if (event.type === 'state' && event.state !== 'Preflight') endStartProgress();
  render();
}

function bootstrapOptionsFromFragment() {
  const fragment = window.location.hash.slice(1);
  const parameters = new URLSearchParams(fragment);
  const token = parameters.get('token')
    ?? (TOKEN_PATTERN.test(fragment) ? fragment : null);
  const requestedTransport = parameters.get('transport');
  const transport = ['start', 'play'].includes(requestedTransport)
    ? 'start'
    : null;
  window.history.replaceState(null, '', `${window.location.pathname}${window.location.search}`);
  return {
    token: TOKEN_PATTERN.test(token ?? '') ? token : null,
    transport,
  };
}

async function requestState() {
  const revisionsAtRequest = { ...eventRevisions };
  const response = await fetch('/state', {
    method: 'POST',
    headers: authHeaders(),
    cache: 'no-store',
  });
  if (!response.ok) {
    const error = new Error(`State request failed (${response.status})`);
    error.status = response.status;
    throw error;
  }
  const payload = await response.json();
  mergeSnapshot(payload.state, { revisionsAtRequest });
  const transport = payload.state?.transport;
  clock.accept({
    beat: transport?.values?.[0],
    observedAtUnixMs: transport?.observedAtUnixMs,
  });
}

function scheduleReconnect() {
  if (reconnectTimer) return;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    reconnectDelayMs = Math.min(reconnectDelayMs * 2, 5_000);
    void connectEvents().catch(() => scheduleReconnect());
  }, reconnectDelayMs);
}

function markDisconnected(label, staleDetail) {
  displayConnection(false, label);
  setStale(true, staleDetail);
  scheduleReconnect();
}

function connectEvents() {
  const websocketUrl = new URL('/events', window.location.href);
  websocketUrl.protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  const protocols = sessionToken ? ['arranger-v1', `auth.${sessionToken}`] : ['arranger-v1'];
  socket = new WebSocket(websocketUrl, protocols);
  const connected = new Promise((resolve, reject) => {
    socket.addEventListener('open', () => {
      reconnectDelayMs = 1_000;
      lastEventAt = Date.now();
      displayConnection(true, 'Live');
      if (hasConnectedBefore) {
        // Re-sync everything missed while the stream was down, THEN clear
        // the stale overlay — never present stale state as live. The first
        // connection needs no re-sync: bootstrap just fetched state.
        void requestState()
          .then(() => setStale(false))
          .catch((error) => markDisconnected('Re-sync failed', staleDetailFor(error)));
      } else {
        hasConnectedBefore = true;
        setStale(false);
      }
      resolve();
    }, { once: true });
    socket.addEventListener('error', () => reject(new Error('HUD connection failed')), { once: true });
  });
  socket.addEventListener('message', ({ data }) => {
    lastEventAt = Date.now();
    try {
      const event = JSON.parse(String(data));
      if (event?.type === 'transportClock') clock.accept(event);
      else applyEvent(event);
    } catch {
      displayError('Invalid event from Arranger');
    }
  });
  socket.addEventListener('close', () => markDisconnected('Disconnected'));
  socket.addEventListener('error', () => markDisconnected('Connection error'));
  return connected;
}

// Watchdog: a half-open socket delivers nothing and never closes. If the
// stream has been silent, actively re-sync; if that fails, surface it.
setInterval(() => {
  if (!socket || socket.readyState !== WebSocket.OPEN || watchdogBusy) return;
  if (Date.now() - lastEventAt < 12_000) return;
  watchdogBusy = true;
  void requestState()
    .then(() => { lastEventAt = Date.now(); })
    .catch((error) => {
      try { socket.close(); } catch { /* half-open */ }
      markDisconnected('Stale stream', staleDetailFor(error));
    })
    .finally(() => { watchdogBusy = false; });
}, 3_000);

const START_TIMEOUT_MS = 90_000;
let startProgressTimer = null;
let setupProgress = null;

function setupFailureText(payload, fallback) {
  // E6 (maintainer at the rig, 2026-09-15): a Start refused by the Source Bank said
  // "Prepared Sources are missing required input, instrument, or compatible
  // track state" and nothing else — the performer was told something was
  // wrong and not what or where, while the SAME payload let the editor name
  // both. `issues` carries a name, a trackAlias and a status per entry.
  const named = refusedSourcesText(payload?.details?.issues);
  // Part B (maintainer, 2026-09-20): a performer refusal keeps its own words — those
  // were written for this surface. Anything else is ours, and "Rack chain
  // read-back did not match" in the largest text on screen, mid-set, tells a
  // performer nothing they can act on. The code, message and details still
  // reach the journal and the Max window unchanged.
  // An HTTP refusal carries its code as `error` (server.mjs httpError); an
  // event carries it as `code`. Both reach here.
  const code = payload?.code ?? payload?.error ?? null;
  const own = errorClass(code) === 'performer' ? payload?.message : internalFaultText(code);
  const message = named || own || fallback;
  const milliseconds = payload?.details?.setupMetrics?.activationMs;
  return Number.isFinite(milliseconds)
    ? `${message} · ${(milliseconds / 1000).toFixed(1)}s total setup`
    : message;
}

// P4: a setup used to publish each of its twelve phases straight into the
// largest text on screen (event-contract.js SETUP_PHASE_LABELS), several for
// well under a second and two of them word for word identical. The maintainer, watching
// a Reset on 2026-09-05: "lots of messages that appear briefly and then
// change". Those are implementation phases, not performer states.
//
// So the headline names the OPERATION and holds still for its whole duration,
// the movement drops to the secondary line, and a phase names itself only once
// it has run long enough that the performer is wondering what it is doing.
//
// This is driven by the setupMetric events, not by the local tap: a Reset
// fired from the editor reaches this HUD as events alone, which is exactly the
// case the maintainer hit.
const SLOW_PHASE_MS = 3_000;

function setupHeadline(operation) {
  if (operation === 'reset') return 'Clearing takes and preparing';
  if (operation === 'restart-song') return 'Clearing this Song and preparing';
  return 'Checking the Rig and Songs';
}

// PF6: what the operation is called on the status line. Reset is "Restart
// Set" on the HUD; the route and the runtime name stay `reset`.
function setupKicker(operation) {
  if (operation === 'reset') return 'Restarting set';
  if (operation === 'restart-song') return 'Restarting song';
  return 'Preparing';
}

function startSetupTicker() {
  if (startProgressTimer !== null) return;
  // The elapsed second is derived at render time, so this only has to ask for
  // a repaint; every write underneath it is change-checked.
  startProgressTimer = setInterval(render, 1_000);
}

function beginSetupProgress(operation, { step = 0 } = {}) {
  const startedAt = Date.now();
  setupProgress = {
    operation,
    startedAt,
    headline: setupHeadline(operation),
    label: null,
    phaseStartedAt: startedAt,
    step,
  };
  startSetupTicker();
}

/** A setupMetric arrived: adopt or advance the operation it belongs to. */
function noteSetupPhase(event) {
  // Not every setupMetric names its operation. An unlabelled phase belongs to
  // whatever is already in flight — assuming 'start' here relabelled a Reset
  // mid-operation and swapped its headline.
  const operation = ['reset', 'start'].includes(event.operation)
    ? event.operation
    : setupProgress?.operation ?? 'start';
  // A Restart Song in flight adopts the runtime's prepare phases as its own.
  if (setupProgress?.operation === 'restart-song' && event.operation !== 'reset') {
    setupProgress.step += 1;
    setupProgress.phaseStartedAt = Date.now();
    setupProgress.label = view.cue?.text ?? setupProgress.label;
    startSetupTicker();
    return;
  }
  if (!setupProgress || setupProgress.operation !== operation) {
    beginSetupProgress(operation);
  }
  setupProgress.step += 1;
  setupProgress.phaseStartedAt = Date.now();
  setupProgress.label = view.cue?.text ?? setupProgress.label;
  startSetupTicker();
}

function setupActive() {
  return Boolean(setupProgress);
}

/** Progress, not identity — until a phase is slow enough to be worth naming. */
function setupSecondary() {
  const now = Date.now();
  const seconds = Math.max(0, Math.round((now - setupProgress.startedAt) / 1000));
  const slow = setupProgress.label
    && now - setupProgress.phaseStartedAt >= SLOW_PHASE_MS;
  const lead = slow
    ? setupProgress.label
    : setupProgress.step > 0 ? `step ${setupProgress.step}` : 'starting';
  return `${lead} · ${seconds}s`;
}

function endStartProgress() {
  clearInterval(startProgressTimer);
  startProgressTimer = null;
  setupProgress = null;
  // V1: ending the operation also stops the ticker that was repainting, so
  // without this the screen keeps the last frame drawn DURING the operation
  // until some unrelated event happens to arrive. That was invisible while the
  // face ignored setupProgress — the stale paint already showed the next
  // action — and became a face frozen on RESET the moment it stopped.
  render();
}

async function runStartupTransport(action) {
  if (performanceBusy) return;
  setPerformanceBusy(true);
  beginSetupProgress('start');
  mergeSnapshot({
    performanceState: 'Preflight',
    cue: {
      kicker: 'Starting',
      text: 'Checking prepared Rig and selected Song',
      tone: 'queued',
    },
  });
  try {
    const response = await fetch('/performance', {
      method: 'POST',
      headers: authHeaders(),
      signal: AbortSignal.timeout(START_TIMEOUT_MS),
    });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) {
      throw new Error(setupFailureText(payload, 'Start is unavailable'));
    }
    await requestState();
    mergeSnapshot({ message: null });
  } catch (error) {
    await requestState().catch(() => undefined);
    displayControlError(error.name === 'TimeoutError'
      ? 'Start timed out while checking the prepared Rig — the set did NOT start'
      : error.message);
  } finally {
    endStartProgress();
    setPerformanceBusy(false);
  }
}

// A control command by name; `button` (optional) is the row control that
// sent it and carries the pending state. The action panel sends without one.
// H9: one request in flight per control, button or not — Continue is tapped on
// the big panel, and a second tap before the first answered used to send again.
// `pendingKey` narrows that to one target: each lane's mute is its own.
async function sendControlCommand(control, label, button = null, body = {}, pendingKey = control) {
  if (pendingControls.has(pendingKey)) return;
  pendingControls.add(pendingKey);
  if (button) {
    button.dataset.pending = 'true';
    button.disabled = true;
  }
  try {
    const response = await fetch('/control', {
      method: 'POST',
      headers: authHeaders({ 'content-type': 'application/json; charset=utf-8' }),
      body: JSON.stringify({ control, ...body }),
    });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(payload.message ?? `${label} is unavailable`);
    await requestState();
    mergeSnapshot({ message: null });
  } catch (error) {
    // V6: fetch rejects with a TypeError when the request never reached the
    // runtime, and the browser's own wording is not for a performer.
    displayControlError(error instanceof TypeError
      ? `${label} did not reach the Arranger device · try again`
      : error.message);
  } finally {
    pendingControls.delete(pendingKey);
    if (button) delete button.dataset.pending;
    renderControlAvailability();
  }
}

function sendControl(button) {
  return sendControlCommand(button.dataset.control, button.textContent.trim(), button);
}

const PERFORMANCE_ACTION_LABELS = {
  start: 'Start',
  toggle: 'Pause',
  // PF6 vocabulary: Reset is "Restart Set" on the HUD.
  reset: 'Restart Set',
  'next-song': 'Next Song',
  'previous-song': 'Last Song',
  'restart-song': 'Restart Song',
  listen: 'Hear take',
  'select-song': 'Song selection',
};

function sendPerformanceAction(button) {
  return performAction(button.dataset.performanceAction, button);
}

// A performance action by name; `button` (optional) is the row control that
// sent it. Start and Reset come from the action panel with no button; a
// set-list jump sends `select-song` with its index as the body.
// PF6: the action in flight, so the panel can read its verb.
let pendingAction = null;

async function performAction(action, button = null, body = undefined) {
  if (performanceBusy) return;
  setPerformanceBusy(true);
  pendingAction = action;
  if (action === 'restart-song') {
    mergeSnapshot({
      cue: {
        kicker: 'Restarting song',
        text: 'Clearing this Song and preparing',
        tone: 'queued',
      },
    });
    beginSetupProgress('restart-song');
  }
  if (action === 'start') {
    mergeSnapshot({
      cue: {
        kicker: 'Starting',
        text: 'Checking prepared Rig and selected Song',
        tone: 'queued',
      },
    });
    beginSetupProgress('start');
  }
  if (action === 'reset') {
    mergeSnapshot({
      cue: {
        kicker: 'Restarting set',
        text: 'Restarting set · clearing recorded takes',
        tone: 'queued',
      },
    });
    beginSetupProgress('reset');
  }
  if (button) button.dataset.pending = 'true';
  try {
    const routes = {
      start: '/performance',
      toggle: '/performance/toggle',
      reset: '/performance/reset',
      'next-song': '/performance/next-song',
      'previous-song': '/performance/previous-song',
      // V2: its own route. `/performance/restart` resets the whole Setlist and
      // starts it from the top; this one clears the current Song only.
      'restart-song': '/performance/restart-song',
      // E4: a toggle — the same press plays the take and stops it.
      listen: '/performance/listen',
      'select-song': '/performance/select-song',
    };
    const response = await fetch(routes[action], {
      method: 'POST',
      headers: authHeaders(body === undefined ? {} : { 'content-type': 'application/json; charset=utf-8' }),
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      ...(action === 'start' ? { signal: AbortSignal.timeout(START_TIMEOUT_MS) } : {}),
    });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) {
      throw new Error(setupFailureText(
        payload,
        `${PERFORMANCE_ACTION_LABELS[action] ?? action} is unavailable`,
      ));
    }
    await requestState();
    mergeSnapshot({ message: null });
  } catch (error) {
    // Failed lifecycle actions can change the authoritative recovery state
    // (notably initial Start -> Idle + Reset). Re-sync before presenting the
    // concise control message so the stage face and error cue cannot remain
    // stuck on their optimistic Starting state.
    await requestState().catch(() => undefined);
    displayControlError(error.name === 'TimeoutError'
      ? 'Start timed out while checking the prepared Rig — the set did NOT start'
      : error.message);
  } finally {
    pendingAction = null;
    endStartProgress();
    setPerformanceBusy(false);
    if (button) delete button.dataset.pending;
  }
}

// F12b: ONE lifecycle control — the whole stage area (top row + song layout)
// is the action panel, and it wears one of four faces by state:
//   START    Idle · Ready · Preflight      tap → Start
//   STOP     CountIn · Running · Transitioning · Paused
//                                           hold ≥ STOP_HOLD_MS → Stop (panic)
//   CONTINUE Holding                        tap → Continue; hold still stops
//   RESET    Complete · Panic               tap → Reset
// Stop is hold-to-confirm (maintainer, 2026-09-02): a brush of the screen must
// never kill a running set. The hold fills the panel from the left edge in
// record red; releasing early cancels.
const STOP_HOLD_MS = 500;
const STOP_FACE_STATES = new Set(['CountIn', 'Running', 'Transitioning', 'Paused']);
// PF6 (maintainer, 2026-09-08): the terminal face is RESTART SONG, which clears
// this Song's takes and lands Ready at its bar 1; Restart Set is a row button.
const FACE_LABELS = {
  start: 'START',
  stop: 'STOP',
  continue: 'CONTINUE',
  'restart-song': 'RESTART SONG',
  'restart-set': 'RESTART SET',
};
// PF6: while an operation runs the panel reads its verb, not the next face.
const FACE_VERBS = {
  start: 'STARTING…',
  'restart-song': 'RESTARTING…',
  'restart-set': 'RESTARTING…',
};

function actionFace(state = view.performanceState) {
  // V1: while an operation runs, the face IS that operation. The runtime
  // publishes lifecycle state throughout a Reset, so deriving the face from
  // performanceState alone flipped it to a green START beside "RESETTING ·
  // step 9 · 14s" (2026-09-06) — an action the runtime would have refused, on
  // the one control a performer reaches for under pressure.
  if (setupActive()) {
    if (setupProgress.operation === 'reset') return 'restart-set';
    if (setupProgress.operation === 'restart-song') return 'restart-song';
    return 'start';
  }
  if (performanceBusy && pendingAction === 'restart-song') return 'restart-song';
  if (performanceBusy && pendingAction === 'reset') return 'restart-set';
  // The maintainer at the rig, 2026-09-21: "pressing restart doesnt help". Takes on
  // Song 2, performer on Song 1 of 4, and the big panel offered RESTART SONG —
  // which clears the Song in hand and can never clear Song 2's.
  //
  // The cause is not this line. `reset` is the BLANKET recovery the runtime
  // attaches to any failed Start (runtime-main 2329, show.js 498/504), and
  // PF6 deliberately answers it with the cheaper Restart Song: most Start
  // failures are fixed by clearing one Song, and Restart Set is the nuclear
  // option. That choice stays. What was missing is a way for the ONE case
  // that genuinely needs the rig cleared to say so, so the runtime now names
  // `restart-set` for takes held by another Song, and only that reaches here.
  if (view.recoveryAction === 'restart-set') return 'restart-set';
  if (view.recoveryAction === 'reset') return 'restart-song';
  if (state === 'Holding') return 'continue';
  if (STOP_FACE_STATES.has(state)) return 'stop';
  if (['Complete', 'Panic'].includes(state)) return 'restart-song';
  return 'start';
}

const FACE_TONES = {
  start: 'playing',
  stop: 'recording',
  continue: 'warning',
  'restart-song': 'stopped',
  'restart-set': 'stopped',
};

// V2's rule, on the face: Restart Song needs a Song to restart.
function faceWithheld(face = actionFace()) {
  return face === 'restart-song' && !(Number(view.show?.index) > 0);
}

// S4e (maintainer, 2026-09-14: "fit it on the face"): the face never clips. A
// centred word wider than the overflow-hidden tile lost both edges (`TARTING`
// at the TR walk). Two-word faces set on two lines (CSS, `data-words`), then
// the face's size steps down by measurement until it fits the tile's content
// box, never below FACE_MIN_PX. Re-measured when the text or the tile's size
// changes, and not otherwise.
const FACE_MIN_PX = 18;
let fittedFace = '';

function fitActionFace(force = false) {
  const face = elements.actionFace;
  const panel = elements.cue;
  if (!face || !panel) return;
  const key = `${face.textContent}|${panel.dataset.face}|${panel.clientWidth}x${panel.clientHeight}`;
  if (!force && key === fittedFace) return;
  fittedFace = key;
  face.style.fontSize = '';
  const style = getComputedStyle(panel);
  const width = panel.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
  const height = panel.clientHeight - parseFloat(style.paddingTop) - parseFloat(style.paddingBottom);
  if (!(width > 0 && height > 0)) return;
  let size = parseFloat(getComputedStyle(face).fontSize);
  for (let step = 0; step < 16 && size > FACE_MIN_PX; step += 1) {
    const over = Math.max(face.scrollWidth / width, face.offsetWidth / width, face.offsetHeight / height);
    if (over <= 1) break;
    size = Math.max(FACE_MIN_PX, Math.floor(size / Math.max(over, 1.02)));
    face.style.fontSize = `${size}px`;
  }
}

function renderActionFace() {
  const face = actionFace();
  const busy = setupActive() || (performanceBusy && Boolean(pendingAction));
  if (elements.actionFace) {
    const text = busy ? FACE_VERBS[face] ?? FACE_LABELS[face] : FACE_LABELS[face];
    if (elements.actionFace.textContent !== text) elements.actionFace.textContent = text;
    setDataIfChanged(elements.actionFace, 'words', text.includes(' ') ? '2' : undefined);
  }
  if (elements.cue) {
    elements.cue.dataset.face = face;
    elements.cue.setAttribute('aria-label', FACE_LABELS[face]);
    elements.cue.setAttribute('aria-disabled', String(performanceBusy || faceWithheld(face)));
    setTone(elements.cue, FACE_TONES[face]);
  }
  fitActionFace();
}

// F12d: ONE status area. The primary line, in priority order: an error;
// "Tap to continue" while Holding; "Tap to reset" when Complete / Stopped;
// "Recording · <lane> · <loop> · bar n of N" during a capture; "Recording
// in 4 · 3 · 2 · 1 · <lane>" through the capture lead-in bar; the plan's
// authored cue text; otherwise the current part and bar. The secondary
// line is what comes next: the next part, or the song's follow action.
// Names only — never a song, part, or action id.
const FOLLOW_LABELS = {
  wait: 'Wait for Continue',
  auto: 'Auto-next',
  autoAfterPart: 'Auto-next after part',
};
const CUE_KICKERS = new Set(['Now', 'Up next', 'Count in', 'Transition']);

function recordingRowMarker(pos, row) {
  if (!pos || !row) return null;
  return (pos.map.markers ?? []).find((marker) => (
    CAPTURE_MARKER_KINDS.has(marker.kind)
    && (marker.loop === row.label || marker.source === row.source || marker.source === row.label)
    && pos.bar >= marker.songBar
    && pos.bar < marker.songBar + (Number.isInteger(marker.durationBars) ? marker.durationBars : 1)
  )) ?? null;
}

// Maintainer, 2026-09-20: the status cell is a PREPARE cell. It answers one
// question — is there something I have to be ready for — and stays quiet
// otherwise. Where you are in the Song is the timeline's and the beat
// square's job; what the next tap is, is the action face's. So "Playing ·
// Chorus · bar 3 of 8", "Press Start for X", "Holding · Tap to continue" and
// "Complete · Tap to reset" all left this cell: every one of them was a
// second copy of something already on the screen, in the biggest panel.
//
// What is left is three lines:
//   the CUE you wrote, at the top, in its own colour and never dimmed;
//   the ACTION below it — the name of the track, and nothing else;
//   a small detail line.
// The action carries the urgency in colour and fill: dim while a record is
// still bars away, light red filling to full across its lead-in, then solid
// red flashing while the take runs. Monitoring is blue.
//
// An authored CUE block reaches the view as kicker `Now` with tone `queued`;
// the synthesized "an action just went live" cue is also kicker `Now` but
// always carries that action's own tone (recording/playing/monitoring/
// stopped), never `queued`. That pair is what tells the two apart here.
const DEFAULT_LEAD_BARS = 2;

function authoredCueText() {
  const cue = view.cue;
  if (!cue || cue.kicker !== 'Now' || cue.tone !== 'queued') return null;
  const text = safeText(cue.text, '');
  return text || null;
}

// How many bars of run-up the fill spans. The authored warning bars while a
// warning is standing, else a sensible default — this drives a ramp on the
// screen, not a decision, so a Song whose warning never arrived still ramps.
function leadBars() {
  const cue = view.cue;
  const authored = cue?.kicker === 'Up next' ? cue.barsUntil : undefined;
  return Number.isInteger(authored) && authored > 0 ? authored : DEFAULT_LEAD_BARS;
}

function markerName(marker) {
  return marker?.sourceName ?? marker?.source ?? marker?.loop ?? marker?.label ?? null;
}

// A take that is running. The capture's OWN event (its target beat and bars)
// is the truth for "bar n of N" and the song map's marker is the fallback —
// they disagree where a Song was edited after the capture was queued.
function recordingAction(pos, marker = null) {
  const row = (view.now ?? []).find((candidate) => candidate.tone === 'recording');
  const owned = marker ?? recordingRowMarker(pos, row);
  const name = markerName(owned) ?? row?.source ?? row?.label ?? 'take';
  let bars = '';
  if (pos && Number.isInteger(row?.durationBars) && Number.isFinite(row?.targetBeat)) {
    const bar = Math.floor((pos.beat - row.targetBeat) / pos.map.barBeats) + 1;
    bars = ` · bar ${Math.min(Math.max(bar, 1), row.durationBars)} of ${row.durationBars}`;
  } else if (pos && owned && Number.isInteger(owned.durationBars)) {
    const bar = Math.floor((pos.absBarFloat + 1) - owned.songBar) + 1;
    bars = ` · bar ${Math.min(Math.max(bar, 1), owned.durationBars)} of ${owned.durationBars}`;
  }
  const verb = row?.kind === 'overdubLoop' || owned?.kind === 'overdubLoop' ? 'Overdubbing' : 'Recording';
  return { tone: 'recording', name, detail: `${verb}${bars}`, fill: 1, flash: true };
}

// The one thing the performer has to prepare for, from the song map and the
// interpolated clock — so it ramps smoothly between runtime frames and does
// not depend on a warning event having arrived.
function prepareAction({ pos, recording, countdown }) {
  const monitoring = (view.now ?? []).find((row) => row.tone === 'monitoring');
  if (!pos) {
    if (recording) return recordingAction(null);
    return monitoring
      ? { tone: 'monitoring', name: monitoring.source ?? monitoring.label, detail: 'Monitoring' }
      : null;
  }
  const markers = pos.map.markers ?? [];
  const songBar = pos.absBarFloat + 1;
  const span = (marker) => marker.songBar + (Number.isInteger(marker.durationBars) ? marker.durationBars : 1);
  const running = markers.find((marker) => (
    CAPTURE_MARKER_KINDS.has(marker.kind) && songBar >= marker.songBar && songBar < span(marker)
  ));
  // The engine's own rows are the truth for "a take is running"; the map only
  // says where the capture windows are. A window still open with nothing
  // recording in it is a capture that ENDED early — `captureComplete` —  and
  // the cell has nothing to prepare you for until the window closes.
  if (running) return recording ? recordingAction(pos, running) : null;
  if (recording) return recordingAction(pos, null);
  const upcoming = markers.find((marker) => CAPTURE_MARKER_KINDS.has(marker.kind) && marker.songBar > songBar);
  if (upcoming) {
    const until = upcoming.songBar - songBar;
    const lead = leadBars();
    if (until <= lead) {
      // Inside the last bar the beat-locked numeral is the detail; before
      // that, the fill is the whole message and the words just name it.
      const detail = countdown?.tone === 'rec'
        ? `Recording in ${countdown.value}`
        : 'Ready to record';
      return {
        tone: 'imminent',
        name: markerName(upcoming) ?? 'take',
        detail,
        fill: Math.max(0, Math.min(1, 1 - (until / lead))),
      };
    }
    if (monitoring) {
      return { tone: 'monitoring', name: monitoring.source ?? monitoring.label, detail: 'Monitoring' };
    }
    const whole = Math.ceil(until);
    return {
      tone: 'stopped',
      name: markerName(upcoming) ?? 'take',
      detail: `Record in ${whole} bar${whole === 1 ? '' : 's'}`,
      dim: true,
    };
  }
  if (monitoring) {
    return { tone: 'monitoring', name: monitoring.source ?? monitoring.label, detail: 'Monitoring' };
  }
  return null;
}

function deriveStatus({ pos, recording, countdown }) {
  const state = view.performanceState;
  const cue = view.cue ?? EMPTY_VIEW.cue;
  const cueText = authoredCueText();
  const quiet = { kicker: '\u00a0', primary: '', tone: 'stopped', cue: cueText };
  // A rig being prepared is the one "wait, do not play" the cell still owns:
  // nothing else on the screen says the Rig is not ready yet.
  if (setupActive()) {
    return {
      kicker: safeText(cue.kicker, setupKicker(setupProgress.operation)),
      primary: setupProgress.headline,
      tone: 'queued',
    };
  }
  // F8b: a Stop is a normal end, not a fault. It reaches the view as an
  // `error`-toned cue, so it has to be caught BEFORE the error branch or the
  // performer reads "Error" for something they just did on purpose. There is
  // nothing to prepare for once the Set has stopped or finished, and the
  // action face already says RESTART SONG in the biggest letters on screen —
  // so the cell simply goes quiet.
  if (state === 'Panic' || state === 'Complete') return quiet;
  // A fault is never quiet, whatever the cell is otherwise for.
  if (cue.tone === 'error') {
    return { kicker: 'Error', primary: safeText(cue.text, 'Error'), tone: 'error' };
  }
  // The count-in IS preparation, and its numeral lives here when the clock
  // gives us one (PF6); the words alone when it does not.
  if (state === 'CountIn') {
    const text = safeText(cue.text, 'Starting');
    return {
      kicker: 'Count in',
      primary: countdown ? `${countdown.value} · ${text}` : text,
      tone: 'imminent',
      cue: cueText,
    };
  }
  // A song transition is a wait: the next Song is being built and nothing the
  // performer does lands until it is. Nothing else on screen says so.
  if (state === 'Transitioning' && cue.kicker === 'Transition') {
    return { kicker: 'Transition', primary: safeText(cue.text, 'Preparing'), tone: 'queued', cue: cueText };
  }
  const action = prepareAction({ pos, recording, countdown });
  if (!action) return quiet;
  return {
    kicker: action.detail,
    primary: String(action.name ?? ''),
    tone: action.tone,
    fill: action.fill,
    flash: action.flash,
    dim: action.dim,
    cue: cueText,
  };
}

// The active set's rows and where we are in them (F12h).
function activeSetSongs() {
  const setList = view.setList;
  const active = setList?.sets?.find(({ id }) => id === setList.activeSetId) ?? null;
  return active?.songs ?? [];
}

function currentSetIndex(songs) {
  const byId = songs.findIndex(({ id }) => id && id === view.show?.songId);
  if (byId >= 0) return byId;
  const index = Number(view.show?.index);
  return index > 0 && index <= songs.length ? index - 1 : -1;
}

function deriveSecondary() {
  if (setupActive()) return setupSecondary();
  const state = view.performanceState;
  if (!(POSITIONED_STATES.has(state) || state === 'Holding')) return '\u00a0';
  if (view.part?.nextName) {
    return `Next: ${view.part.nextName}${view.part.nextBars ? ` · ${view.part.nextBars} bars` : ''}`;
  }
  const songs = activeSetSongs();
  const current = currentSetIndex(songs);
  const nextSong = current >= 0 ? songs[current + 1] ?? null : null;
  const index = Number(view.show?.index);
  const total = Number(view.show?.total);
  const target = nextSong
    ? nextSong.name
    : index > 0 && total > 0
      ? (index < total ? `Song ${index + 1} of ${total}` : 'End of set')
      : 'Song end';
  const followMode = (current >= 0 ? songs[current]?.follow : null) ?? view.songMap?.follow;
  const follow = FOLLOW_LABELS[followMode] ?? null;
  return follow ? `Next: ${target} · ${follow}` : `Next: ${target}`;
}

const FOLLOW_BADGES = { wait: 'Wait', auto: 'Auto', autoAfterPart: 'Auto after part' };

// HP5 (maintainer, 2026-09-17): the follow badges left the set-list cards, and the
// CURRENT Song's rides under the count above the beat square — "1 of 8 over
// HOLD". It is the one thing about what happens next that a performer needs
// mid-song, and it is the Song's own follow where the set knows it, else the
// compiled map's (`deriveSongMap` carries `follow`), so a Song played outside
// a set still says what it will do.
function renderShowFollow() {
  if (!elements.showFollow) return;
  const songs = activeSetSongs();
  const current = currentSetIndex(songs);
  const mode = (current >= 0 ? songs[current]?.follow : null) ?? view.songMap?.follow ?? null;
  setTextIfChanged(elements.showFollow, FOLLOW_BADGES[mode] ?? '');
}
const JUMP_STATES = new Set(['Idle', 'Ready', 'Complete', 'Panic', 'Preflight']);
let renderedSetListKey = null;

// A jump while the set moves stops the performance first, so it takes the
// same hold as Stop; when idle a tap goes at once.
function jumpAvailable() {
  return !performanceBusy && (STOP_FACE_STATES.has(view.performanceState) || view.performanceState === 'Holding');
}

function jumpToSong(index) {
  void performAction('select-song', null, { index });
}

function renderSetList() {
  if (!elements.setListRows) return;
  const songs = activeSetSongs();
  const current = currentSetIndex(songs);
  const setList = view.setList;
  const active = setList?.sets?.find(({ id }) => id === setList.activeSetId) ?? null;
  const key = JSON.stringify([active?.name ?? null, songs, current]);
  if (key === renderedSetListKey) return;
  renderedSetListKey = key;
  elements.setList.hidden = songs.length === 0;
  setTextIfChanged(elements.setListName, active?.name ?? '');
  elements.setListRows.replaceChildren(...songs.map((song, index) => {
    const row = document.createElement('li');
    row.className = 'set-row';
    row.dataset.index = String(index);
    row.dataset.songId = song.id ?? '';
    row.dataset.testid = `set-row-${index}`;
    row.dataset.current = String(index === current);
    row.dataset.next = String(current >= 0 && index === current + 1);
    row.dataset.follow = song.follow ?? '';
    row.setAttribute('role', 'button');
    row.tabIndex = 0;
    const number = document.createElement('span');
    number.className = 'set-row-index';
    number.textContent = String(index + 1);
    const name = document.createElement('span');
    name.className = 'set-row-name';
    name.textContent = safeText(song.name, 'Song');
    // HP5 (maintainer, 2026-09-17): "single line of text ... hover for full name.
    // remove bpm and auto etc". A card is one line, and at eight or more to a
    // row a long name truncates, so the full one is the tooltip. The BPM is
    // already in the beat square and the follow action moved to the header.
    row.title = safeText(song.name, 'Song');
    row.append(number, name);
    return row;
  }));
  // "add to right until 8 then create second row, then start reducing to fit
  // on two rows" — eight is the widest a card gets, and past sixteen songs the
  // cards narrow instead of spilling onto a third row.
  elements.setListRows.style.setProperty(
    '--set-columns',
    String(Math.max(8, Math.ceil(songs.length / 2))),
  );
}

function rowTarget(row) {
  return {
    element: row,
    available: jumpAvailable,
    fire: () => jumpToSong(Number(row.dataset.index)),
  };
}

function wireSetList() {
  const rows = elements.setListRows;
  if (!rows) return;
  rows.addEventListener('click', (event) => {
    const row = event.target.closest('.set-row');
    if (!row) return;
    if (holdFired) {
      holdFired = false;
      return;
    }
    if (performanceBusy) return;
    // Moving: the tap does nothing — only the hold jumps.
    if (jumpAvailable()) return;
    if (JUMP_STATES.has(view.performanceState)) jumpToSong(Number(row.dataset.index));
  });
  rows.addEventListener('pointerdown', (event) => {
    const row = event.target.closest('.set-row');
    if (!row || event.button > 0) return;
    holdFired = false;
    beginHold(rowTarget(row));
  });
  for (const type of ['pointerup', 'pointercancel', 'pointerleave']) {
    rows.addEventListener(type, () => endHold());
  }
  rows.addEventListener('keydown', (event) => {
    const row = event.target.closest('.set-row');
    if (!row || (event.key !== 'Enter' && event.key !== ' ')) return;
    event.preventDefault();
    if (event.repeat) return;
    if (event.key === ' ' && jumpAvailable()) {
      beginHold(rowTarget(row));
      return;
    }
    if (JUMP_STATES.has(view.performanceState)) jumpToSong(Number(row.dataset.index));
  });
  rows.addEventListener('keyup', (event) => {
    if (event.key === ' ') endHold();
  });
}

function setTextIfChanged(element, text) {
  if (element && element.textContent !== text) element.textContent = text;
}

// P4: every write below is a style invalidation whether or not the value
// changed, and renderPulse runs on every animation frame. Measured on the
// laptop 2026-09-05, an idle HUD produced 630 DOM mutations in 750ms and held
// a browser process near a full core. Write only on change.
function setDataIfChanged(element, key, value) {
  if (!element) return;
  if (value === undefined) {
    if (element.dataset[key] !== undefined) delete element.dataset[key];
    return;
  }
  if (element.dataset[key] !== value) element.dataset[key] = value;
}

function setClassIfChanged(element, name, present) {
  if (element && element.classList.contains(name) !== present) {
    element.classList.toggle(name, present);
  }
}

function setStyleIfChanged(element, property, value) {
  if (!element) return;
  if (element.style.getPropertyValue(property) !== value) {
    element.style.setProperty(property, value);
  }
}

function setHiddenIfChanged(element, hidden) {
  if (element && element.hidden !== hidden) element.hidden = hidden;
}

function renderStatus(inputs) {
  if (!elements.status) return;
  const status = deriveStatus(inputs);
  // Maintainer, 2026-09-20: the CUE you wrote sits above the action, in its own
  // colour, and never dims with it — it is the one line on this cell that is
  // a sentence addressed to the performer.
  const cueText = status.cue ?? '';
  setTextIfChanged(elements.statusCue, cueText);
  setHiddenIfChanged(elements.statusCue, !cueText);
  setTextIfChanged(elements.statusKicker, status.kicker);
  setTextIfChanged(elements.statusPrimary, status.primary);
  setTextIfChanged(elements.statusSecondary, deriveSecondary());
  if (elements.status.dataset.tone !== tone(status.tone)) setTone(elements.status, status.tone);
  // The run-up fill, the flash while a take runs, and the dim a record that is
  // still bars away wears. Written every frame, change-checked like the rest.
  setStyleIfChanged(
    elements.status,
    '--prepare-fill',
    Number.isFinite(status.fill) ? String(Math.max(0, Math.min(1, status.fill))) : '0',
  );
  setDataIfChanged(elements.status, 'flash', status.flash ? 'true' : undefined);
  setDataIfChanged(elements.status, 'dim', status.dim ? 'true' : undefined);
  // The authored cue the status derives from, for replay tooling.
  const authored = String(view.cue?.text ?? '');
  if (elements.status.dataset.cue !== authored) elements.status.dataset.cue = authored;
}

let holdTimer = null;
let holdFrame = null;
let holdStartedAt = 0;
let holdFired = false;
// The element filling and what fires when the hold completes. The action
// panel's hold stops; a set-list row's hold jumps to that song (F12h).
let holdTarget = null;

function setHoldProgress(element, progress) {
  if (!element) return;
  if (progress > 0) element.style.setProperty('--hold-progress', String(progress));
  else element.style.removeProperty('--hold-progress');
}

// HP2's rule reaches the stage: Restart Set clears every recorded take, so on
// the big panel it takes the same 500 ms hold the glyph does, and a tap sends
// nothing. Restart SONG stays a tap — it clears one Song and stays on it.
const HOLD_FACES = ['stop', 'continue', 'restart-set'];

function holdAvailable() {
  return !performanceBusy && HOLD_FACES.includes(actionFace());
}

// The hold acts by face, as the tap does: Stop panics, Restart Set resets.
function fireStageHold() {
  if (actionFace() === 'restart-set') {
    void performAction('reset');
    return;
  }
  fireStop();
}

function beginHold(target = { element: elements.cue, fire: fireStageHold, available: holdAvailable }) {
  if (holdTimer || !target.element || !target.available()) return;
  holdFired = false;
  holdTarget = target;
  holdStartedAt = performance.now();
  target.element.dataset.holding = 'true';
  const tick = () => {
    const progress = Math.min(1, (performance.now() - holdStartedAt) / STOP_HOLD_MS);
    setHoldProgress(target.element, progress);
    holdFrame = progress < 1 ? requestAnimationFrame(tick) : null;
  };
  holdFrame = requestAnimationFrame(tick);
  holdTimer = setTimeout(fireHold, STOP_HOLD_MS);
}

function clearHold() {
  clearTimeout(holdTimer);
  holdTimer = null;
  if (holdFrame) cancelAnimationFrame(holdFrame);
  holdFrame = null;
  const element = holdTarget?.element;
  setHoldProgress(element, 0);
  if (element) delete element.dataset.holding;
}

// Release before the timer: nothing was sent, the fill drains.
function endHold() {
  if (!holdTimer) return;
  clearHold();
}

function fireHold() {
  const target = holdTarget;
  clearHold();
  if (!target || !target.available()) return;
  holdFired = true;
  const element = target.element;
  element.dataset.fired = 'true';
  setTimeout(() => { delete element.dataset.fired; }, 320);
  target.fire();
}

function fireStop() {
  void sendControlCommand('panic', 'Stop');
}

// HP2 (maintainer, 2026-09-17): Restart Set clears every recorded take. As the words
// "Restart Set" it argued for itself; as a glyph it cannot, so it takes the
// same 500 ms hold as Stop and as a set-list jump — press, the button fills,
// it fires at 500 ms, and a release before that sends nothing. The maintainer chose this
// over a confirming toast, which would only have spoken after the fact.
const holdButtonTarget = (button) => ({
  element: button,
  fire: () => void sendPerformanceAction(button),
  available: () => !button.disabled,
});

function wireHoldButton(button) {
  // A tap never acts. `holdFired` is cleared here so a completed hold's own
  // native click cannot act a second time.
  button.addEventListener('click', () => { holdFired = false; });
  button.addEventListener('pointerdown', (event) => {
    if (event.button > 0) return;
    holdFired = false;
    beginHold(holdButtonTarget(button));
  });
  for (const type of ['pointerup', 'pointercancel', 'pointerleave']) {
    button.addEventListener(type, () => endHold());
  }
  button.addEventListener('keydown', (event) => {
    if (event.key !== 'Enter' && event.key !== ' ') return;
    event.preventDefault();
    if (event.repeat) return;
    beginHold(holdButtonTarget(button));
  });
  button.addEventListener('keyup', (event) => {
    if (event.key === 'Enter' || event.key === ' ') endHold();
  });
}

let stagePressedTimer = null;
// A fast tap still gets a visible press: hold the pressed state for at least
// STAGE_PRESS_MIN_MS after pointer-down before releasing it.
const STAGE_PRESS_MIN_MS = 120;
let stagePressedAt = 0;
function setStagePressed(pressed) {
  const cue = elements.cue;
  if (!cue) return;
  if (pressed) {
    clearTimeout(stagePressedTimer);
    stagePressedAt = Date.now();
    cue.dataset.pressed = 'true';
    return;
  }
  const remaining = STAGE_PRESS_MIN_MS - (Date.now() - stagePressedAt);
  clearTimeout(stagePressedTimer);
  stagePressedTimer = setTimeout(() => { delete cue.dataset.pressed; }, Math.max(0, remaining));
}

// A tap (click, or Enter / Space released before the hold) acts by face.
// The STOP and RESTART SET faces never act on a tap — only the hold fires
// them, because both throw away work.
function stageTap() {
  if (holdFired) {
    holdFired = false;
    return;
  }
  if (performanceBusy) return;
  const face = actionFace();
  if (faceWithheld(face)) return;
  if (face === 'continue') {
    void sendCueTapContinue();
  } else if (face === 'restart-song') {
    void performAction('restart-song');
  } else if (face === 'start') {
    // F12a: Ready always taps to Start; Reset cleared the rig itself.
    void performAction('start');
  }
}

// C11 F5: the main display itself is the Continue tap target while the
// show holds — a slap on the big panel beats hunting a small button.
// H9: through the shared control handler, which catches and holds one in
// flight; its own fetch had neither.
function sendCueTapContinue() {
  if (view.performanceState !== 'Holding') return undefined;
  return sendControlCommand('continue', 'Continue');
}

// F8a: continuous beat-locked rendering — visual metronome, big countdown,
// part fill, playhead, caption, and up-next all follow the interpolated
// clock between runtime frames.
const POSITIONED_STATES = new Set(['CountIn', 'Running', 'Paused', 'Holding', 'Transitioning']);

// Everything the beat-locked renderers derive from the interpolated clock:
// position, the capture state, the lead-in flag, and the countdown numeral.
function pulseInputs() {
  const state = view.performanceState;
  const pos = songPosition();
  const running = state === 'CountIn' || state === 'Running';
  const recording = state === 'Running'
    && (view.now ?? []).some((row) => row.tone === 'recording');

  let countdown = null;
  let leadIn = false;
  if (pos) {
    const denBeat = denominatorBeat(pos.map);
    if (state === 'CountIn') {
      const remaining = (view.part.startBeat - pos.beat) / denBeat;
      if (remaining > 0.001) countdown = { value: Math.ceil(remaining - 0.001), tone: 'countin' };
    } else if (state === 'Running' && !recording && pos.bar >= 1) {
      const marker = nextRecordMarker(pos.map, pos.bar);
      if (marker && marker.songBar === pos.bar + 1) {
        leadIn = true;
        const remaining = (((marker.songBar - 1) - pos.absBarFloat) * pos.map.barBeats) / denBeat;
        if (remaining > 0.001) countdown = { value: Math.ceil(remaining - 0.001), tone: 'rec' };
      }
    }
  }
  return { state, pos, running, recording, countdown, leadIn };
}

// P4: the pulse loop runs only while something is actually moving. Everything
// else renders once, when the view changes, and then stops scheduling frames.
// render() calls schedulePulse(), so any state change still repaints.
let pulseFrame = null;

function pulseIsAnimating() {
  // Any positioned state, not just a moving one: the transport clock is fed
  // samples outside the event path and extrapolates between them, so a paused
  // or holding HUD still has to pick up a late sample. Every write underneath
  // is change-checked, so a frame that finds nothing new costs no DOM work.
  // A setup in flight also animates: its elapsed counter ticks once a second.
  return POSITIONED_STATES.has(view.performanceState) || setupActive();
}

function schedulePulse() {
  if (pulseFrame !== null) return;
  pulseFrame = requestAnimationFrame(() => {
    pulseFrame = null;
    renderPulse();
  });
}

function renderPulse() {
  const clockState = clock.diagnostics();
  setDataIfChanged(
    elements.hud,
    'clockBeat',
    Number.isFinite(clockState.beat) ? String(clockState.beat) : undefined,
  );
  setDataIfChanged(
    elements.hud,
    'clockAgeMs',
    Number.isFinite(clockState.receiptAgeMs) ? String(clockState.receiptAgeMs) : '',
  );
  setDataIfChanged(elements.hud, 'clockResidual', String(clockState.residualBeats));
  const inputs = pulseInputs();
  const { state, pos, running, recording, countdown, leadIn } = inputs;
  renderStatus(inputs);

  const mode = recording
    ? 'rec'
    : state === 'CountIn' || leadIn
      ? 'ready'
      : state === 'Running' ? 'play' : 'off';
  setDataIfChanged(elements.beatCell, 'mode', mode);

  let lampOn = false;
  let beatIndex = null;
  if (pos && POSITIONED_STATES.has(state)) {
    const denBeat = denominatorBeat(pos.map);
    const barBeats = pos.map.barBeats;
    const phase = (((pos.beat - view.part.startBeat) % barBeats) + barBeats) % barBeats;
    beatIndex = Math.floor(phase / denBeat) + 1;
    lampOn = running && (phase / denBeat) % 1 < 0.45;
  }
  // F12c: the whole square flashes; the class flip is the attack, the CSS
  // transition out is the decay. S4d (maintainer, 2026-09-14): the beat within the
  // bar is the big numeral, and beat 1 holds its own colour for the whole beat
  // (`beat-one`), so the downbeat reads from across the room between flashes.
  setClassIfChanged(elements.beatCell, 'on', lampOn);
  setClassIfChanged(elements.beatCell, 'downbeat', lampOn && beatIndex === 1);
  setClassIfChanged(elements.beatCell, 'beat-one', running && beatIndex === 1);
  setTextIfChanged(elements.beatCount, beatIndex === null ? '—' : String(beatIndex));
  setDataIfChanged(elements.beatCount, 'empty', beatIndex === null ? 'true' : undefined);
  // PF6's bar fraction stays, small, beneath the beat.
  const partBars = Number.isInteger(view.part?.bars) ? String(view.part.bars) : '—';
  const partBar = pos && POSITIONED_STATES.has(state) && pos.bar >= 1
    ? Math.min(Math.max(pos.bar - pos.part.startBar + 1, 1), pos.part.bars ?? Infinity)
    : Number.isInteger(view.part?.bar) && view.part.bar > 0 ? view.part.bar : null;
  setTextIfChanged(elements.barCount, `${partBar ?? '—'}/${partBars}`);

  const positioned = Boolean(pos) && POSITIONED_STATES.has(state);
  if (playheadElement) {
    setHiddenIfChanged(playheadElement, !positioned);
    if (positioned) {
      const frac = Math.min(1, Math.max(0, pos.absBarFloat / pos.map.totalBars));
      setStyleIfChanged(
        playheadElement,
        'left',
        `calc(var(--lane-label-w) + (100% - var(--lane-label-w)) * ${frac})`,
      );
    }
  }

  let caption = ' ';
  if (['Complete', 'Panic'].includes(state)) {
    // F8b: the standard reset path lives in the HUD — the tap cycle walks it.
    caption = 'One control cycles: Stop → Reset → Start';
  } else if (positioned && pos.bar >= 1 && pos.bar <= pos.map.totalBars) {
    const record = nextRecordMarker(pos.map, pos.bar);
    const asset = nextAssetMarker(pos.map, pos.bar);
    const recordIn = record ? record.songBar - pos.bar : null;
    const hint = leadIn
      ? '● record next bar'
      : recording
        ? '● recording'
        : record
          ? `● record in ${recordIn} bar${recordIn === 1 ? '' : 's'}`
          : asset
            ? `◆ ${asset.label ?? asset.asset}${asset.songBar === pos.bar ? '' : ' ahead'}`
            : '—';
    caption = `bar ${pos.bar} of ${pos.map.totalBars} · ${hint}`;
  }
  setTextIfChanged(elements.layoutCaption, caption);

  if (pulseIsAnimating()) schedulePulse();
}
schedulePulse();

async function bootstrap() {
  render();
  wireSetList();
  // F8b: the whole stage area — top row and song layout — is the ONE
  // lifecycle control; the small buttons stay as the explicit path.
  for (const surface of document.querySelectorAll('.top-row, [data-testid="song-layout"]')) {
    surface.addEventListener('click', (event) => {
      if (event.target.closest('button')) return;
      stageTap();
    });
    // The stage is a button, so it must feel like one: press feedback on the
    // action panel from pointer-down, released on up/cancel. Text selection
    // and tap-highlight are off in CSS (user-select: none).
    surface.addEventListener('pointerdown', (event) => {
      if (event.target.closest('button') || event.button > 0) return;
      holdFired = false;
      setStagePressed(true);
      beginHold();
    });
    for (const type of ['pointerup', 'pointercancel', 'pointerleave']) {
      surface.addEventListener(type, () => {
        setStagePressed(false);
        endHold();
      });
    }
  }
  // S4e: the face re-fits when its tile changes size, and once the web font
  // has loaded (a fallback font measures differently).
  if (elements.cue && typeof ResizeObserver === 'function') {
    new ResizeObserver(() => fitActionFace()).observe(elements.cue);
  }
  document.fonts?.ready?.then(() => fitActionFace(true));
  // Keyboard: Enter taps. Space held on a STOP / CONTINUE face is the hold;
  // on the other faces Space taps on release, like a native button.
  elements.cue?.addEventListener('keydown', (event) => {
    if (event.key !== 'Enter' && event.key !== ' ') return;
    event.preventDefault();
    if (event.repeat) return;
    setStagePressed(true);
    if (event.key === 'Enter') {
      stageTap();
      return;
    }
    if (holdAvailable()) beginHold();
  });
  elements.cue?.addEventListener('keyup', (event) => {
    setStagePressed(false);
    if (event.key !== ' ') return;
    if (holdTimer) {
      endHold();
      if (actionFace() === 'continue') stageTap();
      return;
    }
    if (!holdFired && !HOLD_FACES.includes(actionFace())) stageTap();
    holdFired = false;
  });
  const options = bootstrapOptionsFromFragment();
  sessionToken = options.token;
  startupTransportAction = options.transport;
  if (!sessionToken) {
    // A reload has no fragment token; the HttpOnly session cookie set on the
    // first authorized request re-accepts the session.
    try {
      await requestState();
    } catch (error) {
      // F7c: a 401 here means the runtime restarted and the cookie died with
      // the succession window — only a new one-time link can fix that.
      if (error?.status === 401) {
        displayConnection(false, 'Authorization required');
        displayError('Open the one-time Arranger HUD link');
        setStale(true, STALE_DETAIL_SESSION_REPLACED);
        return;
      }
      // Anything else (server not up yet, transient network failure) is
      // reconnectable: fall through and let the event stream's retry loop
      // recover — and make the first successful open re-sync, since this
      // bootstrap fetched nothing.
      hasConnectedBefore = true;
      setStale(true);
    }
  }
  document.querySelectorAll('[data-control]').forEach((button) => {
    button.addEventListener('click', () => void sendControl(button));
  });
  document.querySelectorAll('[data-performance-action]').forEach((button) => {
    // HP2: a `data-hold` button is destructive and never acts on a tap.
    if (button.dataset.hold === 'true') {
      wireHoldButton(button);
      return;
    }
    button.addEventListener('click', () => void sendPerformanceAction(button));
  });
  document.querySelector('[data-navigation="editor"]')?.addEventListener('click', () => {
    window.location.assign(sessionToken ? `/editor/#token=${sessionToken}` : '/editor/');
  });
  try {
    await requestState();
    await connectEvents();
    if (startupTransportAction) await runStartupTransport(startupTransportAction);
  } catch (error) {
    displayConnection(false, 'Connection error');
    displayError(error.message);
  }
}

void bootstrap();
