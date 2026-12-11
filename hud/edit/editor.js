import { uniqueLogicalAlias as chooseUniqueLogicalAlias } from './logical-alias.js';
import { openAssetBrowser } from './asset-browser.js';
import { CAPTURE_ACTIONS, defaultWarningBars } from './types.js';
import { captureCycleGeometry, snapToCycles } from './song-geometry.js';
import { clickWindows } from './click-windows.js';
import {
  BLOCKS,
  acceptsChip,
  blockLabel,
  chipDuration,
  paletteChips,
  paramLabel,
  paletteRows,
  playLoopDefault,
  recordedLoopsBefore,
} from './blocks.js';
import {
  beginChipDrag,
  createGhost,
  focusNeighbourChip,
  placeGhost,
  renderPalette,
} from './palette.js';
import {
  MASTER_KEY,
  MASTER_TARGET_CHOICES,
  automationOwner,
  automationValues,
  defaultTarget,
  groupOpen,
  marginCells,
  rowForDrop,
  setAllGroupsOpen,
  setGroupOpen,
  sourceTargetChoices,
  trackLanes,
  groupAutomation,
} from './groups.js';
import {
  MIDI_CAPTURE_CHANNELS,
  classifyCaptureInputRoute,
  inputSubRoutingMatches,
  sourceBankDisplayLabel,
} from './source-routing.js';
import {
  bankSourceName, nextLoopName, songSourceName, sourceTrackName,
} from './source-name.js';
import { songSourceTypeMismatch } from './source-mismatch.js';
// E6: one wording for a refused Source, shared with the HUD banner.
import { panelReadinessText, readinessBadgeText, readinessOf } from './source-readiness.js';
import { internalFaultText, isInternalFault } from './error-class.js';
import { LIVE_SCALE_NAMES, PITCH_CLASSES, keyLabel } from './key.js';
import { TRANSPOSE_RANGE, TRANSPOSE_UNITS } from './types.js';
import { sameAssetMedia } from './media-identity.js';

const TOKEN_PATTERN = /^[a-f0-9]{64}$/u;
const ACTION_LABELS = Object.freeze({
  recordLoop: 'Record',
  playLoop: 'Play',
  overdubLoop: 'Overdub',
  monitorOn: 'Monitor',
  launchClip: 'Launch',
  triggerOneShot: 'Trigger',
  setParam: 'Set',
  rampParam: 'Ramp',
  cue: 'Cue',
  setKey: 'Key',
  holdAtEnd: 'Hold',
  continueToNext: 'Continue',
  captureClick: 'Capture click',
  metronome: 'Click',
});

const elements = {
  connection: document.querySelector('[data-testid="editor-connection"]'),
  notice: document.querySelector('[data-testid="editor-notice"]'),
  validation: document.querySelector('[data-testid="validation"]'),
  firstRun: document.querySelector('[data-testid="first-run"]'),
  planLoadError: document.querySelector('[data-testid="plan-load-error"]'),
  showName: document.querySelector('[data-testid="show-name"]'),
  rigEditor: document.querySelector('[data-testid="rig-editor"]'),
  songArranger: document.querySelector('[data-testid="song-arranger"]'),
  songName: document.querySelector('[data-testid="editor-song-name"]'),
  tempo: document.querySelector('[data-testid="editor-tempo"]'),
  songKeyRoot: document.querySelector('[data-testid="song-key-root"]'),
  songKeyScale: document.querySelector('[data-testid="song-key-scale"]'),
  partEditor: document.querySelector('[data-testid="part-editor"]'),
  selectedPartName: document.querySelector('[data-testid="selected-part-name"]'),
  barRuler: document.querySelector('[data-testid="bar-ruler"]'),
  actionGrid: document.querySelector('[data-testid="action-grid"]'),
  inspector: document.querySelector('[data-testid="inspector"]'),
  undo: document.querySelector('[data-testid="undo"]'),
  redo: document.querySelector('[data-testid="redo"]'),
  preflight: document.querySelector('[data-testid="preflight"]'),
  setPanel: document.querySelector('[data-testid="set-panel"]'),
  setSelector: document.querySelector('[data-testid="set-selector"]'),
  setSongs: document.querySelector('[data-testid="set-songs"]'),
  librarySongs: document.querySelector('[data-testid="library-songs"]'),
  addLibrarySong: document.querySelector('[data-testid="add-library-song"]'),
  addLibrarySongRow: document.querySelector('[data-testid="add-library-song-row"]'),
  showNameField: document.querySelector('[data-testid="show-name-field"]'),
  importFile: document.querySelector('[data-testid="import-file"]'),
  sourceBank: document.querySelector('[data-testid="source-bank"]'),
  sourceAssignments: document.querySelector('[data-testid="source-assignments"]'),
  assetBank: document.querySelector('[data-testid="asset-bank"]'),
  songAssets: document.querySelector('[data-testid="song-assets"]'),
  captureMetronome: document.querySelector('[data-testid="capture-metronome"]'),
  songTransition: document.querySelector('[data-testid="song-transition"]'),
  transitionPartField: document.querySelector('[data-testid="transition-part-field"]'),
  transitionPart: document.querySelector('[data-testid="transition-part"]'),
  palette: document.querySelector('[data-testid="palette"]'),
  fullSongCanvas: document.querySelector('[data-testid="full-song-canvas"]'),
  fullSongScroll: document.querySelector('[data-testid="full-song-scroll"]'),
  fullSongZoom: document.querySelector('[data-testid="full-song-zoom"]'),
  fullSongLayout: document.querySelector('[data-testid="full-song-layout"]'),
  partTabs: document.querySelector('[data-testid="part-tabs"]'),
  songScope: document.querySelector('[data-testid="song-scope"]'),
  partMeta: document.querySelector('[data-testid="part-meta"]'),
  planControls: [...document.querySelectorAll('[data-requires-plan]')],
  runtimeControls: [...document.querySelectorAll('[data-runtime-operation]')],
  showLock: document.querySelector('[data-testid="show-lock"]'),
  showLockStop: document.querySelector('[data-testid="show-lock-stop"]'),
  showLockReset: document.querySelector('[data-testid="show-lock-reset-song"]'),
  showLockSong: document.querySelector('[data-testid="show-lock-song"]'),
  // What the lock makes inert: everything on the page but the lock itself.
  lockedRegions: [document.querySelector('.app-header'), document.querySelector('main')],
};

// Compact workspace (maintainer, 2026-09-17): the status line lives in the sticky
// header, so the header's height follows its content (a findings list opens
// it). The folder tabs and the Setlist rail pin below `--header-h`, so it is
// measured here rather than declared.
{
  const header = document.querySelector('.app-header');
  if (header && typeof ResizeObserver === 'function') {
    new ResizeObserver(() => {
      document.documentElement.style.setProperty('--header-h', `${Math.round(header.getBoundingClientRect().height)}px`);
    }).observe(header);
  }
  // Half screen (maintainer, 2026-09-25): below 1100px the chips pin at the top of
  // the window and the Part tabs pin under them, so the tabs need the chip
  // fold's height, which changes when it folds (editor.css).
  const chips = document.querySelector('.chip-panel');
  if (chips && typeof ResizeObserver === 'function') {
    new ResizeObserver(() => {
      document.documentElement.style.setProperty('--chips-h', `${Math.round(chips.getBoundingClientRect().height)}px`);
    }).observe(chips);
  }
}

// Compact workspace (maintainer, 2026-09-18): the status line's findings are a
// popover. It opens when the findings change and a click on the badge
// toggles it.
//
// 2026-09-20, at the rig ("error message cant be closed to access the ui"):
// it opened on hover too, and because the popover is a CHILD of `.validation`
// that hover was true over the popover itself AND over the badge you click to
// dismiss it - so `data-open="false"` never showed. The toggle looked dead,
// and the panel hangs over the toolbar, so every reach for the control
// underneath crossed the popover and was swallowed. Hover is gone (editor.css)
// and there are now four ways out: the badge, the popover's close button,
// Escape.
//
// Deliberately NOT click-anywhere-outside: the recovery control ("Reset",
// "Clear takes") lives INSIDE this panel, and reaching it means clicking the
// Advanced menu shut on the way. Dismissing the findings out from under the
// one button that clears them is how this panel earns a second complaint.
let validationSignature = '';
let validationOpen = false;
function syncValidationPopover(list) {
  const signature = list?.textContent ?? '';
  if (signature !== validationSignature) {
    validationSignature = signature;
    validationOpen = Boolean(signature);
  }
  elements.validation.dataset.open = String(validationOpen && Boolean(list));
}
function closeValidationPopover() {
  if (!validationOpen) return;
  validationOpen = false;
  syncValidationPopover(elements.validation.querySelector('ul'));
}
elements.validation.addEventListener('click', (event) => {
  if (event.target.closest('.validation-close')) {
    closeValidationPopover();
    return;
  }
  // A click inside the panel is aimed at a finding, not at the panel: opening
  // a finding must not also toggle the panel shut under the pointer.
  if (event.target.closest('.validation-popover')) return;
  validationOpen = !validationOpen;
  syncValidationPopover(elements.validation.querySelector('ul'));
});
document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape') closeValidationPopover();
});

let sessionToken;
let editorState;
// V1a: bumped on every accepted write; captured before a /editor/state request.
let editorRevision = 0;
// V6: set once the runtime stops answering; nothing on screen is current after.
let runtimeGone = false;
let selectedSongId;
let selectedCardPartId;
let selectedPartId;
let selectedActionId;
let selectedOccurrenceKey;
// E1 (maintainer, 2026-09-15): Full Song is an inner TAB, not a section below the
// Part editor, so the inner strip switches which PANEL is on screen. Every
// path that opens a Part comes back to 'part'.
let selectedPanel = 'part';
let websocket;
let reconnectTimer;
let socketOpen = false;
let bridgeStatus;
let fullSongFit = false;
let editorCommandQueue = Promise.resolve();
let runtimeOperation = null;
// S3a: a drag owns its block until the drop settles; a Part editor paint
// asked for meanwhile is recorded and done once afterwards.
let dragInFlight = false;
let partEditorDirty = false;
// S3e: every drag (a block or a chip) is numbered; a block drag whose command
// answers after a newer drag began leaves that drag's grid alone.
let dragGeneration = 0;
// S3d: a chip in flight shows the lanes the Song does not use yet; an open ▾
// menu holds the Part editor like a drag; a keyboard pick-up walks the lanes.
let chipInFlight = null;
// The chips whose flight shows a track's hidden automation group.
const AUTOMATION_CHIP_KINDS = new Set(['setParam', 'rampParam']);
let openMenuActionId;
let keyboardDrop = null;
const renderedLanes = new Map();

// S3a: render() is a set of sections, each painted only when its inputs
// changed. The key is the JSON of what the painter reads; a painter that
// reads more than its inputs say shows stale state, so the inputs are
// whole objects where the painter walks them.
const renderedSectionKeys = new Map();
// Bumped when the runtime refuses a command: a card showing the refused edit
// is rebuilt by the next frame even though the plan did not change.
let paintGeneration = 0;

// `inputs` may be a function: a painter that settles its own inputs is keyed
// by what it left behind.
function paintSection(name, inputs, paint, { force = false } = {}) {
  const read = typeof inputs === 'function' ? inputs : () => inputs;
  const key = JSON.stringify(read());
  if (!force && renderedSectionKeys.get(name) === key) return false;
  paint();
  renderedSectionKeys.set(name, JSON.stringify(read()));
  return true;
}

// A plan control a painter disables stays disabled when the painter's
// section is skipped: render() re-enables plan controls every frame.
function setPaintedDisabled(control, disabled) {
  control.dataset.paintedDisabled = String(disabled);
  control.disabled = disabled || !editorState?.plan;
}

// S3a: keep a child whose key is unchanged, move it into order, create the
// missing and changed ones, remove the rest. A changed child holding the
// focused control is updated in place instead, and forgets its key so the
// first frame after focus leaves replaces it.
const renderedChildKeys = new WeakMap();

function reconcileChildren(parent, items, keyOf, create, update) {
  const byIdentity = new Map([...parent.children].map((child) => [child.dataset.reconcileId, child]));
  const next = items.map((item) => {
    const [identity, key] = keyOf(item);
    const current = byIdentity.get(identity);
    byIdentity.delete(identity);
    if (current && renderedChildKeys.get(current) === key) return current;
    if (current?.contains(document.activeElement)) {
      update(current, item);
      // Its fields now run ahead of any key; the first frame after focus leaves replaces it.
      renderedChildKeys.set(current, null);
      return current;
    }
    current?.remove();
    const created = create(item);
    created.dataset.reconcileId = identity;
    renderedChildKeys.set(created, key);
    return created;
  });
  for (const stale of byIdentity.values()) stale.remove();
  for (const node of [...parent.childNodes]) {
    if (!(node instanceof Element)) node.remove();
  }
  next.forEach((child, index) => {
    if (parent.children[index] !== child) parent.insertBefore(child, parent.children[index] ?? null);
  });
}

function activeControlSnapshot() {
  const element = document.activeElement;
  if (!(element instanceof HTMLInputElement
    || element instanceof HTMLTextAreaElement
    || element instanceof HTMLSelectElement)) return null;
  const testId = element.dataset.testid;
  const partId = element.closest('[data-part-id]')?.dataset.partId;
  const field = element.dataset.field;
  const ownerTestId = element.closest('[data-testid]')?.dataset.testid;
  const selector = testId
    ? `[data-testid="${CSS.escape(testId)}"]`
    : partId && field
      ? `[data-part-id="${CSS.escape(partId)}"] [data-field="${CSS.escape(field)}"]`
      : ownerTestId && element.name
        ? `[data-testid="${CSS.escape(ownerTestId)}"] [name="${CSS.escape(element.name)}"]`
        : element.getAttribute('aria-label')
          ? `[aria-label="${CSS.escape(element.getAttribute('aria-label'))}"]`
          : null;
  if (!selector) return null;
  return {
    element,
    selector,
    value: element.value,
    checked: element instanceof HTMLInputElement ? element.checked : undefined,
    selectionStart: 'selectionStart' in element ? element.selectionStart : null,
    selectionEnd: 'selectionEnd' in element ? element.selectionEnd : null,
  };
}

function restoreActiveControl(snapshot) {
  if (!snapshot) return;
  // S3a: a focused control no painter touched keeps its caret and selection.
  if (
    snapshot.element.isConnected
    && document.activeElement === snapshot.element
    && snapshot.element.value === snapshot.value
  ) return;
  const element = document.querySelector(snapshot.selector);
  if (!(element instanceof HTMLInputElement
    || element instanceof HTMLTextAreaElement
    || element instanceof HTMLSelectElement)) return;
  element.value = snapshot.value;
  if (snapshot.checked !== undefined && element instanceof HTMLInputElement) {
    element.checked = snapshot.checked;
  }
  element.focus({ preventScroll: true });
  if (
    snapshot.selectionStart !== null
    && snapshot.selectionEnd !== null
    && typeof element.setSelectionRange === 'function'
    && element.type !== 'number'
  ) element.setSelectionRange(snapshot.selectionStart, snapshot.selectionEnd);
}

// P7: CONNECTED is a claim about two hops — this socket, and the Live bridge
// behind the runtime. On 2026-09-05 the bridge was dead (Max console flooding
// "Node script not ready") and the indicator stayed green, because it was set
// from the WebSocket `open` event alone. The runtime always knew: it tracks
// `runtimeState.bridge` and publishes it as a `bridge` frame. Now both hops
// have to be healthy before anything goes green, and the wording says which
// one failed — "Disconnected" is reachable only from the socket.
//
// Only positive evidence of a broken bridge degrades the indicator. 'pending'
// means nobody has said anything yet, which is also where a runtime restart
// leaves a perfectly healthy bridge that simply never re-announced itself —
// warning on that would cry wolf permanently, and a warning nobody believes is
// worse than the green one this replaces.
const BRIDGE_FAILURE_LABELS = {
  error: 'Live bridge failed',
  stopped: 'Live bridge stopped',
  unreachable: 'Live not responding',
};

function renderConnection() {
  const failure = BRIDGE_FAILURE_LABELS[bridgeStatus];
  const healthy = socketOpen && !failure;
  elements.connection.dataset.connected = String(healthy);
  elements.connection.dataset.bridge = bridgeStatus ?? 'unknown';
  elements.connection.textContent = socketOpen
    ? failure ?? 'Connected'
    : 'Disconnected';
}

function acceptEditorState(nextState) {
  // Before the equality short-circuit: a reload while the bridge is down must
  // not inherit a green indicator from the socket alone.
  if (nextState?.bridge?.status !== undefined && nextState.bridge.status !== bridgeStatus) {
    bridgeStatus = nextState.bridge.status;
    renderConnection();
  }
  if (JSON.stringify(editorState) === JSON.stringify(nextState)) return false;
  const previousAssetGeneration = editorState?.assets?.generation;
  editorState = nextState;
  announceFollowedAssets(previousAssetGeneration);
  // V1a: counted so an in-flight snapshot can tell it has been overtaken.
  editorRevision += 1;
  if (!editorState?.plan?.songs?.some(({ id }) => id === selectedSongId)) {
    selectedSongId = editorState?.plan?.songs?.[0]?.id;
    selectedCardPartId = undefined;
    selectedPartId = editorState?.plan?.songs?.[0]?.arrangement?.[0]?.partId;
    selectedActionId = undefined;
    selectedOccurrenceKey = undefined;
  }
  const song = editorState?.plan?.songs?.find(({ id }) => id === selectedSongId);
  if (!song?.parts.some(({ id }) => id === selectedCardPartId)) selectedCardPartId = undefined;
  if (!song?.parts.some(({ id }) => id === selectedPartId)) {
    selectedPartId = song?.arrangement?.[0]?.partId ?? song?.parts?.[0]?.id;
    selectedActionId = undefined;
  }
  updateShowLock();
  render();
  return true;
}

function tokenFromFragment() {
  const fragment = window.location.hash.slice(1);
  const token = new URLSearchParams(fragment).get('token')
    ?? (TOKEN_PATTERN.test(fragment) ? fragment : null);
  window.history.replaceState(null, '', `${window.location.pathname}${window.location.search}`);
  return TOKEN_PATTERN.test(token ?? '') ? token : null;
}

// V6: a runtime that is simply gone had no story. On 2026-09-06 it stopped at
// 16:44:03 — the journal ends on a normal heartbeat with zero errors — and the
// open tab showed the browser's own "Failed to fetch" above a stale green
// "Preflight passed", with the handoff still naming a port and a process that
// no longer existed. F7c covers a *replaced* session; nothing covered a dead
// one, so it fell through to raw browser wording over content that still read
// as current truth.
//
// `fetch` rejects with a TypeError for a dead server, and the wording differs
// per browser ("Failed to fetch", "NetworkError…", "Load failed"). None of it
// belongs in front of a performer, and none of it says what to do next.
const RUNTIME_GONE_TEXT = 'The Arranger device is no longer running · press Open Editor '
  + 'on the Live device panel for a working link';

function markRuntimeGone() {
  runtimeGone = true;
  document.body.dataset.runtimeGone = 'true';
  renderValidation();
  showNotice(RUNTIME_GONE_TEXT, 'error');
}

// H9: nothing cleared the flag, so one transient failure left "Connected"
// beside "no longer running" and a stale-marked banner for the life of the
// tab. A runtime that answered an authoritative resync is, by that fact, back.
function clearRuntimeGone() {
  if (!runtimeGone) return;
  runtimeGone = false;
  delete document.body.dataset.runtimeGone;
  renderValidation();
  if (elements.notice.textContent.startsWith(RUNTIME_GONE_TEXT)) showNotice(null);
}

async function request(requestPath, { body, method = 'POST' } = {}) {
  let response;
  try {
    response = await fetch(requestPath, {
      method,
      cache: 'no-store',
      headers: {
        ...(sessionToken ? { authorization: `Bearer ${sessionToken}` } : {}),
        ...(body === undefined ? {} : { 'content-type': 'application/json; charset=utf-8' }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch {
    markRuntimeGone();
    const gone = new Error(RUNTIME_GONE_TEXT);
    gone.payload = { code: 'runtime.gone', recoveryAction: null };
    throw gone;
  }
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(payload.message ?? payload.error ?? `Request failed (${response.status})`);
    error.payload = payload;
    throw error;
  }
  return payload;
}

// Compact workspace (maintainer, 2026-09-18): the notice is a toast. Good news
// clears itself; an error or warning stays until the next notice replaces it.
let noticeTimer = null;
// Maintainer, 2026-09-18: a refusal that follows a gesture appears beside the
// pointer, where the gesture was, not in a corner.
let lastPointer = null;
document.addEventListener('pointerup', (event) => { lastPointer = { x: event.clientX, y: event.clientY, at: Date.now() }; }, true);
document.addEventListener('pointerdown', (event) => { lastPointer = { x: event.clientX, y: event.clientY, at: Date.now() }; }, true);
// 2026-09-20 (maintainer at the rig): "messages dont go away". Only a `success`
// notice ever got a dismiss timer, so an error or a warning stayed on screen
// until some OTHER notice replaced it — with no close button, no Escape and no
// click to dismiss. It is `position: fixed` over everything, and for a
// non-success tone it parks itself AT THE POINTER, so a permanent red box
// landed exactly where the next click was going. Every notice now clears
// itself, and can be dismissed four ways.
const NOTICE_DISMISS_MS = { success: 6_000, warning: 12_000, error: 20_000 };

function hideNotice() {
  clearTimeout(noticeTimer);
  noticeTimer = null;
  elements.notice.hidden = true;
  elements.notice.textContent = '';
  delete elements.notice.dataset.atPointer;
}

// A4 (maintainer, 2026-09-22): a new clip dropped into an Asset slot is followed by
// every Song bound to it, automatically - and said, once per scan, so the
// change is never silent.
let announcedAssetGeneration;
function announceFollowedAssets(previousGeneration) {
  const assets = editorState?.assets;
  const followed = assets?.followed ?? [];
  if (!followed.length || assets.generation === previousGeneration) return;
  if (assets.generation === announcedAssetGeneration) return;
  announcedAssetGeneration = assets.generation;
  showNotice(followed.map(({ assets: names, label, songs }) => (
    `${(names ?? []).join(', ') || 'Clip'} now plays ${label}`
    + ` in ${songs} Song${songs === 1 ? '' : 's'}`
  )).join(' · '));
}

function showNotice(text, tone = 'success') {
  clearTimeout(noticeTimer);
  noticeTimer = null;
  elements.notice.hidden = !text;
  elements.notice.textContent = text ?? '';
  elements.notice.dataset.tone = tone;
  if (text) {
    const close = document.createElement('button');
    close.type = 'button';
    close.className = 'notice-close';
    close.dataset.testid = 'notice-close';
    // The glyph is CSS, not text: `textContent` is the message a screen reader
    // and a test read, and a stray "x" on the end of it helps nobody.
    close.setAttribute('aria-label', 'Dismiss');
    elements.notice.append(close);
  }
  const recent = lastPointer && Date.now() - lastPointer.at < 3000;
  if (text && tone !== 'success' && recent) {
    elements.notice.dataset.atPointer = 'true';
    elements.notice.style.setProperty('--notice-x', `${Math.min(lastPointer.x + 14, window.innerWidth - 440)}px`);
    elements.notice.style.setProperty('--notice-y', `${Math.min(lastPointer.y + 14, window.innerHeight - 80)}px`);
  } else {
    delete elements.notice.dataset.atPointer;
  }
  // Every tone clears itself. An error lingers longest because it is the one
  // worth reading twice, but it still goes: the findings popover keeps the
  // durable copy, so nothing is lost when this disappears.
  if (text) {
    noticeTimer = setTimeout(
      () => { if (elements.notice.textContent.startsWith(text)) hideNotice(); },
      NOTICE_DISMISS_MS[tone] ?? NOTICE_DISMISS_MS.error,
    );
  }
}

elements.notice.addEventListener('click', () => hideNotice());
document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape') hideNotice();
});

function setupMetricSummary(metrics) {
  if (!Number.isFinite(metrics?.activationMs)) return '';
  const phaseLabels = {
    sourceRefresh: 'Sources',
    assetRefresh: 'Prerecorded Clips',
    provision: 'Rig',
    bind: 'Rig check',
    songPreflight: 'Songs',
  };
  const phases = Object.entries(metrics.phases ?? {})
    .filter(([phase, value]) => phaseLabels[phase] && Number.isFinite(value))
    .map(([phase, value]) => `${phaseLabels[phase]} ${(value / 1000).toFixed(1)}s`);
  return `${(metrics.activationMs / 1000).toFixed(1)}s total${phases.length ? ` · ${phases.join(' · ')}` : ''}`;
}

// F12g: the editor has no performance control; only Preflight
// follows the runtime's state (never while a set moves).
function renderTransport() {
  const status = editorState?.performanceStatus ?? 'idle';
  const hasPlan = Boolean(editorState?.plan);
  const busy = Boolean(runtimeOperation) || status === 'preflight';
  const running = status === 'active';
  const paused = status === 'paused';
  // While the Set plays the whole page is locked (below); Perform and
  // Preflight are disabled under the lock as well, and come back with it.
  elements.preflight.disabled = !hasPlan || busy || running || paused || showLocked;
  for (const control of elements.runtimeControls) {
    if (control === elements.preflight) continue;
    control.disabled = Boolean(runtimeOperation)
      || (!hasPlan && control.hasAttribute('data-requires-plan'))
      || (showLocked && control.dataset.action === 'perform');
  }
}

// The maintainer's ruling, 2026-09-22: no editing while the Set plays. While a Show is
// in progress the editor locks behind a full-page notice — "Set is playing —
// Stop to edit" — whose only two actions are Stop (the HUD's Stop, internally
// Panic) and Reset Song. Everything under it stays visible and inert: the
// header and main are `inert` (no pointer, no focus, no keys), the lock sits
// over them, and every edit path checks `showLocked` as well, so an element
// that kept focus, or a handler reached some other way, still cannot edit.
// (It replaces the Perform refusal card built earlier that day: behind the
// lock PERFORM cannot be pressed, so it cannot be refused.)
//
// The runtime's `showInProgress` decides it (the check it refuses a prepare
// on), reloaded on the Show's own events (showState, performanceControl…); no
// poll. Without that field (an older runtime) the performanceStatus does:
// `active` and `paused` are
// a Show in progress and lock; `idle`, `prepared`, `stopped` and `complete`
// are no Show in progress and unlock. Anything else keeps the lock as it was:
// `error` is written by a refused prepare while the Show plays on
// (runtime-main preparePerformance) until the Show's next event, and
// `preflight` is a prepare, which a playing Show refuses before it starts
// (so from an unlocked page it stays unlocked, and a Restart from the HUD
// stays locked through its prepare).
const SHOW_ACTIVE_REFUSAL = 'preflight.performance_active';
const SHOW_ENDED_STATES = ['idle', 'prepared', 'stopped', 'complete'];
const SHOW_PLAYING_STATES = ['active', 'paused'];
const SHOW_LOCK_TEXT = 'Set is playing — Stop to edit';
let showLocked = false;
let showLockBusy = false;

function showHasEnded() {
  return SHOW_ENDED_STATES.includes(editorState?.performanceStatus ?? 'idle');
}

// The runtime records a refusal "the Set is active" as the failed preflight
// and leaves it there after the Show ends; it counts only while it has not.
function showActiveRefusal() {
  const preflight = editorState?.preflight;
  if (preflight?.status !== 'failed' || showHasEnded()) return null;
  return (preflight.errors ?? []).find(({ code }) => code === SHOW_ACTIVE_REFUSAL) ?? null;
}

function updateShowLock() {
  // The runtime's own answer (review, 2026-09-22): whether its Show is in
  // progress, true under a refused prepare's `error` too, so a page opened
  // then starts locked. The status rule below is for a runtime without it.
  if (typeof editorState?.showInProgress === 'boolean') {
    showLocked = editorState.showInProgress;
    return;
  }
  const status = editorState?.performanceStatus ?? 'idle';
  if (SHOW_PLAYING_STATES.includes(status)) showLocked = true;
  else if (SHOW_ENDED_STATES.includes(status)) showLocked = false;
  // A refusal that says the Set plays (a stale page pressed PERFORM) is the
  // runtime telling this page the Show is in progress.
  else if (showActiveRefusal()) showLocked = true;
}

// A guard for every edit path: true (and nothing is done) while locked.
function editingLocked() {
  return showLocked;
}

function paintShowLock() {
  const locked = showLocked;
  const wasLocked = !elements.showLock.hidden;
  elements.showLock.hidden = !locked;
  document.body.dataset.showLocked = String(locked);
  for (const region of elements.lockedRegions) region.inert = locked;
  const song = currentSong();
  elements.showLockSong.textContent = song
    ? `Reset Song stops the Set and clears the takes of ${song.name}.`
    : '';
  elements.showLockStop.disabled = showLockBusy;
  elements.showLockReset.disabled = showLockBusy || !song;
  if (locked && !wasLocked) {
    // Nothing half-done stands under the lock: a menu, a popover, a chip
    // carried by the keyboard.
    closeGestureMenu();
    closeBlockMenu();
    closeValidationPopover();
    closeAssetBrowser();
    if (keyboardDrop) finishKeyboardDrop({ drop: false });
    elements.showLockStop.focus({ preventScroll: true });
  }
}

async function runShowLockAction(action) {
  if (showLockBusy) return;
  showLockBusy = true;
  paintShowLock();
  try {
    await action();
  } catch (error) {
    showNotice(error?.message ?? String(error), 'error');
  } finally {
    showLockBusy = false;
    render();
  }
}

// The preflight the findings describe: a refusal the ended Show has answered
// is not a finding any more.
function visiblePreflight() {
  const preflight = editorState?.preflight ?? { status: 'not_run', errors: [] };
  if (preflight.status !== 'failed' || !showHasEnded()) return preflight;
  const errors = (preflight.errors ?? []).filter(({ code }) => code !== SHOW_ACTIVE_REFUSAL);
  return errors.length || !(preflight.errors ?? []).length
    ? { ...preflight, errors }
    : { status: 'not_run', errors: [] };
}

// Stop, exactly as the HUD sends it (hud.js fireStop -> sendControlCommand).
// Panic lands the Show Complete before /control answers, and the Show's own
// showState event reloads this page's state as well.
async function stopShowFromEditor() {
  try {
    await request('/control', { body: { control: 'panic' } });
  } catch (error) {
    // A Stop after a Stop (here, the HUD or Push): nothing left to stop.
    if (error.payload?.error !== 'control.not_running') throw error;
  }
  await loadState().catch(() => {});
  showNotice('Stopped');
}

// Reset Song is refused while a Show plays (runtime-main resetSelectedSong),
// and a playing Show is the only reason the lock offers it: Stop first, then
// the editor's own /reset-song for the Song open here.
async function resetSongFromEditor() {
  const song = currentSong();
  if (!song) return;
  if (showLocked) {
    try {
      await request('/control', { body: { control: 'panic' } });
    } catch (error) {
      // Stopped somewhere else in the meantime: nothing to stop.
      if (error.payload?.error !== 'control.not_running') throw error;
    }
  }
  const deleted = await deleteTakesFromSongs([song]);
  await loadState().catch(() => {});
  showNotice(`Stopped and reset ${song.name} · cleared ${deleted} take${deleted === 1 ? '' : 's'}`);
}

const FOLLOW_BADGES = { wait: 'Wait', auto: 'Auto', autoAfterPart: 'Auto after part' };

function activeSetList() {
  const setList = editorState?.setList;
  return setList?.sets?.find(({ id }) => id === setList.activeSetId) ?? null;
}

function uniqueSetId() {
  const ids = new Set(editorState?.setList?.sets?.map(({ id }) => id) ?? []);
  let suffix = ids.size + 1;
  let candidate = `set-${suffix}`;
  while (ids.has(candidate)) candidate = `set-${++suffix}`;
  return candidate;
}

// EC2/EC3 (maintainer, 2026-09-16): one gesture set for the Setlist rows and the Part
// tabs — drag to reorder, Alt-drag to duplicate, right-click (or Delete) for the
// menu, double-click to rename. The per-item buttons are gone; these carry it.
// Pointer Capture, like the palette and block drags, so a gesture that leaves
// the element still ends. A real drag suppresses the click that would select.
let suppressNextClick = false;
let openGestureMenu = null;

function closeGestureMenu() {
  openGestureMenu?.remove();
  openGestureMenu = null;
}

document.addEventListener('pointerdown', (event) => {
  if (openGestureMenu && !openGestureMenu.contains(event.target)) closeGestureMenu();
}, true);
document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape') closeGestureMenu();
});

function showGestureMenu(x, y, items) {
  closeGestureMenu();
  const menu = document.createElement('div');
  menu.className = 'gesture-menu';
  menu.setAttribute('role', 'menu');
  for (const item of items) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = `gesture-menu-item${item.danger ? ' danger' : ''}`;
    button.setAttribute('role', 'menuitem');
    button.textContent = item.label;
    button.disabled = Boolean(item.disabled);
    button.addEventListener('click', () => {
      closeGestureMenu();
      item.onSelect();
    });
    menu.append(button);
  }
  document.body.append(menu);
  const rect = menu.getBoundingClientRect();
  menu.style.left = `${Math.max(6, Math.min(x, window.innerWidth - rect.width - 6))}px`;
  menu.style.top = `${Math.max(6, Math.min(y, window.innerHeight - rect.height - 6))}px`;
  menu.querySelector('button:not(:disabled)')?.focus();
  openGestureMenu = menu;
}

function clearDropMarks(items) {
  for (const node of items) delete node.dataset.drop;
}

function markDrop(items, insertion) {
  clearDropMarks(items);
  if (items.length === 0) return;
  if (insertion >= items.length) items[items.length - 1].dataset.drop = 'after';
  else items[insertion].dataset.drop = 'before';
}

function dropInsertion(items, pointer, axis) {
  for (let i = 0; i < items.length; i += 1) {
    const rect = items[i].getBoundingClientRect();
    const mid = axis === 'y' ? rect.top + rect.height / 2 : rect.left + rect.width / 2;
    if ((axis === 'y' ? pointer.y : pointer.x) < mid) return i;
  }
  return items.length;
}

// Drag-to-reorder on `el`. `getItems` returns the ordered sibling elements
// (including el). onReorder(toIndex) and onDuplicate() commit the move.
function attachReorder(el, { getItems, axis, onReorder, onDuplicate }) {
  el.addEventListener('pointerdown', (event) => {
    if (event.button !== 0) return;
    // Let a nested control take its own pointer — but el itself may be a button
    // (a Part tab is), so only bail when the hit is some control *inside* el.
    const control = event.target.closest('input, select, textarea, button, a, [contenteditable="true"]');
    if (control && control !== el) return;
    const start = { x: event.clientX, y: event.clientY };
    let moved = false;
    let insertion = 0;
    const items = () => getItems();
    // Capture at once, so a fast drag that leaves the element still delivers its
    // moves here (block and chip drags do the same). A click without a drag just
    // captures and releases; onUp treats !moved as a click.
    try { el.setPointerCapture(event.pointerId); } catch { /* capture optional */ }
    const finish = () => {
      el.removeEventListener('pointermove', onMove);
      el.removeEventListener('pointerup', onUp);
      el.removeEventListener('pointercancel', onCancel);
      el.removeEventListener('lostpointercapture', onCancel);
      delete el.dataset.dragging;
      delete el.dataset.dupHint;
      clearDropMarks(items());
      try { el.releasePointerCapture(event.pointerId); } catch { /* already released */ }
    };
    const onMove = (move) => {
      if (!moved) {
        if (Math.hypot(move.clientX - start.x, move.clientY - start.y) < 5) return;
        moved = true;
        el.dataset.dragging = 'true';
      }
      el.dataset.dupHint = move.altKey ? 'true' : 'false';
      insertion = dropInsertion(items(), { x: move.clientX, y: move.clientY }, axis);
      markDrop(items(), insertion);
    };
    const onUp = (up) => {
      finish();
      if (!moved) return;
      suppressNextClick = true;
      if (up.altKey) { onDuplicate(); return; }
      const from = items().indexOf(el);
      let to = insertion;
      if (to > from) to -= 1;
      if (from >= 0 && to >= 0 && to !== from) onReorder(to);
    };
    const onCancel = () => finish();
    el.addEventListener('pointermove', onMove);
    el.addEventListener('pointerup', onUp);
    el.addEventListener('pointercancel', onCancel);
    el.addEventListener('lostpointercapture', onCancel);
  });
}

// Replace `labelEl`'s text with an input, commit on Enter/blur, cancel on Escape.
function beginInlineRename(labelEl, current, commit) {
  const input = document.createElement('input');
  input.type = 'text';
  input.className = 'inline-rename';
  input.value = current;
  input.setAttribute('aria-label', 'Rename');
  let done = false;
  const settle = (save) => {
    if (done) return;
    done = true;
    const next = input.value.trim();
    input.replaceWith(labelEl);
    if (save && next && next !== current) commit(next);
  };
  input.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') { event.preventDefault(); settle(true); }
    else if (event.key === 'Escape') { event.preventDefault(); settle(false); }
    event.stopPropagation();
  });
  input.addEventListener('blur', () => settle(true));
  input.addEventListener('pointerdown', (event) => event.stopPropagation());
  labelEl.replaceWith(input);
  input.focus();
  input.select();
}

// Setlist song commands, shared by the row drag, its menu and its keyboard.
function reorderSongInSet(songId, toIndex) {
  const songs = activeSetList()?.songs ?? [];
  const from = songs.findIndex(({ id }) => id === songId);
  const to = Math.max(0, Math.min(songs.length - 1, toIndex));
  if (from >= 0 && to !== from) void execute({ type: 'moveSongInSet', songId, toIndex: to });
}

function duplicateSongById(songId) {
  const source = editorState.plan.songs.find(({ id }) => id === songId) ?? currentSong();
  const newSongId = uniqueSongId();
  void execute({ type: 'duplicateSong', songId: source.id, newSongId, name: `${source.name} Copy` })
    .then(() => {
      selectedPanel = 'part';
      selectedSongId = newSongId;
      selectedPartId = currentSong()?.arrangement?.[0]?.partId;
      render();
    });
}

function removeSongById(songId) {
  const entry = activeSetList()?.songs?.find(({ id }) => id === songId);
  if (!entry) return;
  const elsewhere = (editorState.setList?.sets ?? []).some((set) => (
    set.id !== editorState.setList.activeSetId && set.songs.some(({ id }) => id === songId)
  ));
  if ((activeSetList()?.songs?.length ?? 0) <= 1) {
    showNotice('A Set must keep at least one Song', 'error');
    return;
  }
  if (elsewhere || window.confirm(`Remove ${entry.name}? It is in no other set, so it will be deleted from the library.`)) {
    void execute({ type: 'removeSongFromSet', songId }).then(() => {
      if (selectedSongId === songId) selectedSongId = editorState.plan?.songs?.[0]?.id;
      selectedPartId = currentSong()?.arrangement?.[0]?.partId;
      render();
    });
  }
}

function renameSongById(songId, name) {
  void execute({ type: 'renameSong', songId, name });
}

function songRowMenu(entry, x, y) {
  const last = (activeSetList()?.songs?.length ?? 0) <= 1;
  showGestureMenu(x, y, [
    { label: 'Duplicate', onSelect: () => duplicateSongById(entry.id) },
    {
      label: 'Rename',
      onSelect: () => {
        const nameEl = elements.setSongs.querySelector(`[data-testid="set-song-${entry.id}"] .set-song-name`);
        if (nameEl) beginInlineRename(nameEl, entry.name, (next) => renameSongById(entry.id, next));
      },
    },
    { label: 'Delete', danger: true, disabled: last, onSelect: () => removeSongById(entry.id) },
  ]);
}

function renderSetPanel(song) {
  const setList = editorState?.setList;
  const hasPlan = Boolean(editorState?.plan);
  elements.setPanel.hidden = !hasPlan;
  if (!hasPlan || !setList) return;
  elements.setSelector.replaceChildren(...setList.sets.map((set) => option(
    set.id,
    set.name,
    set.id === setList.activeSetId,
  )));
  const active = activeSetList();
  // EC2: the row is the control. It carries index · name · follow · BPM only;
  // reorder is a drag, duplicate is Alt-drag, and Delete/Rename live on the
  // right-click menu (and the keyboard) — no per-row buttons.
  const rows = (active?.songs ?? []).map((entry, index) => {
    const row = document.createElement('li');
    row.className = 'set-song';
    row.dataset.songId = entry.id;
    row.dataset.testid = `set-song-${entry.id}`;
    row.dataset.selected = String(entry.id === song?.id);
    row.tabIndex = 0;
    const grip = document.createElement('span');
    grip.className = 'set-song-grip';
    grip.setAttribute('aria-hidden', 'true');
    grip.textContent = '⠿';
    const index_ = document.createElement('span');
    index_.className = 'set-song-index';
    index_.textContent = String(index + 1);
    const name = document.createElement('span');
    name.className = 'set-song-name';
    name.textContent = entry.name;
    const meta = document.createElement('span');
    meta.className = 'set-song-meta';
    meta.textContent = `${entry.bpm} BPM`;
    const follow = document.createElement('span');
    follow.className = 'set-song-follow';
    follow.dataset.follow = entry.follow ?? '';
    follow.textContent = FOLLOW_BADGES[entry.follow] ?? entry.follow ?? '';
    row.append(grip, index_, name, follow, meta);
    attachReorder(row, {
      getItems: () => [...elements.setSongs.children],
      axis: 'y',
      onReorder: (toIndex) => reorderSongInSet(entry.id, toIndex),
      onDuplicate: () => duplicateSongById(entry.id),
    });
    row.addEventListener('contextmenu', (event) => {
      event.preventDefault();
      songRowMenu(entry, event.clientX, event.clientY);
    });
    name.addEventListener('dblclick', (event) => {
      event.stopPropagation();
      beginInlineRename(name, entry.name, (next) => renameSongById(entry.id, next));
    });
    return row;
  });
  elements.setSongs.replaceChildren(...rows);
  const inSet = new Set((active?.songs ?? []).map(({ id }) => id));
  const available = (editorState.library?.songs ?? []).filter(({ id }) => !inSet.has(id));
  elements.librarySongs.replaceChildren(...available.map((entry) => option(entry.id, entry.name, false)));
  setPaintedDisabled(elements.librarySongs, available.length === 0);
  setPaintedDisabled(elements.addLibrarySong, available.length === 0);
  // KR walk (maintainer, 2026-09-15): with every library Song already in this
  // Setlist, "Add song…" was an empty dropdown beside a dead Add — a control
  // that looks broken rather than finished. It says why instead.
  elements.addLibrarySongRow.hidden = available.length === 0;
  elements.addLibrarySong.hidden = available.length === 0;
}

// E1: names are not unique at either level — only ids are
// (`core/model/commands.js:189` refuses a duplicate id, never a duplicate
// name) — so two Part tabs can both read `Jam` and two Songs can share a name
// one level up. Tabs that collide take an ordinal suffix in order; a name
// nothing else shares is never suffixed, and the untruncated name stays in the
// tooltip either way.
function tabLabels(items) {
  const totals = new Map();
  for (const { name } of items) totals.set(name, (totals.get(name) ?? 0) + 1);
  const seen = new Map();
  return items.map(({ id, name }) => {
    if ((totals.get(name) ?? 0) < 2) return { id, name, label: name };
    const ordinal = (seen.get(name) ?? 0) + 1;
    seen.set(name, ordinal);
    return { id, name, label: `${name} (${ordinal})` };
  });
}

function tabButton({ name, label }, {
  selected, current = selected, testId, onSelect,
}) {
  const tab = document.createElement('button');
  tab.type = 'button';
  tab.className = 'editor-tab';
  tab.dataset.testid = testId;
  tab.dataset.selected = String(selected);
  tab.setAttribute('role', 'tab');
  tab.setAttribute('aria-selected', String(selected));
  // The Part a Full Song occurrence belongs to is still the current Part; the
  // panel on screen is just not its editor.
  if (current && !selected) tab.setAttribute('aria-current', 'true');
  tab.tabIndex = selected ? 0 : -1;
  tab.title = name;
  tab.textContent = label;
  // A drag that ends on a tab is not a click: swallow the select it would fire.
  tab.addEventListener('click', (event) => {
    if (suppressNextClick) { suppressNextClick = false; return; }
    onSelect(event);
  });
  return tab;
}

// A tablist owes arrow keys, and the strips are the one control a performer
// reaches for mid-scroll.
function moveTabFocus(strip, from, step) {
  const tabs = [...strip.querySelectorAll('.editor-tab')];
  const next = tabs[tabs.indexOf(from) + step];
  if (!next) return;
  const { testid } = next.dataset;
  next.click();
  strip.querySelector(`[data-testid="${CSS.escape(testid)}"]`)?.focus();
}

function tabStripKeys(event) {
  const strip = event.currentTarget;
  const tab = event.target.closest('.editor-tab');
  if (!tab) return;
  // A Part tab (not Full Song, not "+") carries the same keyboard as its drag.
  const partId = tab.classList.contains('part-tab')
    ? tab.dataset.testid?.replace('part-tab-', '')
    : null;
  const step = ['ArrowLeft', 'ArrowUp'].includes(event.key) ? -1
    : ['ArrowRight', 'ArrowDown'].includes(event.key) ? 1 : 0;
  if (partId && (event.key === 'Delete' || event.key === 'Backspace')) {
    event.preventDefault();
    deletePartById(partId);
    return;
  }
  if (partId && (event.altKey || event.metaKey || event.ctrlKey) && (event.key === 'd' || event.key === 'D')) {
    event.preventDefault();
    duplicatePartById(partId);
    return;
  }
  if (partId && event.altKey && step) {
    event.preventDefault();
    const song = currentSong();
    const from = song.arrangement.findIndex((entry) => entry.partId === partId);
    const to = Math.max(0, Math.min(song.arrangement.length - 1, from + step));
    if (from >= 0 && to !== from) void execute({ type: 'reorderPart', songId: song.id, partId, toIndex: to });
    return;
  }
  if (!step) return;
  event.preventDefault();
  moveTabFocus(strip, tab, step);
}

// Part commands shared by the folder tabs' drag, menu and keyboard. Every one
// re-dispatches an existing runtime command; the Parts deck used the same ones.
function addPartToCurrentSong() {
  const song = currentSong();
  if (!song) return;
  const partId = uniquePartId('new-part');
  void execute({ type: 'addPart', songId: song.id, partId, name: 'New Part', bars: 4 })
    .then(() => {
      selectedPanel = 'part';
      selectedCardPartId = partId;
      selectedPartId = partId;
      selectedOccurrenceKey = undefined;
      render();
    });
}

function duplicatePartById(partId) {
  const song = currentSong();
  const part = song?.parts.find(({ id }) => id === partId);
  if (!part) return;
  const newPartId = uniquePartId(`${partId}-variation`);
  void execute({ type: 'duplicatePart', songId: song.id, partId, newPartId, name: `${part.name} Variation` })
    .then(() => {
      selectedPanel = 'part';
      selectedCardPartId = newPartId;
      selectedPartId = newPartId;
      render();
    });
}

function deletePartById(partId) {
  const song = currentSong();
  if (!song) return;
  if ((song.parts?.length ?? 0) <= 1) {
    showNotice('A Song must keep at least one Part', 'error');
    return;
  }
  void execute({ type: 'deletePart', songId: song.id, partId }).then(() => {
    if (selectedPartId === partId) selectedPartId = currentSong()?.arrangement?.[0]?.partId;
    selectedCardPartId = selectedPartId;
    render();
  });
}

function renamePartById(partId, name) {
  const song = currentSong();
  if (song) void execute({ type: 'renamePart', songId: song.id, partId, name });
}

function partTabMenu(partId, name, x, y) {
  const last = (currentSong()?.parts?.length ?? 0) <= 1;
  showGestureMenu(x, y, [
    { label: 'Duplicate', onSelect: () => duplicatePartById(partId) },
    {
      label: 'Rename',
      onSelect: () => {
        const tab = elements.partTabs.querySelector(`[data-testid="part-tab-${partId}"]`);
        if (tab) beginInlineRename(tab, name, (next) => renamePartById(partId, next));
      },
    },
    { label: 'Delete', danger: true, disabled: last, onSelect: () => deletePartById(partId) },
  ]);
}

function renderPartTabs(song) {
  elements.partTabs.hidden = !song;
  if (!song) {
    elements.partTabs.replaceChildren();
    return;
  }
  const parts = song.arrangement
    .map((entry) => song.parts.find(({ id }) => id === entry.partId))
    .filter(Boolean);
  const partTabEls = () => [...elements.partTabs.querySelectorAll('.editor-tab.part-tab')];
  const tabs = tabLabels(parts).map((item) => {
    const tab = tabButton(item, {
      selected: selectedPanel === 'part' && item.id === selectedPartId,
      current: item.id === selectedPartId,
      testId: `part-tab-${item.id}`,
      onSelect: () => openPart(item.id),
    });
    tab.classList.add('part-tab');
    attachReorder(tab, {
      getItems: partTabEls,
      axis: 'x',
      onReorder: (toIndex) => void execute({ type: 'reorderPart', songId: song.id, partId: item.id, toIndex }),
      onDuplicate: () => duplicatePartById(item.id),
    });
    tab.addEventListener('contextmenu', (event) => {
      event.preventDefault();
      partTabMenu(item.id, item.name, event.clientX, event.clientY);
    });
    tab.addEventListener('dblclick', (event) => {
      event.stopPropagation();
      beginInlineRename(tab, item.name, (next) => renamePartById(item.id, next));
    });
    return tab;
  });
  const full = tabButton({ id: 'full-song', name: 'Full Song', label: 'Full Song' }, {
    selected: selectedPanel === 'fullSong',
    testId: 'part-tab-full-song',
    onSelect: openFullSong,
  });
  full.classList.add('full-song-tab');
  // "+" adds a Part, the way the deck's "+ Add Part" used to.
  const add = document.createElement('button');
  add.type = 'button';
  add.className = 'editor-tab add-part-tab';
  add.dataset.testid = 'part-tab-add';
  add.title = 'Add Part';
  add.setAttribute('aria-label', 'Add Part');
  add.textContent = '+';
  add.addEventListener('click', addPartToCurrentSong);
  elements.partTabs.replaceChildren(...tabs, full, add);
}

// E1: exactly one panel is on screen, and the inner strip is what says which.
function paintPanels() {
  const hasPlan = Boolean(editorState?.plan);
  const fullSong = selectedPanel === 'fullSong';
  elements.partEditor.hidden = !hasPlan || fullSong || !currentPart();
  elements.fullSongLayout.hidden = !hasPlan || !fullSong;
}

function openFullSong() {
  selectedPanel = 'fullSong';
  selectedActionId = undefined;
  render();
  elements.fullSongLayout.focus({ preventScroll: true });
}

function selectSongInArranger(songId) {
  if (!songId) return;
  // E1: clicking the Song you are already on is still "show me this Song", so
  // it comes back from Full Song even though nothing else moved.
  if (songId === selectedSongId) {
    if (selectedPanel === 'part') return;
    selectedPanel = 'part';
    render();
    return;
  }
  selectedPanel = 'part';
  selectedSongId = songId;
  selectedCardPartId = undefined;
  selectedPartId = currentSong()?.arrangement?.[0]?.partId;
  selectedActionId = undefined;
  selectedOccurrenceKey = undefined;
  render();
}

async function runRuntimeOperation(label, operation) {
  if (runtimeOperation) return runtimeOperation.promise;
  const pending = { label, phase: null };
  pending.promise = (async () => {
    try {
      return await operation();
    } catch (error) {
      await loadState().catch(() => {});
      // S3R walk: a refusal says what is wrong in words; timings are for a pass.
      // KR walk: recorded takes are said once, by the validation banner.
      if (occupiedTakes(error.payload)) {
        showNotice('');
        return undefined;
      }
      // A stale page (the Show started and it had not heard) can still press
      // PERFORM. The state reload above has locked the page; the lock is what
      // says so — no second toast.
      if (error.payload?.error === SHOW_ACTIVE_REFUSAL) {
        showNotice('');
        return undefined;
      }
      const readable = (error.payload?.details?.issues ?? []).some((issue) => readinessOf(issue));
      showNotice(readable ? preflightHeadline(error.payload) : error.message, 'error');
      return undefined;
    } finally {
      if (runtimeOperation === pending) runtimeOperation = null;
      render();
    }
  })();
  runtimeOperation = pending;
  showNotice(`${label}…`);
  renderTransport();
  return pending.promise;
}

function currentSong() {
  return editorState?.plan?.songs?.find(({ id }) => id === selectedSongId)
    ?? editorState?.plan?.songs?.[0]
    ?? null;
}

function currentPart() {
  return currentSong()?.parts.find((part) => part.id === selectedPartId) ?? null;
}

function currentAction() {
  return currentPart()?.actions.find((action) => action.id === selectedActionId) ?? null;
}

function openPart(partId, actionId) {
  selectedPanel = 'part';
  selectedCardPartId = partId;
  selectedPartId = partId;
  selectedActionId = actionId;
  selectedOccurrenceKey = undefined;
  render();
  if (actionId) selectActionAndFocus(actionId, { inspector: true });
}

function selectActionAndFocus(actionId, { inspector = false } = {}) {
  selectedActionId = actionId;
  // S3e: a block in a collapsed track's automation opens it, once.
  const selected = currentPart()?.actions.find(({ id }) => id === actionId);
  const owner = ['setParam', 'rampParam'].includes(selected?.type)
    && automationOwner(selected.target, currentSong().sources);
  if (owner && !groupOpen(currentSong().id, owner)) setGroupOpen(currentSong().id, owner, true);
  renderPartEditor();
  const block = elements.actionGrid.querySelector(`[data-action-id="${CSS.escape(actionId)}"]`);
  block?.focus();
  block?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  if (inspector) elements.inspector.scrollIntoView({ block: 'nearest' });
}

function partEntry(song, partId) {
  return song.arrangement.find((entry) => entry.partId === partId);
}

function assetDisplayLabel(song, alias) {
  const asset = song?.assets.find((candidate) => candidate.alias === alias);
  return editorState?.assets?.references?.[song?.id]?.[alias]?.resolvedLabel
    ?? asset?.label
    ?? alias;
}

function actionTarget(action) {
  if (action.key) return keyLabel(action.key);
  return action.loop
    ?? action.source
    ?? (action.asset ? assetDisplayLabel(currentSong(), action.asset) : undefined)
    ?? action.target
    ?? action.text
    ?? '';
}

function option(value, label = value, selected = false, disabled = false) {
  const element = document.createElement('option');
  element.value = value;
  element.textContent = label;
  element.selected = selected;
  element.disabled = disabled;
  return element;
}

function assignmentRow(labelText, control, testId) {
  const row = document.createElement('label');
  row.className = 'assignment-row';
  if (testId) row.dataset.testid = testId;
  const label = document.createElement('strong');
  label.textContent = labelText;
  row.append(label, control);
  return row;
}

function preparedLaneLabel(entry) {
  const kind = entry.type === 'midi' ? 'MIDI' : 'Audio';
  const ordinal = Number(entry.id.match(/(\d+)$/u)?.[1] ?? 0);
  if (entry.id.startsWith('loop-')) return `${kind} Loop ${ordinal}`;
  if (entry.id.startsWith('asset-')) return `Clip Lane ${ordinal}`;
  return sourceBankDisplayLabel(entry);
}

function stablePreparedLabel(entry) {
  const kind = entry.type === 'midi' ? 'MIDI' : 'Audio';
  const ordinal = Number(entry.id.match(/(\d+)$/u)?.[1] ?? 0);
  return `${kind} Source ${ordinal}`;
}

// Maintainer, 2026-09-18: a second lane on the same track is lettered — the
// original reads as A, so the copy is `<name> B`, then C, and so on.
function laneCopyName(base) {
  // A copy of "Loop 1 B" is "Loop 1 C", not "Loop 1 B B".
  const root = base.replace(/ [A-Z]$/u, '');
  for (let index = 1; ; index += 1) {
    const candidate = `${root} ${String.fromCharCode(65 + (index % 26))}${index >= 26 ? Math.floor(index / 26) : ''}`;
    if (uniqueLogicalAlias(candidate) === candidate) return candidate;
  }
}

function uniqueLogicalAlias(base) {
  const song = currentSong();
  const normalized = String(base || 'Untitled').trim() || 'Untitled';
  return chooseUniqueLogicalAlias(song, normalized);
}

function assetEntries() {
  return editorState?.assets?.catalogue?.entries ?? [];
}

function assetPreparedIds(song) {
  return new Map(song.assets.map((asset) => [asset.alias, asset.preparedId]));
}

function integerRange(start, end) {
  return Array.from({ length: Math.max(0, end - start + 1) }, (_, index) => start + index);
}

function warningChoices(selected, type) {
  const typeDefault = defaultWarningBars(type);
  const values = [...new Set([
    ...integerRange(0, 8),
    Number(selected),
  ].filter((value) => Number.isInteger(value) && value >= 0))].sort((left, right) => left - right);
  return values.map((value) => ({
    value,
    label: `${value} bar${value === 1 ? '' : 's'}${value === typeDefault ? ' (default)' : ''}`,
  }));
}

function uniquePartId(base) {
  const ids = new Set(currentSong().parts.map((part) => part.id));
  let suffix = 1;
  let candidate = base;
  while (ids.has(candidate)) candidate = `${base}-${++suffix}`;
  return candidate;
}

function uniqueSongId(base = 'song') {
  // F12g: song ids are unique across the whole library, not just this set.
  const ids = new Set((editorState?.library?.songs ?? editorState?.plan?.songs ?? []).map((song) => song.id));
  let suffix = ids.size + 1;
  let candidate = `${base}-${suffix}`;
  while (ids.has(candidate)) candidate = `${base}-${++suffix}`;
  return candidate;
}

function uniqueActionId(base) {
  const ids = new Set(currentPart().actions.map((action) => action.id));
  let suffix = 1;
  let candidate = base;
  while (ids.has(candidate)) candidate = `${base}-${++suffix}`;
  return candidate;
}

function execute(command) {
  const run = async () => {
    // Every plan edit comes through here: the lock's last line. It says why
    // and resolves quietly (callers `void` it; a rejection would go unheard).
    if (editingLocked()) {
      renderedSectionKeys.clear();
      paintGeneration += 1;
      showNotice(SHOW_LOCK_TEXT, 'error');
      return undefined;
    }
    try {
      const payload = await request('/editor/command', { body: { command } });
      acceptEditorState(payload.editor);
      showNotice('Saved to this Arranger instance');
      return payload.editor;
    } catch (error) {
      // S3a: the page may show an edit the runtime refused; the next frame repaints.
      renderedSectionKeys.clear();
      paintGeneration += 1;
      showNotice(error.message, 'error');
      throw error;
    }
  };
  const result = editorCommandQueue.then(run, run);
  editorCommandQueue = result.catch(() => undefined);
  return result;
}

async function historyAction(action) {
  if (editingLocked()) return;
  try {
    const payload = await request(`/editor/${action}`);
    acceptEditorState(payload.editor);
    showNotice(action === 'undo' ? 'Undid last edit' : 'Redid edit');
  } catch (error) {
    showNotice(error.message, 'error');
  }
}

function labeledNumber(label, value, testId) {
  const wrapper = document.createElement('label');
  wrapper.className = 'field';
  wrapper.textContent = label;
  const input = document.createElement('input');
  input.type = 'number';
  input.min = '1';
  input.step = '1';
  input.value = String(value);
  if (testId) input.dataset.testid = testId;
  wrapper.append(input);
  return { wrapper, input };
}

// S2d: a key is `Root Scale` as Live's control bar shows it. One pair of
// pickers serves the Song header and the Part chip: the root select's blank
// entry means "no key, leave the Set alone" and disables the scale select;
// choosing a root with no scale yet starts from Major. The names come from
// core/model/key.js, the one list the schema and the bridge share.
function fillKeyPickers(rootSelect, scaleSelect, key, { allowNone = true } = {}) {
  rootSelect.replaceChildren(
    ...(allowNone ? [option('', 'None', !key)] : []),
    ...PITCH_CLASSES.map((root) => option(root, root, key?.root === root)),
  );
  scaleSelect.replaceChildren(
    ...LIVE_SCALE_NAMES.map((scale) => option(scale, scale, key?.scale === scale)),
  );
  setPaintedDisabled(scaleSelect, !key);
}

function keyFromPickers(rootSelect, scaleSelect) {
  if (!rootSelect.value) return null;
  return { root: rootSelect.value, scale: scaleSelect.value || 'Major' };
}

// The Part chip's override: nothing but a small "Key" button until one is
// set; then the pickers and a clear. Adding one starts from the Song's key.
function renderPartKey(song, part) {
  const row = document.createElement('div');
  row.className = 'part-key';
  row.dataset.testid = `part-key-${part.id}`;
  if (!part.key) {
    const add = document.createElement('button');
    add.type = 'button';
    add.className = 'part-key-add';
    add.dataset.testid = `part-key-add-${part.id}`;
    add.title = 'Override the Song key for this Part';
    add.textContent = 'Key';
    add.addEventListener('click', () => void execute({
      type: 'setPartKey', songId: song.id, partId: part.id,
      key: song.key ? { ...song.key } : { root: 'C', scale: 'Major' },
    }));
    row.append(add);
    return row;
  }
  const label = document.createElement('span');
  label.className = 'part-key-label';
  label.textContent = 'Key';
  const root = document.createElement('select');
  root.dataset.testid = `part-key-root-${part.id}`;
  root.setAttribute('aria-label', `${part.name} key root`);
  const scale = document.createElement('select');
  scale.dataset.testid = `part-key-scale-${part.id}`;
  scale.setAttribute('aria-label', `${part.name} key scale`);
  fillKeyPickers(root, scale, part.key, { allowNone: false });
  const commit = () => void execute({
    type: 'setPartKey', songId: song.id, partId: part.id, key: keyFromPickers(root, scale),
  });
  root.addEventListener('change', commit);
  scale.addEventListener('change', commit);
  const clear = document.createElement('button');
  clear.type = 'button';
  clear.className = 'part-key-clear';
  clear.dataset.testid = `part-key-clear-${part.id}`;
  clear.title = 'Follow the Song key';
  clear.textContent = '×';
  clear.addEventListener('click', () => void execute({
    type: 'setPartKey', songId: song.id, partId: part.id, key: null,
  }));
  row.append(label, root, scale, clear);
  return row;
}


async function dependencySafeDelete(command, dependencyCode, label) {
  try {
    await execute(command);
  } catch (error) {
    if (error.payload?.error !== dependencyCode) return;
    if (!window.confirm(`${label} is used by Song actions. Delete it and every referencing action?`)) return;
    await execute({ ...command, cascade: true });
  }
}

// Maintainer, 2026-09-18: a rig track this Song does not use is a dimmed card with
// a +, which adds a lane on it (K7: a Source with no Loop, such as a kit
// played live). A REC or MONITOR dropped on its lane does the same.
function unusedTrackCard(song, entry) {
  const card = document.createElement('article');
  card.className = 'entity-card';
  card.dataset.testid = `unused-track-${entry.id}`;
  card.dataset.kind = entry.type;
  card.dataset.unused = 'true';
  const heading = document.createElement('div');
  heading.className = 'entity-heading';
  const name = document.createElement('span');
  name.className = 'entity-name';
  name.textContent = bankCardName(entry);
  const badge = document.createElement('span');
  badge.className = 'status-badge';
  badge.textContent = stablePreparedLabel(entry).replace(' Source', '');
  const add = document.createElement('button');
  add.type = 'button';
  add.className = 'icon-button';
  add.dataset.testid = `add-song-source-${entry.id}`;
  add.textContent = '+';
  add.title = 'Add a lane on this track';
  add.setAttribute('aria-label', `Add a lane on ${bankCardName(entry)}`);
  add.addEventListener('click', () => {
    void execute({
      type: 'addSource',
      songId: song.id,
      source: {
        alias: uniqueLogicalAlias(bankSourceName(entry) ?? stablePreparedLabel(entry)),
        type: entry.type,
        sourceBankId: entry.id,
        loops: [],
      },
    });
  });
  heading.append(name, badge, add);
  card.append(heading);
  return card;
}

function sourceEditorRow(song, source, rig, analysis) {
  const row = document.createElement('article');
  row.className = 'entity-card';
  row.dataset.testid = `source-assignment-${source.alias}`;
  row.dataset.kind = source.type;
  const heading = document.createElement('div');
  heading.className = 'entity-heading';
  // T6 (maintainer at the rig, 2026-09-10): one name. A Song Source shows its Bank
  // entry's name unless renamed on purpose; typing another name is that
  // rename, and typing the Bank name back returns it to following.
  const bankEntry = rig.sourceBank.find(({ id }) => id === source.sourceBankId);
  const shownName = shownSourceName(source, bankEntry);
  const name = document.createElement('input');
  name.type = 'text';
  name.value = shownName;
  name.dataset.testid = `source-name-${source.alias}`;
  name.dataset.nameOrigin = source.renamed === true ? 'renamed' : bankSourceName(bankEntry) ? 'bank'
    : observedSourceEntry(source.sourceBankId)?.device?.name ? 'device' : 'alias';
  name.title = 'Edit name — a new name here stays this Source\'s own; the shared name follows Inputs';
  name.setAttribute('aria-label', `${source.alias} name`);
  name.addEventListener('change', () => {
    if (!name.value.trim() || name.value === shownName) return;
    void execute({ type: 'renameSource', songId: song.id, source: source.alias, alias: name.value });
  });
  const badge = document.createElement('span');
  badge.className = 'status-badge';
  badge.textContent = stablePreparedLabel(bankEntry ?? { type: source.type, id: source.sourceBankId ?? '' }).replace(' Source', '');
  heading.append(name, badge);
  // Maintainer, 2026-09-18: the type badge and the duplicate/delete icons sit on
  // the title row; the card is one column of short rows.

  const bank = document.createElement('select');
  // KR walk (maintainer, 2026-09-15): this select had no label, and it is the one
  // that decides which Rig track — and so which instrument — the Source plays
  // and records on.
  bank.setAttribute('aria-label', `${source.alias} input`);
  bank.title = 'The Input this Source plays and records on';
  bank.append(...rig.sourceBank.filter(({ type }) => type === source.type).map((entry) => option(
    entry.id,
    bankCardName(entry) === stablePreparedLabel(entry)
      ? stablePreparedLabel(entry)
      : `${bankCardName(entry)} · ${stablePreparedLabel(entry)}`,
    entry.id === source.sourceBankId,
  )));
  bank.addEventListener('change', () => void execute({
    type: 'setSourceAssignment', songId: song.id, source: source.alias,
    sourceBankId: bank.value, laneIds: [],
  }));
  const track = assignmentRow('Input', bank, `source-track-row-${source.alias}`);
  // The change throws away a hand-picked loop lane (Advanced assignment), so
  // it is said where the change is made — and only where there is one to lose.
  if (source.laneIds?.length) {
    const note = document.createElement('p');
    note.className = 'entity-meta';
    note.dataset.testid = `source-track-note-${source.alias}`;
    note.textContent = 'Changing this clears the hand-picked loop lane · the loops stay';
    track.append(note);
  }

  // K7 (maintainer, 2026-09-15): one sound picker, filled with what the Rack on the
  // Source's track offers — its chains (S2c), its variations by the saved
  // Set's names (K5), or both as two groups, where choosing one kind clears
  // the other. Blank is "Current selection": nothing is written, so a layered
  // Rack plays as built. No picker where the Rack offers neither and the Song
  // names nothing. A chain or variation the Rack no longer holds stays
  // selected, greyed, with the words preflight refuses with.
  const soundControls = [];
  {
    const observed = observedSourceEntry(source.sourceBankId);
    const trackAlias = observed?.trackAlias
      ?? rig.sourceBank.find(({ id }) => id === source.sourceBankId)?.trackAlias
      ?? source.sourceBankId;
    const chains = source.type === 'midi' && Array.isArray(observed?.rack?.chains) ? observed.rack.chains : [];
    const reading = observed?.variations ?? null;
    const labels = reading?.hasMacroMappings && Array.isArray(reading.labels) ? reading.labels : [];
    const authoredSound = typeof source.sound === 'string' && source.sound ? source.sound : null;
    const authoredVariation = Number.isInteger(source.variation) ? source.variation : null;
    const soundMissing = authoredSound !== null && !chains.includes(authoredSound);
    const variationMissing = authoredVariation !== null && authoredVariation >= labels.length;
    if (chains.length || labels.length || authoredSound !== null || authoredVariation !== null) {
      const current = authoredSound !== null ? `chain:${authoredSound}`
        : authoredVariation !== null ? `variation:${authoredVariation}` : '';
      const sound = document.createElement('select');
      sound.dataset.testid = `source-sound-${source.alias}`;
      sound.setAttribute('aria-label', `${source.alias} sound`);
      sound.title = reading && !reading.savedNames && labels.length
        ? 'Chain or variation (save the Set to see variation names)'
        : 'Chain or variation this Song plays';
      sound.append(option('', 'Current selection', current === ''));
      const group = (label, entries) => {
        const element = document.createElement('optgroup');
        element.label = label;
        element.append(...entries);
        return element;
      };
      const chainOptions = chains.map((chain) => option(`chain:${chain}`, chain, current === `chain:${chain}`));
      if (soundMissing) chainOptions.push(option(`chain:${authoredSound}`, `${authoredSound} — missing`, true));
      const variationOptions = labels.map((label, index) => option(`variation:${index}`, label, current === `variation:${index}`));
      if (variationMissing) {
        variationOptions.push(option(`variation:${authoredVariation}`, `Variation ${authoredVariation + 1} — missing`, true));
      }
      const grouped = chainOptions.length && variationOptions.length;
      if (grouped) sound.append(group('Chains', chainOptions), group('Variations', variationOptions));
      else sound.append(...chainOptions, ...variationOptions);
      sound.dataset.missing = String(soundMissing || variationMissing);
      sound.addEventListener('change', () => void (async () => {
        const [kind, ...rest] = sound.value.split(':');
        const value = rest.join(':');
        const chain = kind === 'chain' ? value : '';
        const variation = kind === 'variation' ? Number(value) : null;
        // KR walk: one track plays one thing per Song. A second Source on this
        // track naming something else is refused here, not compiled into a
        // transition that recalls both and keeps the last.
        const clash = trackSoundClash(song, source, { sound: chain || null, variation });
        if (clash) {
          showNotice(clash, 'error');
          sound.value = current;
          return;
        }
        if ((authoredSound ?? '') !== chain) {
          await execute({ type: 'setSourceSound', songId: song.id, source: source.alias, sound: chain });
        }
        if (authoredVariation !== variation) {
          await execute({ type: 'setSourceVariation', songId: song.id, source: source.alias, variation });
        }
      })());
      soundControls.push(assignmentRow('Sound', sound, `source-sound-row-${source.alias}`));
    } else if (source.type === 'midi') {
      // Maintainer, 2026-09-18 (rig walk): every MIDI lane card has the Sound row,
      // so the cards line up whether or not the track's Rack offers chains.
      // With nothing to choose the row is there, greyed, saying what it says.
      const sound = document.createElement('select');
      sound.dataset.testid = `source-sound-${source.alias}`;
      sound.setAttribute('aria-label', `${source.alias} sound`);
      sound.title = 'This track\'s Rack offers no chains or variations';
      sound.disabled = true;
      sound.append(option('', 'Current selection', true));
      soundControls.push(assignmentRow('Sound', sound, `source-sound-row-${source.alias}`));
    }
    const warning = (testid, status, text) => {
      const element = document.createElement('p');
      element.className = 'entity-meta sound-warning';
      element.dataset.testid = testid;
      element.dataset.status = status;
      element.textContent = text;
      return element;
    };
    if (soundMissing) {
      soundControls.push(warning(`source-sound-${source.alias}-warning`, 'sound_missing', soundMissingText(trackAlias, authoredSound)));
    }
    if (variationMissing) {
      soundControls.push(warning(`source-variation-${source.alias}-warning`, 'variation_missing', variationMissingText(trackAlias, authoredVariation)));
    }
  }

  const shared = song.sources.filter(({ sourceBankId }) => sourceBankId === source.sourceBankId).length;
  // Maintainer, 2026-09-18: the lane count is one line under the section title.

  // Maintainer, 2026-09-18: no loop list — a loop is renamed in the block's
  // inspector and retired with its REC.

  const actions = document.createElement('div');
  actions.className = 'entity-actions';
  const duplicate = document.createElement('button');
  duplicate.type = 'button';
  duplicate.className = 'icon-button';
  duplicate.textContent = '⧉';
  duplicate.title = 'Add a second lane on this track';
  // Maintainer, 2026-09-18: every lane takes one of the rig's loop lanes (four
  // audio, eight MIDI since 2026-09-19); past that the plan is invalid, so
  // the button stops.
  {
    const capacity = analysis?.capacity?.topology?.loopCapacity?.[source.type];
    const used = song.sources.filter(({ type }) => type === source.type).length;
    if (Number.isInteger(capacity) && used >= capacity) {
      duplicate.disabled = true;
      duplicate.title = `No ${source.type === 'midi' ? 'MIDI' : 'audio'} loop lane free · ${used} of ${capacity} used`;
    }
  }
  duplicate.setAttribute('aria-label', 'Duplicate');
  duplicate.addEventListener('click', () => void execute({
    type: 'duplicateSource', songId: song.id, source: source.alias,
    alias: laneCopyName(shownName),
  }));
  const remove = document.createElement('button');
  remove.type = 'button';
  remove.className = 'icon-button delete';
  remove.textContent = '×';
  remove.title = 'Delete';
  remove.setAttribute('aria-label', 'Delete');
  remove.addEventListener('click', () => void dependencySafeDelete({
    type: 'deleteSource', songId: song.id, source: source.alias,
  }, 'command.source_in_use', source.alias));
  actions.append(duplicate, remove);

  const advanced = document.createElement('details');
  advanced.className = 'advanced-details';
  const summary = document.createElement('summary');
  summary.textContent = 'Advanced assignment';
  const detail = document.createElement('p');
  detail.textContent = source.laneIds?.length
    ? `Pinned: ${source.laneIds.join(', ')}`
    : 'Resolved automatically at compile/preflight time.';
  advanced.append(summary, detail);
  heading.append(actions);
  row.append(heading, track, ...soundControls, advanced);
  return row;
}

// A3 (maintainer, 2026-09-22): "remapping should happen across all Songs and not
// need one at a time." The Set-wide remap is the default; This Song only is
// the exception. The count comes from the same rule the command applies.
function songsSharingAsset(asset) {
  return (editorState?.plan?.songs ?? []).filter((candidate) => candidate.assets.some((other) => (
    other.alias === asset.alias
    || (asset.preparedId !== undefined && other.preparedId === asset.preparedId)
  ))).length;
}

async function remapAsset(song, asset, entry, { thisSongOnly = false } = {}) {
  const songs = thisSongOnly ? 1 : songsSharingAsset(asset);
  await execute({
    type: 'setAssetAssignment', songId: song.id, asset: asset.alias,
    ...(thisSongOnly ? {} : { scope: 'set' }),
    laneId: entry.laneId, slot: entry.slot, preparedId: entry.id,
    label: entry.label,
    ...(entry.fileIdentitySupported ? { fileIdentity: entry.fileIdentity } : {}),
  });
  showNotice(`${asset.alias} remapped to ${entry.label} in ${songs} Song${songs === 1 ? '' : 's'}`);
}

// The catalogue entry that is this Asset's own media: the same file first,
// then the clip named for it. Never "whatever is in its slot now" - that is
// how a changed slot got remapped onto (2026-09-22).
function assetRemapDefault(asset, entries) {
  if (asset.fileIdentity !== undefined) {
    const sameFile = entries.find((entry) => (
      entry.fileIdentitySupported && sameAssetMedia(asset.fileIdentity, entry.fileIdentity)
    ));
    if (sameFile) return sameFile;
  }
  const names = [asset.label, asset.alias].filter(Boolean);
  return entries.find((entry) => names.includes(entry.label)) ?? null;
}

const ASSET_STATUS_WORDS = Object.freeze({
  ready: 'ready',
  missing: 'missing',
  changed: 'different clip in its slot',
  identity_unavailable: 'file not checkable',
});

function renderAssets(song, rig) {
  const assetsState = editorState?.assets ?? { status: 'not_scanned' };
  const entries = assetEntries();
  const preparedIds = assetPreparedIds(song);
  const aliasesById = new Map([...preparedIds].map(([alias, id]) => [id, alias]));
  // E2 (maintainer, 2026-09-15: "gibberish"): the status, the generation counter and
  // the deletion promise are gone from over the lanes. `generation` is an
  // internal counter and the promise belongs in docs.
  const cards = [];
  for (const lane of rig.assetLanes) {
    const card = document.createElement('article');
    card.className = 'asset-lane-card';
    card.dataset.testid = `asset-lane-${lane.id}`;
    card.dataset.kind = 'asset';
    const heading = document.createElement('strong');
    heading.textContent = preparedLaneLabel(lane);
    const laneEntries = entries.filter(({ laneId }) => laneId === lane.id);
    card.append(heading);
    if (!laneEntries.length) {
      const empty = document.createElement('p');
      empty.className = 'entity-meta';
      // E2 (maintainer, 2026-09-15): eight lanes repeating one sentence, when the
      // lane is simply empty.
      empty.textContent = '—';
      card.append(empty);
    }
    for (const entry of laneEntries) {
      const item = document.createElement('div');
      item.className = 'asset-entry';
      item.dataset.testid = `asset-entry-${entry.id}`;
      const description = document.createElement('span');
      const alias = aliasesById.get(entry.id);
      description.textContent = `${entry.label} · slot ${entry.slot + 1} · ${alias ? `Ready as ${alias}` : 'Unreferenced'}`;
      item.append(description);
      card.append(item);
    }
    cards.push(card);
  }

  const references = [];
  for (const asset of song.assets) {
    const reference = document.createElement('article');
    reference.className = 'asset-reference';
    reference.dataset.testid = `asset-assignment-${asset.alias}`;
    // A6 (2026-09-22, at the rig): the card said "ready" for an Asset the
    // runtime had refused. The status is the runtime's reconciliation of the
    // last scan; with no scan to go on, it says so rather than guess ready.
    const status = ASSET_STATUS_WORDS[
      editorState?.assets?.references?.[song.id]?.[asset.alias]?.status
    ] ?? (entries.length ? 'not checked' : 'missing');
    const label = document.createElement('strong');
    label.textContent = `${asset.alias} · ${status}`;
    const select = document.createElement('select');
    select.setAttribute('aria-label', `${asset.alias} remap target`);
    // A2 (2026-09-22, at the rig): the picker opened on whatever clip sat in
    // the Asset's slot - FeelTight, after the slot's clip changed - so Remap on
    // "Lupe · ready" rebound the Song to a different loop. It opens on the clip
    // that IS this Asset (same file, then same name); when none is, it asks.
    const current = assetRemapDefault(asset, entries);
    if (!current) select.append(option('', 'Choose a clip…', true, true));
    select.append(...entries.map((entry) => option(
      entry.id, `${entry.label} · ${preparedLaneLabel(rig.assetLanes.find(({ id }) => id === entry.laneId))} / slot ${entry.slot + 1}`,
      entry.id === current?.id,
    )));
    const remap = document.createElement('button');
    remap.type = 'button';
    remap.textContent = 'Remap';
    remap.disabled = entries.length === 0 || !current;
    select.addEventListener('change', () => { remap.disabled = !select.value; });
    const onlyHere = document.createElement('label');
    onlyHere.className = 'asset-remap-scope';
    const onlyHereBox = document.createElement('input');
    onlyHereBox.type = 'checkbox';
    onlyHere.append(onlyHereBox, ' This Song only');
    remap.addEventListener('click', () => {
      const entry = entries.find(({ id }) => id === select.value);
      if (entry) void remapAsset(song, asset, entry, { thisSongOnly: onlyHereBox.checked }).catch(() => {});
    });
    reference.append(label, select, remap);
    if (songsSharingAsset(asset) > 1) reference.append(onlyHere);
    references.push(reference);
  }
  elements.assetBank.replaceChildren(...cards);
  elements.songAssets.replaceChildren(...references);
  if (!references.length) elements.songAssets.textContent = 'No prerecorded clips used by this Song yet.';
}

function renderRigEditor(song) {
  const rig = editorState?.plan?.rig;
  const analysis = editorState?.analysis;
  // Maintainer, 2026-09-18: the Rig Profile picker and the capacity line are gone.
  // The picker only ever listed the plan's one profile; the capacity analysis
  // still runs (editor-analysis.js) and reaches the validation findings.
  const inputsHead = document.createElement('div');
  inputsHead.className = 'input-row input-head';
  inputsHead.append(...['Input', 'Name', 'Sound in Live', 'From', 'Channel', 'Status'].map((label) => {
    const column = document.createElement('span');
    column.textContent = label;
    return column;
  }));
  elements.sourceBank.replaceChildren(inputsHead, ...(rig?.sourceBank ?? []).map((entry) => {
    const card = document.createElement('article');
    card.className = 'prepared-card';
    card.dataset.testid = `source-bank-${entry.id}`;
    card.dataset.kind = entry.type;
    // Maintainer, 2026-12-11 (layout B): one line per Input. The title that echoed
    // the name box is gone; the row starts with the Input's fixed name, then
    // the name box, then the sound Live reports on its track.
    card.classList.add('input-row');
    const chipText = stablePreparedLabel(entry).replace(' Source', '');
    const chip = document.createElement('span');
    chip.className = 'input-chip';
    chip.textContent = chipText;
    chip.title = entry.trackAlias;
    const deviceName = String(namedEntry(entry).deviceName ?? '').trim();
    const sound = document.createElement('div');
    sound.className = 'input-sound';
    sound.dataset.testid = `source-sound-${entry.id}`;
    const soundName = document.createElement(deviceName ? 'strong' : 'span');
    soundName.textContent = deviceName || '—';
    sound.append(soundName);
    // K7's tag survives only where it says more than the chip does.
    const tagText = sourceBankTag(entry, observedSourceEntry(entry.id));
    if (!['MIDI', 'Audio'].includes(tagText)) {
      const tag = document.createElement('span');
      tag.className = 'source-tag';
      tag.dataset.testid = `source-tag-${entry.id}`;
      tag.textContent = tagText;
      sound.append(tag);
    }
    const prepared = document.createElement('input');
    prepared.type = 'text';
    prepared.value = entry.preparedState ?? '';
    // E2 (maintainer, 2026-09-15): it is a label, and says so. The aria-label follows
    // the card's name rather than the raw id, which is what K7 stopped showing.
    prepared.placeholder = deviceName || 'Name';
    prepared.dataset.testid = `source-label-${entry.id}`;
    prepared.setAttribute('aria-label', `${chipText} name`);
    prepared.addEventListener('change', () => void execute({
      type: 'updateSourceBank', sourceBankId: entry.id,
      patch: { preparedState: prepared.value },
    }));
    const observed = editorState?.sources?.entries?.find(({ id }) => id === entry.id);
    // E2 (the maintainer's call, 2026-09-15): the Rack's chain list (S2b) and variation
    // list (K5) are gone from the card. The tag already says the count
    // (`Kit · 9`, `Chains · 9`), so the names added length without adding an
    // answer. He was offered moving them behind Advanced assignment instead
    // and chose removal, knowing they appear nowhere else in the editor.
    const authoredRoute = entry.captureInputRouting ?? entry.inputRouting ?? '';
    const availableRoutes = observed?.availableInputRoutings ?? [];
    const authoredAvailable = availableRoutes.includes(authoredRoute);
    const customSelected = Boolean(authoredRoute) && !authoredAvailable;
    const route = document.createElement('select');
    route.setAttribute('aria-label', `${entry.id} capture input`);
    route.append(option('', 'Choose…', !authoredRoute));
    for (const inputRouting of [...new Set(availableRoutes)]) {
      const policy = classifyCaptureInputRoute(inputRouting, {
        availableInputRoutings: availableRoutes,
      });
      if (!inputRouting || inputRouting === 'No Input') continue;
      route.append(option(
        inputRouting,
        policy.knownIncompatible ? `${inputRouting} — incompatible` : inputRouting,
        authoredRoute === inputRouting,
        !policy.selectable,
      ));
    }
    route.append(option('__custom__', 'Custom…', customSelected));
    const customRoute = document.createElement('input');
    customRoute.type = 'text';
    customRoute.className = 'capture-route-custom';
    customRoute.value = customSelected ? authoredRoute : '';
    customRoute.placeholder = 'Type the exact Live route';
    customRoute.hidden = !customSelected;
    customRoute.setAttribute('aria-label', `${entry.id} capture input custom`);
    route.addEventListener('change', () => {
      const custom = route.value === '__custom__';
      customRoute.hidden = !custom;
      if (custom) {
        customRoute.value = customSelected ? authoredRoute : '';
        customRoute.focus();
        return;
      }
      void execute({
        type: 'updateSourceBank', sourceBankId: entry.id,
        patch: { captureInputRouting: route.value },
      });
    });
    customRoute.addEventListener('change', () => void execute({
      type: 'updateSourceBank', sourceBankId: entry.id,
      patch: { captureInputRouting: customRoute.value },
    }));
    // V5: the channel gets the same treatment as the route above. Live already
    // enumerates it (`available_input_routing_channels` -> the bridge ->
    // `availableInputSubRoutings`), and the editor used to throw that list away
    // and ask the performer to type the name exactly — a free-text box sitting
    // under a populated dropdown, which reads as a dropdown that is broken.
    //
    // Blank stays a real choice, not an unfilled field: every readiness check
    // guards on `Boolean(effectiveBank.captureInputSubRouting)`, so "Any
    // channel" must remain selectable and must remain the default.
    // S2R walk fix 4: the match is the runtime's own (`inputSubRoutingMatches`,
    // which reads a legacy `Input 1` as Live's `1`), not a raw string compare —
    // the editor was the one consumer that compared raw, so a stored value the
    // runtime accepted still fell to Custom… here.
    //
    // T6 (maintainer at the rig, 2026-09-10): Live lists channels only for the input
    // a track holds NOW, and at Ready a Source sits gated on No Input, so the
    // list came back empty and a stored channel fell to Custom…. A MIDI Source
    // never asks: its vocabulary is fixed (All Channels, Ch. 1–16, pinned
    // against Live by the conformance suite) and the picker sits under
    // Advanced assignment. An audio Source keeps Live's list, and an empty
    // list is "not known", so the stored channel stays selected.
    const midi = entry.type === 'midi';
    const authoredChannel = entry.captureInputSubRouting ?? '';
    const availableChannels = midi
      ? [...MIDI_CAPTURE_CHANNELS]
      : [...new Set((observed?.availableInputSubRoutings ?? [])
        .map((channel) => String(channel ?? '').trim())
        .filter(Boolean))];
    const matchedChannel = authoredChannel
      ? availableChannels.find((channel) => inputSubRoutingMatches(channel, authoredChannel))
      : undefined;
    const channelsUnknown = !midi && availableChannels.length === 0;
    const channelIsCustom = Boolean(authoredChannel) && matchedChannel === undefined
      && !midi && !channelsUnknown;
    const subroute = document.createElement('select');
    subroute.setAttribute('aria-label', `${entry.id} capture subroute`);
    subroute.append(option('', 'Any', !authoredChannel));
    for (const channel of availableChannels) {
      subroute.append(option(channel, channel, matchedChannel === channel));
    }
    if (authoredChannel && matchedChannel === undefined && (midi || channelsUnknown)) {
      subroute.append(option(
        authoredChannel,
        midi ? `${authoredChannel} — not a Live MIDI channel` : authoredChannel,
        true,
      ));
    }
    if (!midi) subroute.append(option('__custom__', 'Custom…', channelIsCustom));
    const customChannel = document.createElement('input');
    customChannel.type = 'text';
    customChannel.className = 'capture-route-custom';
    customChannel.value = channelIsCustom ? authoredChannel : '';
    customChannel.placeholder = 'Type the exact Live input channel';
    customChannel.hidden = !channelIsCustom;
    customChannel.setAttribute('aria-label', `${entry.id} capture subroute custom`);
    subroute.addEventListener('change', () => {
      const custom = subroute.value === '__custom__';
      customChannel.hidden = !custom;
      if (custom) {
        customChannel.value = channelIsCustom ? authoredChannel : '';
        customChannel.focus();
        return;
      }
      void execute({
        type: 'updateSourceBank', sourceBankId: entry.id,
        patch: { captureInputSubRouting: subroute.value },
      });
    });
    customChannel.addEventListener('change', () => void execute({
      type: 'updateSourceBank', sourceBankId: entry.id,
      patch: { captureInputSubRouting: customChannel.value },
    }));
    const ready = document.createElement('span');
    ready.className = 'entity-meta';
    ready.dataset.status = observed?.status ?? 'not_scanned';
    // E6: an entry nobody declared may still be carrying something — a name,
    // a device, an input Live reports. It says so instead of refusing Start.
    ready.textContent = observed?.advisory ?? sourceReadinessText({
      ...entry,
      status: observed?.status,
      actualType: observed?.actualType,
      observedInputRouting: observed?.observedInputRouting,
    });
    if (observed?.advisory) ready.dataset.advisory = 'true';
    // The Channel column is always there, so a MIDI Input's channel no longer
    // hides under "Advanced assignment".
    const cell = (label, ...children) => {
      const box = document.createElement('div');
      box.className = 'input-cell';
      box.dataset.col = label;
      box.append(...children);
      return box;
    };
    card.append(
      cell('Input', chip),
      cell('Name', prepared),
      cell('Sound in Live', sound),
      cell('From', route, customRoute),
      cell('Channel', ...(midi ? [subroute] : [subroute, customChannel])),
      cell('Status', ready),
    );
    return card;
  }));

  elements.sourceAssignments.replaceChildren(...(song ? (rig?.sourceBank ?? []) : []).flatMap((entry) => (
    song.sources.some(({ sourceBankId }) => sourceBankId === entry.id)
      ? song.sources.filter(({ sourceBankId }) => sourceBankId === entry.id).map((source) => sourceEditorRow(song, source, rig, analysis))
      : [unusedTrackCard(song, entry)]
  )));
  if (!elements.sourceAssignments.children.length) {
    elements.sourceAssignments.textContent = 'No Sources in this song.';
  }
  renderAssets(song, rig);
}

function deduplicateFindings(findings) {
  const identities = new Set();
  return findings.filter((finding) => {
    const identity = finding.issueId ?? JSON.stringify([
      finding.code, finding.songId, finding.partId, finding.actionId, finding.message,
    ]);
    if (identities.has(identity)) return false;
    identities.add(identity);
    return true;
  });
}

// 2026-09-20: a plan finding used to read
// `rig.capture_route_missing · $.rig.sourceBank[9].captureInputSubRouting: …`.
// A performer cannot know that `sourceBank[9]` is the card headed MIDI Source
// 6. Resolve the path to the name on the card; say nothing rather than print
// the path.
function planFindingSubject(finding) {
  const index = /\$\.rig\.sourceBank\[(\d+)\]/u.exec(finding?.path ?? '')?.[1];
  if (index === undefined) return '';
  const entry = editorState?.plan?.rig?.sourceBank?.[Number(index)];
  return entry ? bankCardName(entry) : '';
}

function findingLocation(finding) {
  return [
    finding.songName ? `Song ${finding.songName}` : '',
    finding.partName ? `Part ${finding.partName}` : '',
  ].filter(Boolean).join(' · ');
}

// The maintainer at the rig, 2026-09-23: "SONG GUITAR SONG · PART KEY CHANGE · DEGREES
// NEED A KEY…" told him nothing. A finding on a block reads as a path to
// it — Song › Part › the block by its own words — then the reason, and the
// whole line opens the block.
function renderFindingText(button, finding) {
  const song = editorState?.plan?.songs?.find(({ id }) => id === finding.songId);
  const part = song?.parts?.find(({ id }) => id === finding.partId);
  const action = part?.actions?.find(({ id }) => id === finding.actionId);
  const crumbs = [
    finding.songName ?? song?.name,
    finding.partName ?? part?.name,
    action ? `${LOAD_ACTION_WORDS[action.type] ?? action.type} ${blockLabel(action, { assetLabel: (alias) => assetDisplayLabel(song, alias) })}` : '',
  ].filter(Boolean);
  crumbs.forEach((crumb, index) => {
    if (index) {
      const sep = document.createElement('span');
      sep.className = 'finding-sep';
      sep.textContent = '›';
      button.append(sep);
    }
    const name = document.createElement('b');
    name.textContent = crumb;
    button.append(name);
  });
  const reason = document.createElement('span');
  reason.textContent = `${crumbs.length ? ' — ' : ''}${finding.message}`;
  button.append(reason);
  button.title = action ? 'Open this block' : part ? 'Open this Part' : 'Open this Song';
}

function openValidationFinding(finding) {
  const song = editorState?.plan?.songs?.find(({ id }) => id === finding.songId);
  if (!song) return;
  selectedPanel = 'part';
  selectedSongId = song.id;
  selectedCardPartId = finding.partId;
  selectedPartId = song.parts.some(({ id }) => id === finding.partId)
    ? finding.partId
    : song.arrangement?.[0]?.partId;
  selectedActionId = finding.actionId;
  selectedOccurrenceKey = undefined;
  render();
  const action = finding.actionId
    ? elements.actionGrid.querySelector(`[data-action-id="${CSS.escape(finding.actionId)}"]`)
    : null;
  const part = finding.partId
    ? document.querySelector(`[data-part-id="${CSS.escape(finding.partId)}"]`)
    : null;
  (action ?? part ?? elements.songArranger).scrollIntoView({ block: 'center', inline: 'nearest' });
  action?.focus();
}

function friendlyDetailLabel(key) {
  return {
    actionId: 'Action',
    id: 'Source',
    sourceId: 'Source',
    songId: 'Song',
    track: 'Track',
    trackAlias: 'Track',
  }[key] ?? key.replaceAll('_', ' ').replace(/([a-z])([A-Z])/gu, '$1 $2')
    .replace(/^./u, (letter) => letter.toUpperCase());
}

function friendlyDetailValue(key, value) {
  if (key === 'status') {
    return String(value).replaceAll('_', ' ').replace(/^./u, (letter) => letter.toUpperCase());
  }
  if (typeof value === 'boolean') return value ? 'Yes' : 'No';
  if (typeof value === 'number' && !Number.isInteger(value)) return String(Math.round(value * 100) / 100);
  return String(value);
}

// P6: one wording for Source readiness, shared by the Source Bank card and the
// preflight failure panel.
//
// The panel used to render every source-readiness issue as
// `${issue.code} · ${issue.message}` — fields these issues do not carry — so a
// source_preflight_stale failure showed one identical, information-free
// "preflight · Preflight finding" bullet per issue. On 2026-09-05 that turned
// a wrong Ableton audio setting into an hour of hunting, three separate times,
// while the exact answer sat ninety lines away in the card below. The
// information existed and was already worded for humans; only the panel did
// not use it.
export function sourceReadinessText(entry) {
  const route = entry.captureInputRouting;
  const subRoute = entry.captureInputSubRouting;
  const routeText = `${route}${subRoute ? ` / ${subRoute}` : ''}`;
  switch (entry.status) {
    case 'missing': return `Missing track · expected ${entry.trackAlias}`;
    case 'ambiguous': return `Ambiguous track name · ${entry.trackAlias}`;
    case 'type_mismatch':
      return `Wrong track type · expected ${entry.type}, found ${entry.actualType}`;
    case 'input_unavailable': return `Input unavailable · ${routeText}`;
    case 'input_incompatible':
      return `Input rejected · ${entry.observedInputRouting ?? route} cannot capture `
        + 'while Live owns Push';
    case 'needs_instrument':
      return 'Instrument missing · load one on this MIDI Source track';
    // E2 (maintainer, 2026-09-15): an unused entry is simply unused; the line told
    // the performer to go and do something nobody had asked for.
    case 'empty': return '';
    case 'updated': return `Input change detected and saved · ${routeText}`;
    default:
      return route
        ? 'Ready'
        : 'Needs an input';
  }
}

// S3R walk (maintainer, 2026-09-11: "can we make these less cryptic"): the panel
// names a Source the way the Part editor does and says what to do, instead of
// its track id and status code.
function sourceNameForTrack(trackAlias) {
  const entry = editorState?.plan?.rig?.sourceBank?.find((candidate) => candidate.trackAlias === trackAlias);
  if (!entry) return trackAlias;
  const source = currentSong()?.sources.find(({ sourceBankId }) => sourceBankId === entry.id);
  return source ? sourceDisplayName(currentSong(), source.alias) : stablePreparedLabel(entry);
}


// KR walk (maintainer, 2026-09-15): recorded takes in the way are not a fault. The
// takes a refusal names, from either runtime shape — the early slot probe's
// occupiedCaptures or a Song preflight's issues — or null when the refusal is
// about anything else too. A stored preflight error carries `code`; an HTTP
// refusal body carries it as `error`.
function occupiedTakes(error) {
  const details = error?.details ?? {};
  const code = error?.code ?? error?.error;
  if (code === 'slot.capture_occupied' && Array.isArray(details.occupiedCaptures)) {
    return details.occupiedCaptures;
  }
  const issues = details.issues ?? [];
  if (!issues.length || !issues.every(({ code }) => code === 'slot.capture_occupied')) return null;
  return issues.map((issue) => issue.details ?? issue);
}

// The maintainer at the rig, 2026-09-21: this read "Song 2 already has takes on Basic
// 303 Bass Loop 1, Synth Organ Long Release Loop 1, Snake Bass Loop 1, 2020
// Vision Beatbox Loop 1 and Take A. Reset, then Start, to record a fresh
// one." — five loop names run together, a singular "one" after them, and an
// instruction naming a control that is not on this screen while the button
// beside it says Clear takes.
//
// So: name the Song and the COUNT, which is what decides whether you clear
// them; the lane cards already say which loops. Name one take, since one is
// worth identifying. And offer the one action that is actually there, which
// clears whichever Song holds the takes — not always the Song in hand.
function occupiedTakesText(takes) {
  const songs = new Map();
  for (const take of takes) {
    const names = songs.get(take.songId) ?? [];
    const name = take.loop ?? `${take.source} re-record`;
    if (!names.includes(name)) names.push(name);
    songs.set(take.songId, names);
  }
  let total = 0;
  const where = [...songs].map(([songId, names]) => {
    total += names.length;
    const song = editorState?.plan?.songs?.find(({ id }) => id === songId)?.name ?? 'Another Song';
    return names.length === 1
      ? `${song} has a recorded take on ${names[0]}`
      : `${song} has ${names.length} recorded takes`;
  });
  const list = where.length > 1
    ? `${where.slice(0, -1).join(', ')} and ${where.at(-1)}`
    : where[0];
  return `${list}. Clear takes to record ${total > 1 ? 'fresh ones' : 'a fresh one'}.`;
}

// The first line of a refusal: each Source's readiness in words, else its message.
function preflightHeadline(error) {
  const takes = occupiedTakes(error);
  if (takes) return occupiedTakesText(takes);
  const readiness = (error?.details?.issues ?? []).map(readinessOf).filter(Boolean);
  if (readiness.length) {
    return readiness.map((entry) => panelReadinessText(entry, sourceNameForTrack(entry.trackAlias))).join(' · ');
  }
  // Part B (maintainer, 2026-09-20): a refusal the performer can act on keeps its own
  // words; one that is ours gets the plain line instead of the read-back
  // wording. Nothing is lost — the journal and the Max window still carry the
  // code, the message and every detail.
  if (isInternalFault(error?.code)) return internalFaultText(error?.code);
  return error?.message ?? 'Preflight failed';
}

// KR walk (maintainer, 2026-09-15): what another Source on the same track is already
// told to play in this Song, in the names the cards show — or null when this
// choice sits beside it. "Current selection" never clashes: it writes nothing.
function trackSoundClash(song, source, { sound, variation }) {
  const entry = editorState?.plan?.rig?.sourceBank?.find(({ id }) => id === source.sourceBankId);
  const trackName = entry ? bankCardName(entry) : source.sourceBankId;
  for (const other of song?.sources ?? []) {
    if (other === source || other.sourceBankId !== source.sourceBankId) continue;
    // Two unnamed Sources on one track both show the track's name (K7), which
    // would name neither of them: fall back to the Source's own alias.
    const shown = sourceDisplayName(song, other.alias);
    const by = shown === trackName ? other.alias : shown;
    const otherSound = typeof other.sound === 'string' && other.sound ? other.sound : null;
    if (sound && otherSound && otherSound !== sound) {
      return `${trackName} already plays ${otherSound} for ${by} on this track`;
    }
    if (
      Number.isInteger(variation) && Number.isInteger(other.variation)
      && other.variation !== variation
    ) {
      return `${trackName} already plays variation ${other.variation + 1} for ${by} on this track`;
    }
  }
  return null;
}

// S2c: one wording for a sound the Rack no longer holds — the Source row's
// warning and the words a refused Song is explained with.
export function soundMissingText(trackAlias, sound) {
  return `Sound missing · ${trackAlias} has no chain named ${sound}`;
}

// K5: one wording for a variation the Rack no longer has (1-based, as the
// picker shows it) — the Source row's warning and preflight's refusal.
export function variationMissingText(trackAlias, variation) {
  return `Variation missing · ${trackAlias} has no variation ${variation + 1}`;
}

// S3R walk: internal bookkeeping the performer cannot act on stays in the Max
// window: the scan generation and the setup timings.
// 2026-09-20 (maintainer at the rig): the `preflight_required` refusal carries the
// whole `validation` and `analysis` objects, and this walker printed every
// leaf — "Schema Version · 2", "Migration Required · No", "Issue Id ·
// {\"actionId\":null,...}", the entire Captures list with ids like
// `song-1-part-1-recordloop-electric-driven-bass` — on top of the findings
// list, which already says the same thing in words. None of it is actionable
// and all of it is ours, not the performer's.
const HIDDEN_DETAILS = new Set([
  'recoveryAction', 'generation', 'setupMetrics',
  'validation', 'analysis', 'issueId', 'path', 'schemaVersion', 'migrationRequired',
  'mutableSlots', 'captures', 'plan', 'planBytes',
]);

function appendDetailRecords(container, details) {
  if (!details || typeof details !== 'object') return;
  const records = document.createElement('div');
  records.className = 'finding-details';
  for (const [key, value] of Object.entries(details)) {
    if (value === undefined || value === null) continue;
    // P7: recoveryAction is rendered as the button that performs it, by
    // appendRecoveryAction. "Recovery action · reset" is not a finding.
    if (HIDDEN_DETAILS.has(key)) continue;
    if (key === 'issues' && Array.isArray(value)) {
      const nested = document.createElement('ul');
      nested.className = 'finding-nested';
      for (const issue of value) {
        const item = document.createElement('li');
        item.className = 'preflight-finding';
        // A Source readiness issue (trackAlias and status) is named by its
        // Source and says what to do; any other issue by its message.
        const readiness = readinessOf(issue);
        item.dataset.testid = `preflight-finding-${issue.code ?? issue.id ?? 'issue'}`;
        const title = document.createElement('strong');
        title.textContent = readiness
          ? panelReadinessText(readiness, sourceNameForTrack(readiness.trackAlias))
          : issue.message ?? 'Preflight finding';
        item.append(title);
        if (!readiness) appendDetailRecords(item, issue.details);
        nested.append(item);
      }
      records.append(nested);
    } else if (Array.isArray(value)) {
      const group = document.createElement('section');
      const label = document.createElement('strong');
      label.textContent = friendlyDetailLabel(key);
      const entries = document.createElement('ul');
      entries.className = 'finding-records';
      for (const entry of value) {
        const item = document.createElement('li');
        if (entry && typeof entry === 'object') appendDetailRecords(item, entry);
        else item.textContent = friendlyDetailValue(key, entry);
        entries.append(item);
      }
      group.append(label, entries);
      records.append(group);
    } else if (typeof value === 'object') {
      const group = document.createElement('section');
      const label = document.createElement('strong');
      label.textContent = friendlyDetailLabel(key);
      group.append(label);
      appendDetailRecords(group, value);
      records.append(group);
    } else {
      const row = document.createElement('div');
      row.textContent = `${friendlyDetailLabel(key)} · ${friendlyDetailValue(key, value)}`;
      records.append(row);
    }
  }
  if (records.childElementCount) container.append(records);
}

// P7: the runtime already names the action that clears each refusal. It
// reached the performer HUD (which turns the big face into RESET) and stopped
// there — the editor printed it as the text row "Recovery action · reset"
// beside the refusal. "Recorded takes present — Reset, then Start" cost a
// hunt through the Advanced menu every time; it is one button.
//
// KR walk: both recorded-takes recoveries are the same button now \u2014 "Clear
// takes" \u2014 and it clears the Song the takes are ON, which is not always the
// Song open in the editor. 'restart-song' had no button at all before, which
// is what sent the maintainer to the Perform page for a fix the editor could make.
const RECOVERY_ACTIONS = {
  reset: { label: 'Clear takes', run: (details) => clearTakesFromRefusal(details) },
  // Takes held by another Song: the HUD needs Restart Set for this, but the
  // editor can just clear the Song that holds them (maintainer, 2026-09-21).
  'restart-set': { label: 'Clear takes', run: (details) => clearTakesFromRefusal(details) },
  'restart-song': { label: 'Clear takes', run: (details) => clearTakesFromRefusal(details) },
  openSourceBank: { label: 'Open Inputs', run: () => revealSourceBank() },
};

// A7 (maintainer, 2026-09-22, option A): "a simple method to address errors for the
// user - not just the problem but also a dialogue of solutions." A finding is
// a card: the problem in plain words, the Songs it affects, the file by name,
// and the ways out as buttons that DO them. One card per problem, however many
// Songs it touches; the raw record folds away under Details.
function songNameById(songId) {
  return editorState?.plan?.songs?.find(({ id }) => id === songId)?.name ?? songId;
}

function catalogueEntry(preparedId) {
  return (editorState?.assets?.catalogue?.entries ?? []).find(({ id }) => id === preparedId) ?? null;
}

function fileNameOf(path) {
  return typeof path === 'string' ? path.split(/[\\/]/u).filter(Boolean).at(-1) ?? '' : '';
}

function fileDirectoryOf(path) {
  const name = fileNameOf(path);
  return typeof path === 'string' && name ? path.slice(0, path.length - name.length) : '';
}

// Every Song an issue names, in Setlist order, listed once.
function issueSongs(issues) {
  const ids = [...new Set(issues.map(({ songId }) => songId).filter(Boolean))];
  const order = (editorState?.plan?.songs ?? []).map(({ id }) => id);
  // Setlist order; a Song the Set no longer has still names itself, last.
  const place = (id) => (order.indexOf(id) < 0 ? Number.MAX_SAFE_INTEGER : order.indexOf(id));
  return ids.sort((left, right) => place(left) - place(right));
}

function useTheClipInTheSlot(preparedId, songCount) {
  const entry = catalogueEntry(preparedId);
  if (!entry?.label) return null;
  return {
    label: `Use ${entry.label} in ${songCount} Song${songCount === 1 ? '' : 's'}`,
    primary: true,
    testid: 'fix-use-slot-clip',
    run: () => execute({
      type: 'syncAssetMedia',
      entries: [{
        preparedId,
        label: entry.label,
        fileIdentity: entry.fileIdentitySupported ? entry.fileIdentity : null,
      }],
    }),
  };
}

function pickAnotherClip(alias) {
  return {
    label: 'Pick another clip…',
    testid: 'fix-pick-clip',
    run: () => {
      const card = elements.songAssets?.querySelector(`[data-testid="asset-assignment-${CSS.escape(alias)}"]`);
      card?.scrollIntoView({ block: 'center' });
      card?.querySelector('select')?.focus();
    },
  };
}

function selectTrackInLive(track) {
  if (!track) return null;
  return {
    label: 'Select it in Live',
    testid: 'fix-show-in-live',
    run: async () => {
      await request('/editor/reveal-track', { body: { track } });
      showNotice(`Live selected ${track}`);
    },
  };
}

// One card per problem. `issues` are the grouped rows behind it (a Song each).
function findingCard(code, issues, error) {
  const details = issues[0] ?? {};
  const songs = issueSongs(issues);
  const alias = details.asset;
  const preparedId = details.preparedId;
  const entry = preparedId ? catalogueEntry(preparedId) : null;
  const track = details.track ?? entry?.track ?? null;
  // One record per distinct row behind the card: the same problem on three
  // Songs folds three identical records into one.
  const records = [...new Map(issues.map((row) => {
    const { message: _message, code: _code, ...rest } = row;
    return [JSON.stringify(rest), rest];
  })).values()];
  const card = { code, songs, tone: 'warning', file: null, solutions: [], records };
  if (code === 'asset.changed') {
    const now = entry?.label ?? fileNameOf(details.actual);
    card.headline = `${alias} has a different clip in its slot`;
    card.why = now
      ? `The slot now holds ${now}.`
      : 'The slot is empty, or Live did not report its clip.';
    card.file = details.expected ? { path: details.expected, caption: 'The Songs expect' } : null;
    card.solutions = [
      useTheClipInTheSlot(preparedId, songs.length || 1),
      pickAnotherClip(alias),
      selectTrackInLive(track),
    ];
    return card;
  }
  if (code === 'asset.missing' || code === 'clip.file' || code === 'clip.name') {
    card.tone = 'failed';
    card.headline = code === 'asset.missing'
      ? `${alias} is not in its slot any more`
      : `${alias}'s slot holds the wrong clip`;
    card.why = 'Pick the clip these Songs should play, or put it back in the slot in Live.';
    card.file = details.expected ? { path: details.expected, caption: 'The Songs expect' } : null;
    card.solutions = [pickAnotherClip(alias), selectTrackInLive(track)];
    return card;
  }
  if (code === 'asset.identity_unavailable') {
    card.headline = `${alias}'s file cannot be checked`;
    card.why = 'Live did not report a file for this clip, so a swap would go unnoticed.';
    card.solutions = [selectTrackInLive(track)];
    return card;
  }
  if (code === 'slot.capture_occupied') {
    // The maintainer's wording, 2026-09-21: the Song and the count, and the action that
    // is actually on this screen. It names the Songs itself, so no chips.
    card.headline = occupiedTakesText(issues);
    card.songs = [];
    // The sentence says everything a performer can act on; the slots and lane
    // ids behind it are ours, and stay in the journal (S3R walk).
    card.records = [];
    card.solutions = [{
      label: 'Clear takes',
      primary: true,
      testid: `recovery-${error?.details?.recoveryAction ?? 'reset'}`,
      run: () => clearTakes(songs.length ? songs : [currentSong()?.id]),
    }];
    return card;
  }
  const readiness = readinessOf(details);
  if (readiness) {
    // S3R walk: the words already carry everything a performer can act on, so
    // this card keeps no record fold (it would print ids and raw timings).
    card.headline = panelReadinessText(readiness, sourceNameForTrack(readiness.trackAlias));
    card.records = [];
    card.solutions = [{
      label: 'Open Inputs', testid: 'recovery-openSourceBank', run: () => revealSourceBank(),
    }];
    return card;
  }
  card.headline = details.message ?? error?.message ?? 'Preflight finding';
  card.tone = 'failed';
  return card;
}

// The cards a refusal becomes: its issues grouped by the problem they are,
// not one row per Song. A refusal with no issue list is one card.
function findingCards(error) {
  const issues = error?.details?.issues ?? [];
  // An issue carries its evidence under `details`, or - a Source readiness
  // issue - on itself. Both shapes reach the card as one record.
  // Recorded takes arrive as a list of captures rather than issues; each one
  // is a row, and they are one card between them.
  const captures = occupiedTakes(error);
  const rows = captures
    ? captures.map((capture) => ({ code: 'slot.capture_occupied', details: { ...capture } }))
    : issues.length
      ? issues.map((issue) => ({
        code: issue.code ?? error?.code,
        details: { ...issue, ...issue.details, message: issue.message ?? error?.message },
      }))
      : [{ code: error?.code, details: { ...error?.details, message: error?.message } }];
  const groups = new Map();
  for (const row of rows) {
    // What makes two rows the same problem: the code, and the thing it is
    // about (an Asset, a slot, a track, a Source). Rows that differ only by
    // Song are one card; two Sources are two cards.
    const key = row.code === 'slot.capture_occupied' ? row.code : [
      row.code,
      row.details.asset ?? '',
      row.details.preparedId ?? '',
      row.details.track ?? row.details.trackAlias ?? '',
      row.details.id ?? '',
    ].join('|');
    groups.set(key, [...(groups.get(key) ?? []), row.details]);
  }
  return [...groups].map(([key, group]) => findingCard(key.split('|')[0], group, error));
}

function renderFindingCard(list, card, error) {
  const item = document.createElement('li');
  item.className = 'preflight-finding finding-card';
  item.dataset.tone = card.tone;
  item.dataset.testid = `preflight-finding-${card.code ?? 'preflight'}`;
  const title = document.createElement('strong');
  title.textContent = card.headline;
  item.append(title);
  if (card.why) {
    const why = document.createElement('p');
    why.className = 'finding-why';
    why.textContent = card.why;
    item.append(why);
  }
  if (card.file?.path) {
    const file = document.createElement('p');
    file.className = 'finding-file';
    const name = document.createElement('b');
    name.textContent = fileNameOf(card.file.path);
    const where = document.createElement('span');
    where.textContent = fileDirectoryOf(card.file.path);
    file.append(`${card.file.caption} `, name, ' ', where);
    item.append(file);
  }
  if (card.songs.length) {
    const chips = document.createElement('p');
    chips.className = 'finding-songs';
    for (const songId of card.songs) {
      const chip = document.createElement('span');
      chip.className = 'finding-chip';
      chip.textContent = songNameById(songId);
      chips.append(chip);
    }
    item.append(chips);
  }
  const solutions = card.solutions.filter(Boolean);
  if (solutions.length) {
    const fixes = document.createElement('p');
    fixes.className = 'finding-fixes';
    for (const solution of solutions) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = solution.primary ? 'recovery-action primary' : 'recovery-action';
      button.dataset.testid = solution.testid;
      button.textContent = solution.label;
      button.addEventListener('click', () => {
        button.disabled = true;
        void Promise.resolve(solution.run())
          .catch((failure) => showNotice(failure?.message ?? String(failure), 'error'))
          .finally(() => { button.disabled = false; });
      });
      fixes.append(button);
    }
    item.append(fixes);
  }
  // The raw record still exists for us; it is folded away, not printed over
  // the performer's fix (2026-09-22).
  const records = (card.records ?? []).filter((record) => Object.keys(record).length);
  if (records.length && !isInternalFault(error?.code)) {
    const fold = document.createElement('details');
    fold.className = 'finding-fold';
    const summary = document.createElement('summary');
    summary.textContent = 'Details';
    fold.append(summary);
    for (const record of records) appendDetailRecords(fold, record);
    item.append(fold);
  }
  list.append(item);
}

function revealSourceBank() {
  elements.rigEditor?.scrollIntoView({ block: 'start' });
  // Focus, not just scroll: the fix is made in one of these controls, and a
  // keyboard performer must land on it too.
  elements.sourceBank?.querySelector('select, input, button')?.focus();
}

function appendRecoveryAction(container, details) {
  const recovery = RECOVERY_ACTIONS[details?.recoveryAction];
  if (!recovery) return;
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'recovery-action';
  button.dataset.testid = `recovery-${details.recoveryAction}`;
  button.textContent = recovery.label;
  button.addEventListener('click', () => { void recovery.run(details); });
  container.append(button);
}

// P8: the Song that records silence.
//
// An Audio Source with no working input captures nothing, quietly and without
// error, so a Song pointed at the wrong track type passes preflight and fails
// on stage. This is the one pre-Start surface a performer already reads, and
// it is a warning rather than a refusal: the rule is deliberately narrow, but
// only the maintainer can say a Song is wrong.
function renderSourceTypeMismatch(list, finding) {
  if (!finding) return;
  const item = document.createElement('li');
  item.className = 'preflight-finding';
  item.dataset.testid = `validation-warning-${finding.code}`;
  const title = document.createElement('strong');
  title.textContent = finding.message;
  item.append(title);
  appendRecoveryAction(item, { recoveryAction: 'openSourceBank' });
  list.append(item);
}

function validationInputs() {
  return [
    editorState?.validation,
    editorState?.analysis?.issues,
    editorState?.preflight,
    // A "Set is active" refusal is a finding only until the Show ends.
    editorState?.performanceStatus,
    editorState?.planLoadError,
    runtimeGone,
    currentSong(),
    editorState?.plan?.rig?.sourceBank,
    editorState?.sources?.entries,
  ];
}

// Called directly (runtime gone, runtime back) it always paints; from render()
// it paints only when its inputs changed.
function renderValidation({ force = true } = {}) {
  paintSection('validation', validationInputs(), paintValidation, { force });
}

function paintValidation() {
  const validation = editorState?.validation;
  const analysisIssues = editorState?.analysis?.issues ?? [];
  // Schema validation and editor analysis can report the same problem. Their
  // shared stable identity collapses that duplicate without parsing a path.
  const issues = deduplicateFindings(
    [...(validation?.errors ?? []), ...analysisIssues],
  );
  const valid = validation?.ok === true && issues.length === 0;
  const preflightState = visiblePreflight();
  // KR walk: a refusal that is only recorded takes is amber, not a failure.
  const takesOnly = preflightState.status === 'failed'
    && (preflightState.errors ?? []).length > 0
    && preflightState.errors.every((error) => occupiedTakes(error));
  // C11 F3 (finding 6g): green is reserved for safe-to-start — valid plan
  // AND passed preflight. Not-run/running stays neutral; failures are red.
  const tone = !valid || (preflightState.status === 'failed' && !takesOnly)
    ? 'failed'
    : takesOnly ? 'warning'
      : preflightState.status === 'passed' ? 'ready' : 'pending';
  elements.validation.dataset.valid = String(valid);
  elements.validation.dataset.tone = tone;
  // V6: once the runtime is gone, everything here describes a world that no
  // longer exists. A green "Preflight passed" above a dead device is the most
  // dangerous thing this window can show, because it is the one line a
  // performer trusts before walking on stage.
  elements.validation.dataset.stale = String(runtimeGone);
  elements.validation.replaceChildren();
  // Compact workspace (maintainer, 2026-09-18): the header shows a badge; the line
  // and its findings are a popover under it.
  const popover = document.createElement('div');
  popover.className = 'validation-popover';
  popover.dataset.testid = 'validation-popover';
  const close = document.createElement('button');
  close.type = 'button';
  close.className = 'validation-close';
  close.dataset.testid = 'validation-close';
  close.setAttribute('aria-label', 'Dismiss findings');
  close.textContent = '×';
  popover.append(close);
  const strong = document.createElement('strong');
  strong.textContent = valid ? 'Plan and fixed-pool capacity valid' : 'Plan needs attention';
  popover.append(strong);
  elements.validation.append(popover);
  const mismatch = songSourceTypeMismatch(currentSong(), {
    sourceBank: editorState?.plan?.rig?.sourceBank ?? [],
    observed: editorState?.sources?.entries ?? [],
  });
  if (mismatch && tone !== 'failed') elements.validation.dataset.tone = 'warning';
  if ((!valid && issues.length) || preflightState.status === 'failed' || mismatch) {
    const list = document.createElement('ul');
    for (const finding of valid ? [] : issues) {
      const item = document.createElement('li');
      const location = findingLocation(finding) || planFindingSubject(finding);
      const text = `${location ? `${location} · ` : ''}${finding.message}`;
      if (finding.songId) {
        const open = document.createElement('button');
        open.type = 'button';
        open.className = 'validation-finding';
        open.dataset.testid = `validation-finding-${finding.code ?? 'validation'}-${finding.actionId ?? finding.partId ?? finding.songId}`;
        renderFindingText(open, finding);
        open.addEventListener('click', () => openValidationFinding(finding));
        item.append(open);
      } else {
        item.textContent = text;
      }
      list.append(item);
    }
    for (const error of preflightState.status === 'failed' ? (preflightState.errors ?? []) : []) {
      // A7: one card per problem, each with the ways out. An internal fault
      // keeps its one plain line and its recovery control.
      if (isInternalFault(error.code)) {
        const item = document.createElement('li');
        item.className = 'preflight-finding';
        item.dataset.testid = `preflight-finding-${error.code ?? 'preflight'}`;
        const title = document.createElement('strong');
        title.textContent = preflightHeadline(error);
        item.append(title);
        appendRecoveryAction(item, error.details);
        list.append(item);
        continue;
      }
      for (const card of findingCards(error)) renderFindingCard(list, card, error);
    }
    renderSourceTypeMismatch(list, mismatch);
    popover.append(list);
  }
  if (!takesOnly) {
    const preflight = document.createElement('span');
    const preflightStatus = preflightState.status ?? 'not_run';
    preflight.textContent = ` · Preflight ${preflightStatus === 'not_run' ? 'not run' : preflightStatus}`;
    strong.append(preflight);
  }
  // Compact workspace (maintainer, 2026-09-18): the findings are a popover under
  // the one-line status; the line says how many there are.
  const list = elements.validation.querySelector('ul');
  if (list) {
    const count = document.createElement('span');
    count.className = 'validation-count';
    count.dataset.testid = 'validation-count';
    const findings = list.children.length;
    count.textContent = `· ${findings} ${findings === 1 ? 'finding' : 'findings'}`;
    strong.append(count);
  }
  const badge = document.createElement('span');
  badge.className = 'validation-badge';
  badge.dataset.testid = 'validation-badge';
  badge.textContent = runtimeGone ? 'Not current' : {
    ready: 'Ready', pending: 'Not checked', warning: 'Warning', failed: 'Attention',
  }[elements.validation.dataset.tone] ?? 'Status';
  badge.title = strong.textContent;
  elements.validation.prepend(badge);
  syncValidationPopover(list);
}

function actionBlockLabel(action) {
  return blockLabel(action, { assetLabel: (alias) => assetDisplayLabel(currentSong(), alias) });
}

// The inspector and the screen reader name the lane too: a Monitor block says
// only "Monitor · 4" on its own row.
// T6: a Song Source shows its Bank entry's name unless it was renamed.
function sourceDisplayName(song, alias) {
  const source = song?.sources.find((candidate) => candidate.alias === alias);
  if (!source) return alias;
  const entry = editorState?.plan?.rig?.sourceBank?.find(({ id }) => id === source.sourceBankId);
  return shownSourceName(source, entry) || alias;
}

// K7: what the runtime last read for a Source Bank entry's track.
// Part A (maintainer at the rig, 2026-09-20): "if lane uses an input then check it -
// if wrong SMALL indication (set channel, load instrument) in its lane title".
// The Source Bank card already said this; the lane, where a Song is actually
// built, did not — so the only warning before Start was a modal refusal. The
// badge is the quiet duplicate: it never blocks, and clicking it goes to the
// control that fixes it. Only a Source a Song uses can carry one, which is the
// same rule `sourceDeclaration` applies to Start itself.
function readinessBadge(alias) {
  const source = currentSong()?.sources?.find((entry) => entry.alias === alias);
  if (!source) return null;
  const status = observedSourceEntry(source.sourceBankId)?.status;
  const text = readinessBadgeText(status);
  if (!text) return null;
  const badge = document.createElement('button');
  badge.type = 'button';
  badge.className = 'lane-readiness';
  badge.dataset.testid = `lane-readiness-${alias}`;
  badge.dataset.status = status;
  badge.textContent = text;
  // The long form stays where the fix is made, so the two cannot disagree.
  const entry = observedSourceEntry(source.sourceBankId);
  badge.title = panelReadinessText(entry, sourceDisplayName(currentSong(), alias));
  badge.addEventListener('click', (event) => {
    event.stopPropagation();
    revealSourceBank();
  });
  return badge;
}

function observedSourceEntry(sourceBankId) {
  return editorState?.sources?.entries?.find(({ id }) => id === sourceBankId) ?? null;
}

// K7 (maintainer, 2026-09-15): a Source is named by what it is — a deliberate
// rename, else the Bank entry's typed name, else the first device Live reports
// on its track, else its alias.
//
// KR walk: the device name is in the model now (`deviceName`, written into the
// Bank entry by the bank read), so loop names take the same name the card
// shows. The freshest reading still wins here, for the moment between Live
// reporting a new device and the sync landing.
function namedEntry(entry, sourceBankId = entry?.id) {
  const device = observedSourceEntry(sourceBankId)?.device?.name;
  return device ? { ...entry, deviceName: device } : entry;
}

function shownSourceName(source, entry) {
  return songSourceName(source, namedEntry(entry, source?.sourceBankId)) || source?.alias || '';
}

// K7: a Source Bank entry's name on its card and in pickers — the typed name,
// else the device Live reports on its track, else `MIDI Source N` (the route
// is shown by the select beneath, so repeating it is noise).
function bankCardName(entry) {
  return sourceTrackName(namedEntry(entry)) ?? stablePreparedLabel(entry);
}

// K7: what a Source Bank track offers, as a tag on its card.
function sourceBankTag(entry, observed) {
  const variations = observed?.variations?.hasMacroMappings ? observed.variations.count : 0;
  const chains = entry.type === 'midi' && Array.isArray(observed?.rack?.chains) ? observed.rack.chains.length : 0;
  const parts = [];
  if (variations > 0) parts.push(`${observed?.device?.className === 'DrumGroupDevice' ? 'Kit' : 'Variations'} · ${variations}`);
  if (chains > 1) parts.push(`Chains · ${chains}`);
  if (parts.length) return parts.join(' · ');
  return entry.type === 'midi' ? 'MIDI' : 'Audio';
}

function actionFullLabel(action) {
  const owner = action.source ? sourceDisplayName(currentSong(), action.source) : '';
  return `${owner ? `${owner} · ` : ''}${actionBlockLabel(action)}`;
}

function visualActionDuration(part, action) {
  return Math.min(action.durationBars ?? 1, part.bars - action.bar + 1);
}

function snappedRecordLength(maximum, requested) {
  const allowed = [1, 2, 4].filter((duration) => duration <= maximum);
  if (!allowed.length) return 1;
  return allowed.reduce((selected, duration) => (
    Math.abs(duration - requested) < Math.abs(selected - requested) ? duration : selected
  ));
}

// Series OD: an OVERDUB keeps whole cycles of its loop (the loop's REC length).
function overdubCycleBars(action) {
  const geometry = captureCycleGeometry(currentSong(), action.source, action.loop);
  return geometry.status === 'ok' ? geometry.cycleBars : null;
}

function snappedPreviewDuration(part, action, requested) {
  const maximum = part.bars - action.bar + 1;
  const rounded = Math.max(1, Math.min(maximum, Math.round(requested)));
  if (action.type === 'recordLoop') return snappedRecordLength(maximum, rounded);
  if (action.type === 'overdubLoop') return snapToCycles(rounded, overdubCycleBars(action), maximum);
  return rounded;
}

function snappedPreviewBar(part, action, requested) {
  const length = BLOCKS.has(action.type) ? action.durationBars ?? 1 : 1;
  return Math.max(1, Math.min(part.bars - length + 1, Math.round(requested)));
}

// S3d: the start edge moves the start and keeps the end where it is; a REC
// keeps a 1, 2 or 4 bar length, so its start snaps to one of those.
function snappedStartEdge(action, requestedBar) {
  const end = action.bar + action.durationBars - 1;
  const bar = Math.max(1, Math.min(end, Math.round(requestedBar)));
  if (action.type === 'overdubLoop') {
    const durationBars = snapToCycles(end - bar + 1, overdubCycleBars(action), end);
    return { bar: end - durationBars + 1, durationBars };
  }
  if (action.type !== 'recordLoop') return { bar, durationBars: end - bar + 1 };
  const durationBars = snappedRecordLength(end, end - bar + 1);
  return { bar: end - durationBars + 1, durationBars };
}

// S3a: the drag owns its block. Pointer capture keeps every move and the
// release on the block, a state frame meanwhile does not repaint the grid
// under it (renderPartEditor records the request; the grid repaints once,
// after the drop settles), and pointercancel springs the block back. A move or resize
// that ends where it started sends nothing. S3d: `edge` is 'end', 'start' or
// null (a move, or an Option-copy).
function beginActionDrag(event, action, track, edge, block) {
  if (event.button !== 0) return;
  event.preventDefault();
  selectedActionId = action.id;
  renderInspector();
  block.dataset.dragMode = edge ? 'resize' : event.altKey ? 'copy' : 'move';
  try {
    block.setPointerCapture(event.pointerId);
  } catch {
    // A synthetic pointer has no capture; the block still hears its own events.
  }
  dragInFlight = true;
  partEditorDirty = false;
  dragGeneration += 1;
  const generation = dragGeneration;
  const rect = track.getBoundingClientRect();
  const bars = currentPart().bars;
  const startX = event.clientX;
  const initialBar = action.bar;
  const initialDuration = action.durationBars ?? 1;
  const proposed = (clientX) => {
    const deltaBars = (clientX - startX) / rect.width * bars;
    if (edge === 'end') return snappedPreviewDuration(currentPart(), action, initialDuration + deltaBars);
    if (edge === 'start') return snappedStartEdge(action, initialBar + deltaBars);
    return snappedPreviewBar(currentPart(), action, initialBar + deltaBars);
  };
  const onMove = (moveEvent) => {
    const value = proposed(moveEvent.clientX);
    if (edge === 'start') {
      block.dataset.preview = `bar ${value.bar} · ${value.durationBars} bars`;
      block.style.setProperty('--bar', String(value.bar));
      block.style.setProperty('--duration', String(value.durationBars));
      return;
    }
    block.dataset.preview = edge ? `${value} bars` : `bar ${value}`;
    block.style.setProperty(edge ? '--duration' : '--bar', String(value));
  };
  // S3d walk: a drag always ends, as a chip drag does (palette.js).
  const onKey = (keyEvent) => {
    if (keyEvent.key !== 'Escape') return;
    keyEvent.preventDefault();
    keyEvent.stopPropagation();
    onCancel();
  };
  const detach = () => {
    block.removeEventListener('pointermove', onMove);
    block.removeEventListener('pointerup', onUp);
    block.removeEventListener('pointercancel', onCancel);
    block.removeEventListener('lostpointercapture', onCancel);
    window.removeEventListener('contextmenu', onCancel, true);
    window.removeEventListener('blur', onCancel);
    document.removeEventListener('keydown', onKey, true);
  };
  const settle = () => {
    if (generation !== dragGeneration) return;
    dragInFlight = false;
    partEditorDirty = false;
    renderPartEditor();
  };
  function onCancel() {
    detach();
    delete block.dataset.preview;
    settle();
  }
  const onUp = async (upEvent) => {
    detach();
    const value = proposed(upEvent.clientX);
    const copy = !edge && (event.altKey || upEvent.altKey);
    const unchanged = edge === 'start'
      ? value.bar === initialBar
      : value === (edge ? initialDuration : initialBar);
    // A copy onto its own bar is still a request (the model refuses it). A
    // gesture that changed nothing repaints only what a frame held back.
    if (!copy && unchanged) {
      delete block.dataset.preview;
      dragInFlight = false;
      partEditorDirty = false;
      selectActionAndFocus(action.id);
      return;
    }
    // The click the browser sends after this release would select the block
    // it landed on (the original, after a copy) and scroll to it.
    const swallowClick = (clickEvent) => clickEvent.stopPropagation();
    window.addEventListener('click', swallowClick, { capture: true, once: true });
    setTimeout(() => window.removeEventListener('click', swallowClick, true), 0);
    const where = { songId: currentSong().id, partId: currentPart().id, actionId: action.id };
    try {
      if (edge === 'end') {
        await execute({ type: 'resizeAction', ...where, durationBars: value, validateDrop: true });
      } else if (edge === 'start') {
        await execute({ type: 'updateAction', ...where, patch: value, validateDrop: true });
      } else if (copy) {
        const newActionId = uniqueActionId(`${action.id}-copy`);
        selectedActionId = newActionId;
        await execute({
          type: 'duplicateAction', ...where, newActionId, bar: value, validateDrop: true,
        });
      } else {
        await execute({ type: 'moveAction', ...where, bar: value, validateDrop: true });
      }
      settle();
    } catch {
      settle();
    }
  };
  block.addEventListener('pointermove', onMove);
  block.addEventListener('pointerup', onUp);
  block.addEventListener('pointercancel', onCancel);
  block.addEventListener('lostpointercapture', onCancel);
  window.addEventListener('contextmenu', onCancel, true);
  window.addEventListener('blur', onCancel);
  document.addEventListener('keydown', onKey, true);
}

// S3d: a PLAY chooses its loop from its ▾ (loops RECorded before it here are
// selectable; the rest are listed and disabled); a REC chooses the loop it
// records; an Asset block is a launch or a one-shot. The menu holds the Part
// editor like a drag: a state frame meanwhile changes nothing on screen, and
// one change is one command.
// Maintainer, 2026-09-18: a REC has no ▾ — every REC is a new take, named in the inspector.
const MENU_ACTIONS = new Set([
  'playLoop', 'launchClip', 'triggerOneShot', 'setParam', 'rampParam',
]);
const ASSET_MENU_ACTIONS = new Set(['launchClip', 'triggerOneShot']);
const AUTOMATION_ACTIONS = new Set(['setParam', 'rampParam']);

// S3e: the row an automation block sits on decides its targets.
function automationLaneOf(action) {
  const alias = automationOwner(action.target, currentSong().sources);
  return alias ? { source: alias } : { master: true };
}

// A launch plays for its block; a one-shot is a point and fires once.
function assetKindPatch(action, part, kind) {
  if (kind === 'triggerOneShot') {
    return { type: 'triggerOneShot', durationBars: null, quantization: 'beat' };
  }
  return { type: 'launchClip', durationBars: part.bars - action.bar + 1, quantization: 'bar' };
}

function closeBlockMenu({ focus = false } = {}) {
  const menuActionId = openMenuActionId;
  elements.actionGrid.querySelector('.block-menu')?.remove();
  openMenuActionId = undefined;
  if (partEditorDirty) {
    partEditorDirty = false;
    renderPartEditor();
  }
  if (focus && menuActionId) selectActionAndFocus(menuActionId);
}

// One list of choices per block, for its ▾ and its inspector field alike: a
// PLAY's loops (those not RECorded before it here greyed), a REC's loops, an
// Asset block's Launch or One-shot. Choosing sends one command.
function blockChoices(action) {
  const song = currentSong();
  if (AUTOMATION_ACTIONS.has(action.type)) {
    const choices = automationChoices(automationLaneOf(action));
    // A target the list lacks (renamed in Live, or authored before S3e) stays shown.
    if (!choices.some(({ value }) => value === action.target)) {
      choices.unshift({ value: action.target, label: paramLabel(action.target) });
    }
    return { name: 'target', title: 'Target', current: action.target, choices };
  }
  if (ASSET_MENU_ACTIONS.has(action.type)) {
    return {
      name: 'kind',
      title: 'Clip',
      current: action.type,
      choices: [
        { value: 'launchClip', label: 'Launch · plays for the block' },
        { value: 'triggerOneShot', label: 'One-shot · fires once' },
      ],
    };
  }
  const source = song.sources.find(({ alias }) => alias === action.source);
  const recorded = new Set(recordedLoopsBefore(song, currentPart().id, action.bar, action.source));
  return {
    name: 'loop',
    title: action.type === 'playLoop' ? 'Play loop' : 'Record into',
    current: action.loop,
    choices: (source?.loops ?? []).map((loop) => {
      const playable = action.type !== 'playLoop' || recorded.has(loop) || loop === action.loop;
      return { value: loop, label: playable ? loop : `${loop} · not yet recorded here`, disabled: !playable };
    }),
  };
}

function chooseForBlock(action, value) {
  const { name, current } = blockChoices(action);
  if (value === current) return Promise.resolve();
  const part = currentPart();
  return execute({
    type: 'updateAction', songId: currentSong().id, partId: part.id, actionId: action.id,
    patch: name === 'kind' ? assetKindPatch(action, part, value)
      : name === 'target' ? { target: value } : { loop: value },
    validateDrop: true,
  }).then(() => selectActionAndFocus(action.id), () => undefined);
}

// S3d walk: the ▾ is a flat list; one click (or Enter) on a row chooses it.
function openBlockMenu(action, track) {
  closeBlockMenu();
  const part = currentPart();
  const { name, title, current, choices } = blockChoices(action);
  const menu = document.createElement('div');
  menu.className = 'block-menu';
  menu.setAttribute('role', 'listbox');
  menu.setAttribute('aria-label', `${actionFullLabel(action)} ${title.toLowerCase()}`);
  menu.dataset.testid = `block-menu-${action.id}`;
  menu.style.setProperty('--bars', String(part.bars));
  menu.style.setProperty('--bar', String(action.type === 'holdAtEnd' ? part.bars : action.bar));
  const rows = choices.map((choice) => {
    const row = document.createElement('button');
    row.type = 'button';
    row.className = 'block-menu-option';
    row.setAttribute('role', 'option');
    row.setAttribute('aria-selected', String(choice.value === current));
    row.dataset.testid = `block-menu-${name}-${action.id}-${choice.value}`;
    row.dataset.value = choice.value;
    row.textContent = choice.label;
    row.disabled = Boolean(choice.disabled);
    row.addEventListener('click', () => {
      closeBlockMenu();
      void chooseForBlock(action, choice.value);
    });
    return row;
  });
  menu.addEventListener('keydown', (event) => {
    if (event.target.matches('input')) {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        closeBlockMenu({ focus: true });
      } else {
        event.stopPropagation();
      }
      return;
    }
    const enabled = rows.filter(({ disabled }) => !disabled);
    const index = enabled.indexOf(document.activeElement);
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      event.stopPropagation();
      const step = event.key === 'ArrowDown' ? 1 : -1;
      enabled[Math.max(0, Math.min(enabled.length - 1, index + step))]?.focus();
    } else if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      closeBlockMenu({ focus: true });
    } else if (event.key === 'Enter' || event.key === ' ') {
      event.stopPropagation();
    }
  });
  menu.append(...rows);
  if (AUTOMATION_ACTIONS.has(action.type)) menu.append(automationValueFields(action));
  track.append(menu);
  openMenuActionId = action.id;
  (rows.find((row) => row.dataset.value === current && !row.disabled)
    ?? rows.find(({ disabled }) => !disabled))?.focus();
}

// S3e: a SET's value, a RAMP's two ends; Enter (or leaving the field) sends
// one command, and only a changed number.
function automationValueFields(action) {
  const fields = document.createElement('div');
  fields.className = 'block-menu-values';
  const names = action.type === 'setParam' ? ['value'] : ['from', 'to'];
  for (const name of names) {
    const label = document.createElement('label');
    label.textContent = { value: 'Value', from: 'From', to: 'To' }[name];
    const input = document.createElement('input');
    input.type = 'number';
    input.step = '0.01';
    input.name = name;
    input.value = String(action[name] ?? '');
    input.dataset.testid = `block-menu-${name}-${action.id}`;
    let sent = action[name];
    const commit = () => {
      const number = Number(input.value);
      if (input.value === '' || !Number.isFinite(number) || number === sent) return;
      sent = number;
      closeBlockMenu();
      void execute({
        type: 'updateAction', songId: currentSong().id, partId: currentPart().id, actionId: action.id,
        patch: { [name]: number }, validateDrop: true,
      }).then(() => selectActionAndFocus(action.id), () => selectActionAndFocus(action.id));
    };
    input.addEventListener('keydown', (event) => {
      if (event.key !== 'Enter') return;
      event.preventDefault();
      commit();
    });
    input.addEventListener('change', commit);
    label.append(input);
    fields.append(label);
  }
  return fields;
}

// The ▾ opens on the block it belongs to, selected, so the inspector follows.
function openMenuFor(actionId) {
  closeBlockMenu();
  selectActionAndFocus(actionId);
  const block = elements.actionGrid.querySelector(`[data-action-id="${CSS.escape(actionId)}"]`);
  const action = currentAction();
  if (block && action) openBlockMenu(action, block.closest('.action-track'));
}

document.addEventListener('pointerdown', (event) => {
  if (!openMenuActionId) return;
  if (event.target.closest('.block-menu, .block-menu-toggle')) return;
  closeBlockMenu();
}, { capture: true });

function renderActionBlock(part, action, track) {
  const block = document.createElement(action.derived ? 'div' : 'button');
  if (!action.derived) block.type = 'button';
  block.className = 'action-block';
  block.dataset.actionId = action.id;
  block.dataset.testid = `action-${action.id}`;
  block.dataset.kind = action.type;
  block.dataset.selected = String(action.id === selectedActionId);
  block.dataset.derived = String(Boolean(action.derived));
  // A hold holds at its Part's end, wherever its bar says.
  const shownBar = action.type === 'holdAtEnd' ? part.bars : action.bar;
  block.dataset.bar = String(shownBar);
  block.dataset.duration = String(action.durationBars ?? 1);
  block.style.setProperty('--bars', String(part.bars));
  block.style.setProperty('--bar', String(shownBar));
  block.style.setProperty('--duration', String(visualActionDuration(part, action)));
  const label = document.createElement('span');
  label.className = 'action-block-label';
  label.textContent = actionBlockLabel(action);
  block.append(label);
  const durationLabel = action.durationBars === undefined
    ? 'instant action'
    : `${action.durationBars} bar${action.durationBars === 1 ? '' : 's'}`;
  block.setAttribute('aria-label', `${actionFullLabel(action)}, starts bar ${action.bar}, ${durationLabel}`);
  if (action.derived) return block;
  block.addEventListener('click', () => {
    if (selectedActionId !== action.id) selectActionAndFocus(action.id);
  });
  block.addEventListener('pointerdown', (event) => {
    if (event.target.closest('.resize-handle, .block-menu-toggle')) return;
    if (action.type === 'holdAtEnd') return;
    beginActionDrag(event, action, track, null, block);
  });
  if (MENU_ACTIONS.has(action.type)) {
    const toggle = document.createElement('span');
    toggle.className = 'block-menu-toggle';
    toggle.dataset.testid = `menu-${action.id}`;
    toggle.textContent = '▾';
    toggle.setAttribute('aria-hidden', 'true');
    toggle.addEventListener('pointerdown', (event) => event.stopPropagation());
    toggle.addEventListener('click', (event) => {
      event.stopPropagation();
      if (openMenuActionId === action.id) closeBlockMenu({ focus: true });
      else openMenuFor(action.id);
    });
    block.append(toggle);
  }
  if (BLOCKS.has(action.type) && action.durationBars !== undefined) {
    for (const edge of ['start', 'end']) {
      const handle = document.createElement('span');
      handle.className = `resize-handle resize-handle-${edge}`;
      handle.dataset.testid = edge === 'end' ? `resize-${action.id}` : `resize-start-${action.id}`;
      handle.addEventListener('pointerdown', (event) => {
        event.stopPropagation();
        beginActionDrag(event, action, track, edge, block);
      });
      block.append(handle);
    }
  }
  return block;
}

// Maintainer, 2026-09-18: the Song expanded as the compiler expands it — each
// arrangement entry's repeats, occurrences counted per Part — so the click
// windows are placed in Song bars. A REC records in a Part's first occurrence
// only (a later one replays its take), so only that occurrence's RECs count.
function songOccurrences(song) {
  const counts = new Map();
  const occurrences = [];
  let startBar = 1;
  for (const entry of song.arrangement ?? []) {
    const part = song.parts.find(({ id }) => id === entry.partId);
    if (!part) continue;
    for (let repeat = 0; repeat < (entry.repeats ?? 1); repeat += 1) {
      const occurrence = (counts.get(part.id) ?? 0) + 1;
      counts.set(part.id, occurrence);
      occurrences.push({ part, occurrence, startBar });
      startBar += part.bars;
    }
  }
  return { occurrences, totalBars: startBar - 1 };
}

// The windows the Song's capture-click MODE opens, in Song bars, from the one
// function the runtime uses (core/model/click-windows.js). CLICK blocks are
// left out here: they are the Part's own actions and are drawn as such; the
// runtime unions the two.
function songClickWindows(song) {
  const { occurrences, totalBars } = songOccurrences(song);
  const records = occurrences.flatMap(({ part, occurrence, startBar }) => (
    occurrence > 1 ? [] : part.actions
      .filter(({ type }) => CAPTURE_ACTIONS.includes(type))
      .map((action) => ({
        start: startBar + action.bar - 1,
        end: startBar + action.bar - 1 + (action.durationBars ?? 1),
      }))
  ));
  return {
    occurrences,
    windows: clickWindows({
      mode: song.captureMetronome, records, song: { start: 1, end: totalBars + 1 },
    }),
  };
}

// Maintainer, 2026-09-18: the lane's read-only, dashed blocks are the mode's windows
// as they fall in this Part's first occurrence. A lead-in for a REC at bar 1
// sounds in the Part before, and that Part's lane shows it; the count-in bar
// before the Song is shown nowhere.
function captureClickActionsForPart(song, part) {
  const { occurrences, windows } = songClickWindows(song);
  const first = occurrences.find((occurrence) => occurrence.part.id === part.id);
  if (!first) return [];
  const partStart = first.startBar;
  const partEnd = partStart + part.bars;
  return windows
    .map(({ start, end }) => ({ start: Math.max(start, partStart), end: Math.min(end, partEnd) }))
    .filter(({ start, end }) => end > start)
    .map(({ start, end }, index) => ({
      id: `capture-click-${part.id}-${index + 1}`,
      type: 'captureClick',
      bar: start - partStart + 1,
      durationBars: end - start,
      derived: true,
    }));
}

// S3d: blocks are self-contained, so a lane carries no In:/Out: badges.
function renderLaneRow(part, lane) {
  const row = document.createElement('div');
  row.className = 'action-row lane-row';
  row.dataset.laneId = lane.id;
  row.dataset.kind = lane.kind;
  row.dataset.testid = `lane-${lane.id}`;
  if (lane.dim) row.dataset.dim = 'true';
  if (lane.ghosts?.length) row.dataset.shared = 'true';
  // Maintainer, 2026-09-18: an empty Monitor row is hidden until a MONITOR chip is
  // in flight, so a track with nothing monitored is one lane tall.
  if (lane.kind === 'monitor' && !lane.actions?.length && !lane.ghosts?.length && chipInFlight?.kind !== 'monitorOn') {
    row.dataset.empty = 'true';
  }
  const label = document.createElement('div');
  label.className = 'action-label lane-label';
  const name = document.createElement('strong');
  name.textContent = lane.label;
  label.append(name);
  if (lane.kind === 'source') {
    const badge = readinessBadge(lane.source);
    if (badge) label.append(badge);
  }
  if (lane.kind === 'source' && sourceBlocks(currentSong(), lane.source).length === 0) {
    const remove = document.createElement('button');
    remove.type = 'button';
    remove.className = 'remove-source';
    remove.dataset.testid = `remove-source-${lane.source}`;
    remove.textContent = 'Remove';
    remove.title = `${lane.label} has no blocks in this Song`;
    remove.addEventListener('click', () => removeSource(lane.source));
    label.append(remove);
  }
  const track = document.createElement('div');
  track.className = 'action-track';
  track.dataset.laneId = lane.id;
  track.style.setProperty('--bars', String(part.bars));
  // AB: an empty spot on an Clip Lane row opens the browser on that lane.
  if (lane.kind === 'asset') {
    track.dataset.browses = 'true';
    track.addEventListener('click', (event) => {
      if (event.target !== track || chipInFlight || keyboardDrop) return;
      openAssetBrowserAtCell(lane, track, event);
    });
  }
  for (const action of lane.ghosts ?? []) track.append(renderGhostBlock(part, action));
  for (const action of [...lane.actions].sort((left, right) => left.bar - right.bar)) {
    track.append(renderActionBlock(part, action, track));
  }
  row.append(label, track);
  renderedLanes.set(lane.id, lane);
  return row;
}

// S3e: a bank-sharing Source's Monitor block, shown lighter on this Source's
// Monitor row (the bank's gate is any-on). It is the other Source's to edit.
function renderGhostBlock(part, action) {
  const ghost = document.createElement('div');
  ghost.className = 'ghost-block';
  ghost.dataset.ghost = 'true';
  ghost.dataset.kind = action.type;
  ghost.dataset.testid = `ghost-${action.id}`;
  ghost.style.setProperty('--bars', String(part.bars));
  ghost.style.setProperty('--bar', String(action.bar));
  ghost.style.setProperty('--duration', String(visualActionDuration(part, action)));
  ghost.textContent = `${sourceDisplayName(currentSong(), action.source)} · ${actionBlockLabel(action)}`;
  ghost.setAttribute('aria-hidden', 'true');
  return ghost;
}

// S3e: what Live read for a Source's track, or nothing before a prepare.
function targetsReadFor(alias) {
  const source = currentSong()?.sources.find((candidate) => candidate.alias === alias);
  return source ? editorState?.automationTargets?.[source.sourceBankId] : undefined;
}

// An automation row's targets: its Source's track, or the Master group's two.
function automationChoices(lane) {
  return lane.master ? [...MASTER_TARGET_CHOICES] : sourceTargetChoices(lane.source, targetsReadFor(lane.source));
}

// S3e: a track's automation disclosure. Collapsed, its <summary> is a thin
// margin of the Part's bars, ticked where automation starts, which also takes
// an automation chip and finds the row for it; open, its four rows.
function renderTrackGroup(part, group) {
  const song = currentSong();
  const details = document.createElement('details');
  details.className = 'track-group';
  details.dataset.testid = `group-${group.key}`;
  details.dataset.groupKey = group.key;
  // Maintainer, 2026-09-18: a track's automation group with no block is hidden
  // until an automation chip is in flight. Master keeps its row.
  if (!group.master && !groupAutomation(group).length && !AUTOMATION_CHIP_KINDS.has(chipInFlight?.kind)) {
    details.dataset.empty = 'true';
  }
  // The toggles decide; selecting a block opens its group once (selectActionAndFocus).
  details.open = groupOpen(song.id, group.key);
  const summary = document.createElement('summary');
  summary.className = 'action-row group-margin-row';
  summary.dataset.testid = `lane-${group.id}`;
  summary.dataset.laneId = group.id;
  const label = document.createElement('div');
  label.className = 'action-label lane-label group-label';
  const toggle = document.createElement('span');
  toggle.className = 'group-toggle';
  toggle.textContent = group.label;
  label.append(toggle);
  const margin = document.createElement('div');
  margin.className = 'action-track group-margin';
  margin.dataset.laneId = group.id;
  margin.style.setProperty('--bars', String(part.bars));
  for (const cell of marginCells(group, part.bars)) {
    const element = document.createElement('span');
    element.className = 'margin-cell';
    element.dataset.bar = String(cell.bar);
    if (cell.automated) element.dataset.automated = 'true';
    margin.append(element);
  }
  summary.append(label, margin);
  summary.addEventListener('click', (event) => {
    event.preventDefault();
    const open = !details.open;
    setGroupOpen(song.id, group.key, open);
    details.open = open;
    paintPaletteToggles();
  });
  renderedLanes.set(group.id, group);
  details.append(summary, ...group.rows.map((row) => renderLaneRow(part, row)));
  return details;
}

// Maintainer, 2026-09-20: a lane's tint says what kind of Source it is, not where
// it sits — every MIDI track pale blue, every audio track pale red, in the
// Part editor and in the Full Song alike.
const MIDI_TRACK_HUE = 205;
const AUDIO_TRACK_HUE = 358;

function trackHue(source) {
  return source?.type === 'midi' ? MIDI_TRACK_HUE : AUDIO_TRACK_HUE;
}

function lanesForPart(song, part) {
  const cueTypes = new Set(['cue', 'holdAtEnd', 'continueToNext']);
  const assetTypes = new Set(['launchClip', 'triggerOneShot']);
  // Compact workspace (maintainer, 2026-09-17): the Source tracks are what a REC is
  // dropped on, so they come first, under the palette; the performer cues,
  // the capture click and the Asset lanes sit at the bottom, below Master.
  const performerLanes = [{
    id: 'cues', kind: 'cue', label: 'Performer cues',
    actions: part.actions.filter(({ type }) => cueTypes.has(type)),
  }, {
    // The mode's derived windows, then the Part's own CLICK blocks.
    id: 'capture-click', kind: 'captureClick', label: 'Capture click',
    actions: [
      ...captureClickActionsForPart(song, part),
      ...part.actions.filter(({ type }) => type === 'metronome'),
    ],
  }];
  const assetsByAlias = new Map(song.assets.map((asset) => [asset.alias, asset]));
  const usedAssetLanes = [...new Set(song.assets.map(({ laneId }) => laneId))];
  for (const laneId of usedAssetLanes) {
    const rigLane = editorState.plan.rig.assetLanes.find(({ id }) => id === laneId);
    performerLanes.push({
      id: `asset-${laneId}`, kind: 'asset', laneId,
      label: preparedLaneLabel(rigLane),
      actions: part.actions.filter((action) => (
        assetTypes.has(action.type) && assetsByAlias.get(action.asset)?.laneId === laneId
      )),
    });
  }
  const lanes = [];
  const tracks = trackLanes(song, part, { label: (alias) => sourceDisplayName(song, alias) });
  song.sources.forEach((source, trackIndex) => {
    const track = tracks.sources.find((candidate) => candidate.source === source.alias);
    // S3R walk: a Source's loop lane, Monitor lane and automation are one
    // tinted block (`track`), so each track reads as one thing.
    for (const lane of [{
      id: `source-${source.alias}`, kind: 'source', source: source.alias,
      label: sourceDisplayName(song, source.alias),
      actions: part.actions.filter((action) => (
        action.source === source.alias && action.type !== 'monitorOn'
      )),
    }, track.monitor, track.group]) lanes.push({
      ...lane, track: source.alias, trackIndex, trackHue: trackHue(source),
    });
  });
  // S3R walk: the unused Sources a chip can create sit with the tracks, above
  // Master; the unused Clip Lanes sit with the Clip Lanes, at the bottom.
  // AB: while the Asset browser is open, the Clip Lanes with discovered
  // Assets show dim too, so a row has somewhere to be dragged.
  const dimLanes = chipInFlight
    ? unusedLanes(song).filter((lane) => acceptsChip(lane, chipInFlight))
    : assetBrowser ? unusedLanes(song).filter((lane) => lane.kind === 'asset') : [];
  lanes.push(...dimLanes.filter((lane) => lane.kind !== 'asset'));
  // E2: Master is a group like a track's, not a heading with four open rows.
  lanes.push(tracks.master);
  lanes.push(...performerLanes);
  lanes.push(...dimLanes.filter((lane) => lane.kind === 'asset'));
  return lanes;
}

// S3d: while a chip is in flight, the Source Bank entries and Asset lanes the
// Song does not use yet and that take the chip are dim lanes, so a first REC
// has somewhere to land. They vanish when the drag ends.
// E3 (the maintainer in the editor, 2026-09-15): a dim lane reads the same name the
// Source Bank card reads — `bankCardName`, which takes the middle step of the
// K7 rule, the first device Live reports on the track. It used to skip it, so
// the lane said `MIDI Source 1` while the card beside it said `Selector Kit
// Warm`, and the drop renamed the lane the instant the chip landed: the new
// loop is named from the same entry (`nextLoopName` in `chipCommand`). Settled
// with the maintainer: an entry with no device and no typed name keeps `Audio Source 2`
// — it has no third name to offer, and its capture route was refused as one.
// The stored ALIAS stays generic either way (see `chipCommand`); seeding that
// from the device name is a separate, larger change, on the maintainer's private todo notes.
function unusedLanes(song) {
  const rig = editorState.plan.rig;
  const usedBank = new Set(song.sources.map(({ sourceBankId }) => sourceBankId));
  const usedAssetLanes = new Set(song.assets.map(({ laneId }) => laneId));
  const discoveredLanes = new Set(assetEntries().map(({ laneId }) => laneId));
  return [
    ...(rig?.sourceBank ?? []).filter(({ id }) => !usedBank.has(id)).map((entry) => ({
      id: `bank-${entry.id}`, kind: 'bank', sourceBankId: entry.id, dim: true,
      label: bankCardName(entry), actions: [],
    })),
    ...(rig?.assetLanes ?? []).filter(({ id }) => (
      !usedAssetLanes.has(id) && discoveredLanes.has(id)
    )).map((rigLane) => ({
      id: `asset-${rigLane.id}`, kind: 'asset', laneId: rigLane.id, dim: true,
      label: preparedLaneLabel(rigLane), actions: [],
    })),
  ];
}

function currentSongLayout() {
  return editorState.analysis?.songLayouts?.find(({ songId }) => songId === currentSong()?.id);
}

function occurrenceKey(occurrence) {
  return `${occurrence.partId}:${occurrence.occurrence}:${occurrence.startBar}`;
}

const FINITE_STOPS = new Set(['finitePlaybackStop', 'overdubStop', 'storedTakeStop', 'finiteAssetStop', 'finiteMonitorOff']);
const JOINS = Object.freeze({
  playLoop: (left, right) => left.source === right.source && left.loop === right.loop,
  overdubLoop: (left, right) => left.source === right.source && left.loop === right.loop,
  monitorOn: (left, right) => left.source === right.source,
  launchClip: (left, right) => left.asset === right.asset,
});

// S3e: the blocks as placed. A block's end is its stop, so no stop is drawn;
// a block joined to the one before it (the compiler marks it `joined`) is
// drawn as one run with it; a hold is the ∞ at its Part's end.
function placedBlocks(layout) {
  const placed = [];
  for (const occurrence of layout.occurrences) {
    for (const event of occurrence.events) {
      if (FINITE_STOPS.has(event.synthetic)) continue;
      const block = {
        ...event,
        occurrenceStartBar: occurrence.startBar,
        occurrenceKey: occurrenceKey(occurrence),
        ...(event.kind === 'holdAtEnd' ? { songBar: occurrence.startBar + occurrence.bars - 1 } : {}),
      };
      const run = event.joined && JOINS[event.kind] && placed.find((candidate) => (
        candidate.kind === event.kind
        && candidate.songBar + candidate.durationBars === event.songBar
        && JOINS[event.kind](candidate, event)
      ));
      if (run) {
        run.durationBars += event.durationBars;
        run.joined = true;
      } else {
        placed.push(block);
      }
    }
  }
  return placed;
}

function fullSongEvents(song, layout) {
  const events = placedBlocks(layout);
  // Maintainer, 2026-09-18: the mode's windows over the whole Song, from the one
  // function the runtime uses; the Part editor's lane shows the same windows
  // cut to its Part. A CLICK block is a placed block like any other.
  const captureClick = clickWindows({
    mode: song.captureMetronome,
    records: events.filter(({ kind }) => CAPTURE_ACTIONS.includes(kind)).map((event) => ({
      start: event.songBar, end: event.songBar + (event.durationBars ?? 1),
    })),
    song: { start: 1, end: layout.totalBars + 1 },
  }).map(({ start, end }) => ({ start: Math.max(1, start), end: Math.min(end, layout.totalBars + 1) }))
    .filter(({ start, end }) => end > start)
    .map(({ start, end }, index) => {
      const owner = layout.occurrences.find((occurrence) => (
        start >= occurrence.startBar && start < occurrence.startBar + occurrence.bars
      )) ?? layout.occurrences[0];
      return {
        actionId: `capture-click:${index + 1}`, kind: 'captureClick',
        songBar: start, durationBars: end - start, derived: true,
        ownerPartId: owner?.partId, occurrenceKey: owner ? occurrenceKey(owner) : undefined,
      };
    });
  return [...events, ...captureClick].sort((left, right) => (
    left.songBar - right.songBar || left.actionId.localeCompare(right.actionId)
  ));
}

// S3e: the Full Song's lanes are the Part editor's, labelled the same, with
// each Source's Monitor and automation rows in a group that opens and closes
// with the Part editor's.
function fullSongLanes(song, events) {
  const cueTypes = new Set(['cue', 'holdAtEnd', 'continueToNext']);
  const assetTypes = new Set(['launchClip', 'triggerOneShot']);
  const automationTypes = new Set(['setParam', 'rampParam']);
  const automation = events.filter(({ kind }) => automationTypes.has(kind));
  // S3e walk (maintainer, 2026-09-10): per track a Monitor strip and an automation
  // strip, and Master's; the blocks themselves are the Part editor's to show.
  const monitorOf = (alias) => events.filter((event) => event.kind === 'monitorOn' && event.source === alias);
  // Maintainer, 2026-09-20: the Full Song reads in the Part editor's order — the
  // Source tracks first, then Master, then the performer cues, the capture
  // click and the Asset lanes (that order is `lanesForPart`). A Monitor or
  // automation strip with nothing on it is not drawn at all; in the Part
  // editor those rows sit inside a fold, and an empty fold here was 2N rows
  // of nothing between the tracks.
  const lanes = [];
  // `track`/`trackHue` are the Part editor's, and carry its tinted block and
  // its hue over to the Full Song.
  song.sources.forEach((source, trackIndex) => {
    const label = sourceDisplayName(song, source.alias);
    const track = { track: source.alias, trackIndex, trackHue: trackHue(source) };
    lanes.push({
      ...track,
      id: `source-${source.alias}`, kind: 'source', label, source: source.alias,
      events: events.filter((event) => event.source === source.alias && event.kind !== 'monitorOn'),
    });
    const sharing = song.sources.filter((other) => (
      other.alias !== source.alias && source.sourceBankId && other.sourceBankId === source.sourceBankId
    ));
    lanes.push({
      ...track,
      id: `monitor-${source.alias}`, kind: 'margin', label: 'Monitor',
      monitor: monitorOf(source.alias),
      ghosts: sharing.flatMap(({ alias }) => monitorOf(alias)),
      events: [],
    }, {
      ...track,
      id: `automation-${source.alias}`, kind: 'margin', label: `${label} automation`, monitor: [], ghosts: [],
      events: automation.filter((event) => automationOwner(event.target, song.sources) === source.alias),
    });
  });
  lanes.push({
    id: `automation-${MASTER_KEY}`, kind: 'margin', label: 'Master', monitor: [], ghosts: [],
    events: automation.filter((event) => automationOwner(event.target, song.sources) === null),
  });
  lanes.push({
    id: 'cues', kind: 'cue', label: 'Performer cues',
    events: events.filter(({ kind }) => cueTypes.has(kind)),
  }, {
    id: 'capture-click', kind: 'captureClick', label: 'Capture click',
    events: events.filter(({ kind }) => kind === 'captureClick' || kind === 'metronome'),
  });
  // S2d: a Part's key override is a Song-level write at the Part boundary.
  const keys = events.filter(({ kind }) => kind === 'setKey');
  if (keys.length) lanes.push({ id: 'keys', kind: 'key', label: 'Part keys', events: keys });
  const assetsByAlias = new Map(song.assets.map((asset) => [asset.alias, asset]));
  for (const laneId of [...new Set(song.assets.map(({ laneId }) => laneId))]) {
    const rigLane = editorState.plan.rig.assetLanes.find(({ id }) => id === laneId);
    lanes.push({
      id: `asset-${laneId}`, kind: 'asset', laneId,
      label: preparedLaneLabel(rigLane),
      events: events.filter((event) => (
        assetTypes.has(event.kind) && assetsByAlias.get(event.asset)?.laneId === laneId
      )),
    });
  }
  return lanes.filter((lane) => (
    lane.kind !== 'margin'
    || lane.monitor.length > 0 || lane.ghosts.length > 0 || lane.events.length > 0
  ));
}

// A group's margin across the Song: a cell per bar, coloured where monitoring
// is on, ticked where automation starts; a double-click opens that bar's Part.
function fullSongMargin(song, layout, lane) {
  const track = document.createElement('div');
  track.className = 'full-song-track full-song-margin';
  const covers = (event, bar) => event.songBar <= bar && bar < event.songBar + (event.durationBars ?? 1);
  for (let bar = 1; bar <= layout.totalBars; bar += 1) {
    const cell = document.createElement('span');
    cell.className = 'margin-cell';
    cell.dataset.bar = String(bar);
    if (lane.monitor.some((event) => covers(event, bar))) cell.dataset.monitored = 'true';
    else if (lane.ghosts.some((event) => covers(event, bar))) cell.dataset.monitored = 'ghost';
    if (lane.events.some((event) => covers(event, bar))) cell.dataset.automated = 'true';
    cell.addEventListener('dblclick', () => {
      const occurrence = layout.occurrences.find(({ startBar, bars }) => startBar <= bar && bar < startBar + bars);
      if (occurrence) openPart(occurrence.partId);
    });
    track.append(cell);
  }
  const row = fullSongRow(lane.label, '', track);
  row.classList.add('full-song-margin-row');
  row.dataset.testid = `full-${lane.id}`;
  return row;
}

function fullEventLabel(song, event) {
  if (event.kind === 'captureClick') return 'Capture click';
  if (event.kind === 'holdAtEnd') return '∞';
  if (event.kind === 'setKey') return `${ACTION_LABELS.setKey} ${actionTarget({ ...event, type: event.kind }) ?? ''}`.trim();
  return blockLabel({ ...event, type: event.kind }, { assetLabel: (alias) => assetDisplayLabel(song, alias) });
}

function selectFullOccurrence(song, occurrence) {
  selectedOccurrenceKey = occurrenceKey(occurrence);
  selectedCardPartId = occurrence.partId;
  selectedPartId = occurrence.partId;
  selectedActionId = undefined;
  for (const candidate of elements.fullSongCanvas.querySelectorAll('.full-song-part')) {
    candidate.dataset.selected = String(candidate.dataset.occurrenceKey === selectedOccurrenceKey);
  }
  renderPartEditor();
  renderPartTabs(song);
  renderedSectionKeys.delete('partTabs');
}

function fullSongRow(labelText, subtitleText, track, badge = null) {
  const row = document.createElement('div');
  row.className = 'full-song-row';
  const label = document.createElement('div');
  label.className = 'full-song-lane-label';
  label.textContent = labelText;
  if (badge) label.append(badge);
  if (subtitleText) {
    const subtitle = document.createElement('small');
    subtitle.textContent = subtitleText;
    label.append(subtitle);
  }
  row.append(label, track);
  return row;
}

function renderFullSongLayout(song) {
  const layout = currentSongLayout();
  elements.fullSongCanvas.replaceChildren();
  if (!layout) {
    const unavailable = document.createElement('p');
    unavailable.className = 'empty-inspector';
    unavailable.dataset.testid = 'full-song-unavailable';
    unavailable.textContent = 'Layout unavailable';
    elements.fullSongCanvas.append(unavailable);
    delete elements.fullSongCanvas.dataset.totalBars;
    return;
  }
  const validKeys = new Set(layout.occurrences.map(occurrenceKey));
  if (!validKeys.has(selectedOccurrenceKey)) selectedOccurrenceKey = undefined;
  // Maintainer, 2026-09-20: the "N finite bars" badge is gone from the header. The
  // numbers stay on the canvas, where a test (and a reader of the DOM) can
  // still see what the layout came to.
  elements.fullSongCanvas.dataset.totalBars = String(layout.totalBars);
  elements.fullSongCanvas.dataset.holds = String(layout.holds.length);
  elements.fullSongCanvas.style.setProperty('--total-bars', String(Math.max(1, layout.totalBars)));
  elements.fullSongCanvas.style.setProperty('--bar-width', `${elements.fullSongZoom.value}px`);
  elements.fullSongCanvas.dataset.fit = String(fullSongFit);

  const ruler = document.createElement('div');
  ruler.className = 'full-song-ruler';
  for (let boundary = 0; boundary <= layout.totalBars; boundary += 1) {
    const label = document.createElement('span');
    label.style.setProperty('--boundary', String(boundary));
    label.textContent = boundary === layout.totalBars ? 'End' : String(boundary + 1);
    ruler.append(label);
  }
  // Maintainer, 2026-09-20: the ruler's label column is empty, as the Part
  // editor's is — the numbers say what they are.
  elements.fullSongCanvas.append(fullSongRow('', '', ruler));

  const partsTrack = document.createElement('div');
  partsTrack.className = 'full-song-track full-song-parts';
  for (const occurrence of layout.occurrences) {
    const key = occurrenceKey(occurrence);
    const item = document.createElement('button');
    item.type = 'button';
    item.className = 'full-song-part';
    item.dataset.occurrenceKey = key;
    item.dataset.testid = `full-occurrence-${occurrence.partId}-${occurrence.occurrence}`;
    item.dataset.selected = String(key === selectedOccurrenceKey);
    item.dataset.hold = String(occurrence.manualHold);
    item.style.setProperty('--start-bar', String(occurrence.startBar));
    item.style.setProperty('--duration', String(occurrence.bars));
    item.setAttribute('aria-label', `${occurrence.partName}, occurrence ${occurrence.occurrence}, bars ${occurrence.startBar} through ${occurrence.endBar - 1}${occurrence.manualHold ? ', indefinite hold after' : ''}`);
    const name = document.createElement('strong');
    name.textContent = occurrence.partName;
    const detail = document.createElement('small');
    detail.textContent = `#${occurrence.occurrence} · ${occurrence.startBar}–${occurrence.endBar - 1}${occurrence.derivedRepeat ? ` · derived repeat${occurrence.capturesSkipped ? ` · ${occurrence.capturesSkipped} capture${occurrence.capturesSkipped === 1 ? '' : 's'} skipped` : ''}` : ''}`;
    // Maintainer, 2026-09-18: the Parts row is thin, like the editor's; the detail
    // line is the block's tooltip.
    item.title = detail.textContent;
    item.append(name, detail);
    item.addEventListener('click', () => selectFullOccurrence(song, occurrence));
    item.addEventListener('dblclick', () => openPart(occurrence.partId));
    partsTrack.append(item);
  }
  elements.fullSongCanvas.append(fullSongRow('Part occurrences', '', partsTrack));

  const events = fullSongEvents(song, layout);
  const fullTrack = (lane) => {
    const track = document.createElement('div');
    track.className = 'full-song-track';
    for (const event of lane.events.filter(({ songBar }) => songBar <= layout.totalBars)) {
      track.append(fullSongBlock(song, layout, event));
    }
    const row = fullSongRow(
      lane.label, '', track,
      lane.kind === 'source' ? readinessBadge(lane.source) : null,
    );
    row.dataset.kind = lane.kind;
    row.dataset.testid = `full-lane-${lane.id}`;
    return row;
  };
  // Maintainer, 2026-09-20: the delineation the Part editor draws round a track —
  // its loop lane, its Monitor strip and its automation strip in one tinted
  // box that spans the lane labels too — reaches the Full Song as well, with
  // the same hue per track so the two surfaces read as one Set.
  let block;
  for (const lane of fullSongLanes(song, events)) {
    const row = lane.kind === 'margin'
      ? fullSongMargin(song, layout, lane)
      : fullTrack(lane);
    if (lane.track === undefined) {
      block = undefined;
      elements.fullSongCanvas.append(row);
      continue;
    }
    if (block?.dataset.track !== lane.track) {
      block = document.createElement('div');
      block.className = 'track-block full-song-track-block';
      block.dataset.track = lane.track;
      block.style.setProperty('--track-hue', String(lane.trackHue));
      elements.fullSongCanvas.append(block);
    }
    block.append(row);
  }
}

// S3e: one placed block (or a joined run) in the Part editor's words.
function fullSongBlock(song, layout, event) {
  const item = document.createElement('button');
  item.type = 'button';
  item.className = 'full-song-event';
  item.dataset.kind = event.kind;
  item.dataset.point = String(!['captureClick', ...BLOCKS].includes(event.kind));
  item.dataset.derived = String(Boolean(event.derived || event.synthetic));
  if (event.joined) item.dataset.joined = 'true';
  item.dataset.testid = `full-action-${event.actionId}`;
  item.style.setProperty('--start-bar', String(event.songBar));
  const durationBars = Number.isInteger(event.durationBars) ? event.durationBars : 1;
  item.dataset.duration = String(durationBars);
  item.style.setProperty('--duration', String(durationBars));
  item.textContent = fullEventLabel(song, event);
  const spoken = event.kind === 'holdAtEnd' ? 'Hold at end' : item.textContent;
  item.setAttribute('aria-label', `${spoken}, song bar ${event.songBar}${event.derived ? ', derived' : ''}`);
  const occurrence = layout.occurrences.find((candidate) => occurrenceKey(candidate) === event.occurrenceKey);
  item.addEventListener('click', (clickEvent) => {
    clickEvent.stopPropagation();
    if (occurrence) selectFullOccurrence(song, occurrence);
  });
  item.addEventListener('dblclick', (doubleClickEvent) => {
    doubleClickEvent.stopPropagation();
    openPart(event.ownerPartId ?? occurrence?.partId, event.ownerActionId);
  });
  return item;
}

function inspectorField(label, name, value, type = 'number') {
  const wrapper = document.createElement('label');
  wrapper.className = 'field';
  wrapper.textContent = label;
  const input = document.createElement('input');
  input.type = type;
  input.name = name;
  input.value = String(value ?? '');
  if (type === 'number') {
    if (name === 'warningBars') input.min = '0';
    if (['bar', 'durationBars', 'cycles'].includes(name)) input.min = '1';
    input.step = '1';
  }
  wrapper.append(input);
  return { wrapper, input };
}

function inspectorSelect(label, name, choices, selected) {
  const wrapper = document.createElement('label');
  wrapper.className = 'field';
  wrapper.textContent = label;
  const select = document.createElement('select');
  select.name = name;
  select.append(...choices.map((choice) => option(
    String(choice.value), choice.label, String(choice.value) === String(selected),
    choice.disabled,
  )));
  wrapper.append(select);
  return { wrapper, select };
}

function updateSelectedAction(patch) {
  const action = currentAction();
  return execute({
    type: 'updateAction', songId: currentSong().id, partId: currentPart().id,
    actionId: action.id, patch,
  });
}

// Series TV (maintainer, 2026-09-19): a PLAY of a MIDI loop may play its take
// transposed — by semitones, or by degrees of the key in force (the Part's,
// else the Song's). One row: the unit, the amount (−12..12, never 0; the
// blank clears), and a clear. An audio Source's PLAY gets the schema's words
// instead of the row. A degrees PLAY with no key in force is a finding on
// the chip (`transpose.no_key`), as any other compile error is.
// The maintainer at the rig, 2026-09-23: "+5°" read as "up a 5th" and played a 6th.
// The amount counts scale steps (a 5th is four steps up; the arithmetic in
// core/model/transpose.js works in every scale, where "a 5th" does not), so
// the unit says steps and each choice names the interval it makes in a
// seven-note scale. The chip and the clip keep the short form, `+4°`.
const TRANSPOSE_UNIT_LABELS = Object.freeze({ semitones: 'Semitones', degrees: 'Scale steps' });
const TRANSPOSE_REFUSED_AUDIO = 'a transpose needs a MIDI Source; an audio take cannot be transposed';
const STEP_INTERVAL_NAMES = Object.freeze([
  '', '2nd', '3rd', '4th', '5th', '6th', '7th', 'octave', '9th', '10th', '11th', '12th', '13th',
]);

function transposeAmountChoices(unit) {
  const choices = [{ value: '', label: '—' }];
  for (let amount = TRANSPOSE_RANGE; amount >= -TRANSPOSE_RANGE; amount -= 1) {
    if (amount === 0) continue;
    const signed = `${amount > 0 ? '+' : ''}${amount}`;
    const label = unit === 'degrees'
      ? `${signed}° · ${STEP_INTERVAL_NAMES[Math.abs(amount)]} ${amount > 0 ? 'up' : 'down'}`
      : signed;
    choices.push({ value: String(amount), label });
  }
  return choices;
}

function renderTransposeRow(action) {
  const source = currentSong().sources.find(({ alias }) => alias === action.source);
  if (source && source.type !== 'midi') {
    const refused = document.createElement('p');
    refused.className = 'field transpose-refused';
    refused.dataset.testid = 'transpose-refused';
    refused.textContent = `Transpose · ${TRANSPOSE_REFUSED_AUDIO}`;
    elements.inspector.append(refused);
    return;
  }
  const current = action.transpose ?? null;
  let unitChoice = current?.unit ?? TRANSPOSE_UNITS[0];
  const unit = inspectorSelect(
    'Transpose', 'transposeUnit',
    TRANSPOSE_UNITS.map((value) => ({ value, label: TRANSPOSE_UNIT_LABELS[value] })), unitChoice,
  );
  const amount = inspectorSelect('Amount', 'transposeAmount', transposeAmountChoices(unitChoice), current ? String(current.amount) : '');
  const apply = () => {
    const chosen = amount.select.value === '' ? null : { unit: unitChoice, amount: Number(amount.select.value) };
    if (chosen === null && current === null) return Promise.resolve();
    return updateSelectedAction({ transpose: chosen });
  };
  unit.select.addEventListener('change', () => {
    unitChoice = unit.select.value;
    const kept = amount.select.value;
    amount.select.replaceChildren(...transposeAmountChoices(unitChoice).map((choice) => option(choice.value, choice.label, choice.value === kept)));
    void apply();
  });
  amount.select.addEventListener('change', () => void apply());
  elements.inspector.append(unit.wrapper, amount.wrapper);
  if (current) {
    const clear = document.createElement('button');
    clear.type = 'button';
    clear.className = 'transpose-clear';
    clear.dataset.testid = 'transpose-clear';
    clear.textContent = 'Clear transpose';
    clear.addEventListener('click', () => void updateSelectedAction({ transpose: null }));
    elements.inspector.append(clear);
  }
}

function renderInspector() {
  const action = currentAction();
  elements.inspector.replaceChildren();
  if (!action) {
    const empty = document.createElement('p');
    empty.className = 'empty-inspector';
    empty.textContent = 'Select an action block to inspect it.';
    elements.inspector.append(empty);
    return;
  }
  // Maintainer, 2026-09-18: duplicate and delete are icons beside the title.
  const titleRow = document.createElement('div');
  titleRow.className = 'inspector-title-row';
  const title = document.createElement('h3');
  title.textContent = actionFullLabel(action);
  titleRow.append(title);
  elements.inspector.append(titleRow);

  const loopTypes = new Set(['recordLoop', 'playLoop', 'overdubLoop']);
  const assetTypes = new Set(['launchClip', 'triggerOneShot']);
  // Maintainer, 2026-09-18: no Lane picker — a block is dragged to another lane —
  // and the loop is renamed here, since the lane cards no longer list loops.
  // S3d walk: the inspector offers the block's ▾ choice too (S3e: an
  // automation block's target).
  if (MENU_ACTIONS.has(action.type)) {
    const { name, title, current, choices } = blockChoices(action);
    const field = inspectorSelect(title, name, choices, current);
    field.select.addEventListener('change', () => void chooseForBlock(action, field.select.value));
    elements.inspector.append(field.wrapper);
  }
  if (loopTypes.has(action.type) && action.loop) {
    const loopName = inspectorField('Loop name', 'loopName', action.loop, 'text');
    loopName.input.addEventListener('change', () => {
      const name = loopName.input.value.trim();
      if (!name || name === action.loop) return;
      void execute({
        type: 'renameSourceLoop', songId: currentSong().id, source: action.source, loop: action.loop, name,
      });
    });
    elements.inspector.append(loopName.wrapper);
  }
  if (action.type === 'playLoop') renderTransposeRow(action);
  if (action.type === 'overdubLoop') {
    // Series OD: the length in the loop's cycles, which is how it resizes.
    const cycleBars = overdubCycleBars(action);
    const cycles = cycleBars ? Math.max(1, Math.round(action.durationBars / cycleBars)) : null;
    const line = document.createElement('p');
    line.className = 'inspector-note';
    line.dataset.testid = 'inspector-overdub-cycles';
    line.textContent = cycles === null
      ? `${action.durationBars} bar${action.durationBars === 1 ? '' : 's'} · no take yet`
      : `${cycles} cycle${cycles === 1 ? '' : 's'} · ${action.durationBars} bar${action.durationBars === 1 ? '' : 's'}`;
    elements.inspector.append(line);
  }
  if (assetTypes.has(action.type)) {
    const asset = inspectorSelect('Clip', 'asset', currentSong().assets.map(({ alias }) => ({
      value: alias, label: `${alias} · ${assetDisplayLabel(currentSong(), alias)}`,
    })), action.asset);
    asset.select.addEventListener('change', () => void updateSelectedAction({ asset: asset.select.value }));
    elements.inspector.append(asset.wrapper);
  }

  const warning = inspectorSelect(
    'Warning bars', 'warningBars', warningChoices(action.warningBars, action.type), action.warningBars,
  );
  warning.select.addEventListener('change', () => void execute({
    type: 'updateAction', songId: currentSong().id, partId: currentPart().id,
    actionId: action.id, patch: { warningBars: Number(warning.select.value) },
  }));
  elements.inspector.append(warning.wrapper);

  // Maintainer, 2026-09-18: no Quantization — every scheduled action fires on the bar.

  if (action.type === 'setParam') {
    const value = inspectorField('Value', 'value', action.value, 'text');
    value.input.addEventListener('change', () => {
      const numeric = Number(value.input.value);
      void updateSelectedAction({
        value: value.input.value !== '' && Number.isFinite(numeric) ? numeric : value.input.value,
      });
    });
    elements.inspector.append(value.wrapper);
  }
  if (action.type === 'rampParam') {
    const from = inspectorField('From', 'from', action.from, 'number');
    from.input.addEventListener('change', () => void updateSelectedAction({ from: Number(from.input.value) }));
    const to = inspectorField('To', 'to', action.to, 'number');
    to.input.addEventListener('change', () => void updateSelectedAction({ to: Number(to.input.value) }));
    elements.inspector.append(from.wrapper, to.wrapper);
  }

  if (action.type === 'cue') {
    const text = inspectorField('Cue text', 'text', action.text, 'text');
    text.input.addEventListener('change', () => void execute({
      type: 'updateAction', songId: currentSong().id, partId: currentPart().id,
      actionId: action.id, patch: { text: text.input.value },
    }));
    elements.inspector.append(text.wrapper);
  }
  // Maintainer, 2026-09-18: duplicate is Option-drag or ⌘D, delete is the Delete key.
}

// S3a: User Timing, zero cost, no flag: `editor:render` and
// `editor:part-editor` are read by hud/test/editor-render-cost.spec.js.
function measured(name, paint) {
  const start = performance.now();
  try {
    return paint();
  } finally {
    performance.measure(name, { start });
  }
}

// EC4: bars, repeats, key and hold, beside the Part title. The Parts deck is
// gone; the folder tabs rename/reorder/duplicate/delete, and this edits the one
// open Part. Painted in its own section so an unrelated frame (or selecting an
// action block) never rebuilds it and steals a field's caret.
function partMetaInputs() {
  const song = currentSong();
  const part = currentPart();
  const entry = song?.arrangement?.find(({ partId }) => partId === part?.id);
  return [
    part?.id,
    part?.bars,
    entry?.repeats,
    JSON.stringify(part?.key ?? null),
    // The Part-key "add" button inherits the Song key, so the meta must repaint
    // when the Song key changes or that button keeps a stale source.
    JSON.stringify(song?.key ?? null),
    part?.actions?.some((action) => action.type === 'holdAtEnd') ?? false,
  ];
}

function renderPartMeta() {
  const song = currentSong();
  const part = currentPart();
  if (!part) {
    elements.partMeta.replaceChildren();
    return;
  }
  const entry = song.arrangement.find(({ partId }) => partId === part.id);
  const duration = labeledNumber('Bars', part.bars, `duration-${part.id}`);
  duration.input.addEventListener('change', () => void execute({
    type: 'setPartDuration', songId: song.id, partId: part.id, bars: Number(duration.input.value),
  }));
  const repeats = labeledNumber('Repeats', entry?.repeats ?? 1, `repeats-${part.id}`);
  repeats.input.addEventListener('change', () => void execute({
    type: 'setPartRepeat', songId: song.id, partId: part.id, repeats: Number(repeats.input.value),
  }));
  const partKey = renderPartKey(song, part);
  const hold = document.createElement('label');
  hold.className = 'hold-field';
  const holdInput = document.createElement('input');
  holdInput.type = 'checkbox';
  holdInput.checked = part.actions.some((action) => action.type === 'holdAtEnd');
  holdInput.dataset.testid = `hold-${part.id}`;
  holdInput.addEventListener('change', () => void execute({
    type: 'setManualHold', songId: song.id, partId: part.id, enabled: holdInput.checked,
  }));
  hold.append(holdInput, document.createTextNode('Hold at end'));
  elements.partMeta.replaceChildren(duration.wrapper, repeats.wrapper, partKey, hold);
}

function partEditorInputs() {
  const song = currentSong();
  const part = currentPart();
  return [
    song,
    part?.id,
    editorState?.plan?.rig,
    editorState?.plan?.warningBars,
    editorState?.sources,
    editorState?.assets,
    editorState?.analysis?.captures?.filter((capture) => (
      capture.songId === song?.id && capture.partId === part?.id
    )),
    selectedActionId,
    chipInFlight?.testId ?? null,
    editorState?.automationTargets,
  ];
}

// S3e: one toggle in the Part header opens or closes every track group.
function allGroupsOpen() {
  const groups = [...elements.actionGrid.querySelectorAll('.track-group')];
  return groups.length > 0 && groups.every((group) => group.open);
}

// S3e walk: the palette's CUES and AUTOMATION labels are the toggles.
// S3e walk: the palette's AUTOMATION label opens and closes every track's
// automation; Master is always open.
function paintPaletteToggles() {
  elements.palette.querySelector('[data-toggle="automation"]')
    ?.setAttribute('aria-expanded', String(allGroupsOpen()));
}

function togglePaletteSection() {
  const song = currentSong();
  if (!song) return;
  setAllGroupsOpen(song.id, !allGroupsOpen());
  renderPartEditor();
}

// Called directly (a selection, a drop, Escape) it always paints; from render()
// it paints only when its inputs changed. Never while a drag owns its block.
function renderPartEditor({ force = true } = {}) {
  if (dragInFlight || openMenuActionId) {
    partEditorDirty = true;
    return;
  }
  paintSection('partEditor', partEditorInputs, () => (
    measured('editor:part-editor', paintPartEditor)
  ), { force });
}

function paintPartEditor() {
  const part = currentPart();
  // E1 keeps exactly one panel on screen, and `paintPanels` is what decides
  // which. Maintainer, 2026-09-20: this used to un-hide the Part editor on its own,
  // so a single click on a Full Song block (which repaints the Part editor
  // behind it) dropped the whole editor in ABOVE the viewer and the block
  // slid out from under the second click of a double-click.
  elements.partEditor.hidden = !part || selectedPanel === 'fullSong';
  if (!part) return;
  if (!part.actions.some((action) => action.id === selectedActionId)) selectedActionId = undefined;
  elements.selectedPartName.textContent = part.name;
  paintSection('partMeta', partMetaInputs, renderPartMeta);
  // AB: the palette's Asset chips are the Song's, so its key carries them.
  paintSection('palette', () => [assetEntries(), (currentSong()?.assets ?? []).map(({ preparedId }) => preparedId)], paintPalette);
  elements.barRuler.replaceChildren();
  const spacer = document.createElement('span');
  const labels = document.createElement('div');
  labels.className = 'bar-labels';
  labels.style.setProperty('--bars', String(part.bars));
  for (let boundary = 0; boundary <= part.bars; boundary += 1) {
    const label = document.createElement('span');
    label.textContent = boundary === part.bars ? 'End' : String(boundary + 1);
    label.style.setProperty('--boundary', String(boundary));
    labels.append(label);
  }
  elements.barRuler.append(spacer, labels);
  renderedLanes.clear();
  const lanes = lanesForPart(currentSong(), part);
  const rendered = [];
  let block;
  for (const lane of lanes) {
    const element = lane.kind === 'group'
      ? renderTrackGroup(part, lane)
      : renderLaneRow(part, lane);
    if (lane.track === undefined) {
      block = undefined;
      rendered.push(element);
      continue;
    }
    if (block?.dataset.track !== lane.track) {
      block = document.createElement('div');
      block.className = 'track-block';
      block.dataset.track = lane.track;
      block.style.setProperty('--track-hue', String(lane.trackHue));
      rendered.push(block);
    }
    block.append(element);
  }
  elements.actionGrid.replaceChildren(...rendered);
  paintPaletteToggles();
  if (!part.actions.length) {
    const empty = document.createElement('p');
    empty.className = 'empty-inspector lane-empty';
    empty.textContent = 'This Part has no blocks yet. Drag one from the palette onto a lane.';
    elements.actionGrid.prepend(empty);
  }
  // Maintainer, 2026-09-18: the "N captures run once" line under the lanes is gone.
  renderInspector();
}

// S3d: the palette is its own section, keyed on the discovered Assets, so a
// chip picked up keeps its node (and its pointer capture) while the lanes
// repaint under it.
function currentPaletteRows() {
  const song = currentSong();
  return paletteRows(assetEntries(), {
    usedPreparedIds: new Set((song?.assets ?? []).map(({ preparedId }) => preparedId)),
  });
}

function paintPalette() {
  renderPalette(elements.palette, currentPaletteRows(), {
    onPointerDown: (event, chip, chipElement) => beginChipDrag(event, chip, chipElement, chipHooks),
    onToggle: togglePaletteSection,
    onBrowse: () => {
      // The chip is a toggle: open, or close the one it opened.
      if (assetBrowser) {
        closeAssetBrowser();
        return;
      }
      showAssetBrowser({
        placement: 'drag to a lane · or click, then a lane',
        onPick: (entry) => pickUpChip(assetChip(entry)),
      });
    },
  });
  // AB: the palette repainted (the Song's Assets changed); the open list
  // moves into the new drawer and shows the new ticks.
  if (assetBrowser) {
    assetBrowser.mount(assetDrawer());
    const song = currentSong();
    assetBrowser.update({
      entries: assetEntries(),
      usedIds: new Set((song?.assets ?? []).map(({ preparedId }) => preparedId)),
    });
  }
}

function assetDrawer() {
  return elements.palette.querySelector('[data-testid="palette-assets-drawer"]');
}

// AB (maintainer, 2026-09-23): the Asset browser, one at a time. A catalogue entry
// becomes the same chip the palette would have held for it, so a pick goes
// down the drop path every chip takes (`chipCommand` reuses the Song's Asset
// or adds the prepared one).
let assetBrowser = null;

function closeAssetBrowser() {
  assetBrowser?.close();
  assetBrowser = null;
}

function assetChip(entry) {
  return { kind: 'launchClip', durationBars: 'partEnd', label: entry.label, testId: `chip-asset-${entry.id}`, asset: entry };
}

// The list drops down under the Assets chips; while it is open the Asset
// Lane rows that have discovered Assets show dim, so a row has somewhere to
// be dragged.
function showAssetBrowser({ laneId, placement, onPick }) {
  if (editingLocked()) return;
  closeAssetBrowser();
  closeGestureMenu();
  closeBlockMenu();
  const song = currentSong();
  const drawer = assetDrawer();
  if (!drawer) return;
  // Focus goes back where it came from when the browser closes with nothing
  // else taking it (a pick's pick-up or selection runs after and takes it).
  const opener = document.activeElement;
  assetBrowser = openAssetBrowser({
    container: drawer,
    laneId,
    placement,
    entries: assetEntries(),
    lanes: editorState?.plan?.rig?.assetLanes ?? [],
    usedIds: new Set((song?.assets ?? []).map(({ preparedId }) => preparedId)),
    onPick,
    onDrag: (entry, event, row) => beginChipDrag(event, assetChip(entry), row, browserChipHooks),
    onClose: () => {
      assetBrowser = null;
      renderPartEditor();
      if (!document.activeElement || document.activeElement === document.body) {
        opener?.focus?.({ preventScroll: true });
      }
    },
  });
  renderPartEditor();
}

// Escape closes the panel from anywhere (an armed chip's Escape comes first).
document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape' && assetBrowser && !keyboardDrop) closeAssetBrowser();
});

// A row dragged out of the browser is the palette's chip drag with the row
// as the chip; the list stays for the next row.
const browserChipHooks = {
  start: startChip,
  target: laneTargetAt,
  drop: dropChip,
  end: endChip,
};

// The lane-cell door: an empty spot on an Clip Lane row opens the browser
// on that lane's tab, and a pick lands at that bar. An Asset from another
// lane lands on its own lane at the same bar (the row appears with it).
function openAssetBrowserAtCell(lane, track, event) {
  const part = currentPart();
  if (!part) return;
  const rect = track.getBoundingClientRect();
  const bar = Math.max(1, Math.min(part.bars, Math.floor((event.clientX - rect.left) / rect.width * part.bars) + 1));
  showAssetBrowser({
    laneId: lane.laneId,
    placement: `${lane.label} · bar ${bar}`,
    onPick: (entry) => {
      const chip = assetChip(entry);
      const target = entry.laneId === lane.laneId
        ? lane
        : { id: `asset-${entry.laneId}`, kind: 'asset', laneId: entry.laneId, label: assetLaneLabel(entry.laneId) };
      void placeChip(chip, target, bar)
        .then((actionId) => { if (actionId) selectActionAndFocus(actionId); })
        .catch(() => undefined);
    },
  });
}

function assetLaneLabel(laneId) {
  const rigLane = editorState?.plan?.rig?.assetLanes?.find(({ id }) => id === laneId);
  return rigLane ? preparedLaneLabel(rigLane) : laneId;
}

function laneLabelOf(lane) {
  if (lane.kind === 'monitor') return `${lane.source}-monitor`;
  if (lane.kind === 'automation') return `${lane.source ?? 'master'}-automation`;
  return lane.label ?? lane.source ?? lane.id;
}

// S3d: the command a chip sends where it lands. Every drop is one command,
// `validateDrop: true`, and a refusal comes back with the model's reason.
function chipCommand(chip, lane, bar, actionId) {
  const song = currentSong();
  const part = currentPart();
  const where = { songId: song.id, partId: part.id, validateDrop: true };
  const durationBars = chipDuration(chip, part.bars, bar);
  const block = { id: actionId, type: chip.kind, bar, ...(durationBars === undefined ? {} : { durationBars }) };
  if (lane.kind === 'bank') {
    const entry = editorState.plan.rig.sourceBank.find(({ id }) => id === lane.sourceBankId);
    const alias = bankSourceName(entry) ?? stablePreparedLabel(entry);
    const preparedSource = { sourceBankId: entry.id, alias };
    if (chip.kind === 'playLoop' || chip.kind === 'overdubLoop') {
      throw new Error(`${alias} has no loop yet · drop a REC before ${chip.kind === 'playLoop' ? 'a PLAY' : 'an OVERDUB'}`);
    }
    if (chip.kind === 'recordLoop') {
      return {
        type: 'addPreparedAction', ...where, preparedSource, createLoop: true,
        action: { ...block, loop: nextLoopName(song, { alias }, namedEntry(entry)) },
      };
    }
    return { type: 'addPreparedAction', ...where, preparedSource, action: block };
  }
  if (lane.kind === 'source') {
    const source = song.sources.find(({ alias }) => alias === lane.source);
    const entry = editorState.plan.rig?.sourceBank?.find(({ id }) => id === source.sourceBankId);
    if (chip.kind === 'recordLoop') {
      return {
        type: 'addRecordAction', ...where, actionId, source: source.alias, bar, durationBars,
        loop: nextLoopName(song, source, namedEntry(entry)), createLoop: true,
      };
    }
    if (chip.kind === 'playLoop') {
      const loop = playLoopDefault(song, part.id, bar, source.alias);
      if (!loop) throw new Error(`${source.alias} has no loop yet · drop a REC before a PLAY`);
      return { type: 'addAction', ...where, action: { ...block, source: source.alias, loop } };
    }
    if (chip.kind === 'overdubLoop') {
      // Series OD: one cycle of the loop recorded before this bar.
      const loop = playLoopDefault(song, part.id, bar, source.alias);
      if (!loop) throw new Error(`${source.alias} has no loop yet · drop a REC before an OVERDUB`);
      const geometry = captureCycleGeometry(song, source.alias, loop);
      const cycleBars = geometry.status === 'ok' ? geometry.cycleBars : null;
      const length = chipDuration(chip, part.bars, bar, { cycleBars });
      return { type: 'addAction', ...where, action: { ...block, durationBars: length, source: source.alias, loop } };
    }
    return { type: 'addAction', ...where, action: { ...block, source: source.alias } };
  }
  if (lane.kind === 'asset') {
    const existing = song.assets.find(({ preparedId }) => preparedId === chip.asset.id);
    const action = { ...block, ...(chip.kind === 'triggerOneShot' ? { quantization: 'beat' } : {}) };
    if (existing) return { type: 'addAction', ...where, action: { ...action, asset: existing.alias } };
    const { id: preparedId, laneId, slot, label, fileIdentitySupported, fileIdentity } = chip.asset;
    return {
      type: 'addPreparedAction', ...where,
      preparedAsset: {
        preparedId, laneId, slot, label, ...(fileIdentitySupported ? { fileIdentity } : {}),
      },
      action,
    };
  }
  if (lane.kind === 'cue') {
    return {
      type: 'addAction', ...where,
      action: { ...block, ...(chip.kind === 'cue' ? { text: 'New performer cue' } : {}) },
    };
  }
  if (lane.kind === 'monitor') {
    return { type: 'addAction', ...where, action: { ...block, source: lane.source } };
  }
  // Maintainer, 2026-09-18: a CLICK block on the Capture click lane.
  if (lane.kind === 'captureClick') return { type: 'addAction', ...where, action: block };
  // S3e: an automation row's track decides the target: Volume, else the
  // first of its targets no block in this Part uses across those bars.
  const target = defaultTarget(automationChoices(lane), part.actions, bar, durationBars ?? 1);
  return {
    type: 'addAction', ...where,
    action: { ...block, target, row: lane.row, ...automationValues(chip) },
  };
}

// S3e: an automation chip dropped on a track's margin lands in the first row
// with no block at that bar; the group opens.
function rowLaneForDrop(group, bar) {
  const row = rowForDrop(group, bar);
  if (row === undefined) throw new Error(`All four automation rows hold a block at bar ${bar}`);
  return group.rows[row];
}

async function dropChip(chip, target) {
  if (editingLocked()) return undefined;
  const lane = renderedLanes.get(target.track.dataset.laneId);
  if (!acceptsChip(lane, chip)) return undefined;
  const part = currentPart();
  const bar = chip.kind === 'holdAtEnd' ? part.bars : target.bar;
  return placeChip(chip, lane, bar);
}

// The drop itself, from a lane the chip is known to fit: one command, the
// new block selected when it answers. AB: the Asset browser's lane-cell door
// places here too, with a lane that may not be rendered yet.
async function placeChip(chip, lane, bar) {
  if (editingLocked()) return undefined;
  const part = currentPart();
  let command;
  let actionId;
  try {
    if (lane.kind === 'group') lane = rowLaneForDrop(lane, bar);
    actionId = uniqueActionId(`${part.id}-${chip.kind}-${laneLabelOf(lane)}`
      .toLowerCase().replace(/[^a-z0-9]+/gu, '-'));
    const durationBars = chipDuration(chip, part.bars, bar);
    if (durationBars !== undefined && bar + durationBars - 1 > part.bars) {
      throw new Error(`${chip.label} at bar ${bar} must end inside its Part (bar ${part.bars})`);
    }
    command = chipCommand(chip, lane, bar, actionId);
  } catch (error) {
    showNotice(error.message, 'error');
    throw error;
  }
  const previous = selectedActionId;
  selectedActionId = actionId;
  try {
    await execute(command);
  } catch (error) {
    selectedActionId = previous;
    throw error;
  }
  if (lane.group && !lane.master) setGroupOpen(currentSong().id, lane.group, true);
  return actionId;
}

function laneTargetAt(x, y, chip) {
  const track = document.elementFromPoint(x, y)?.closest('.action-track');
  const part = currentPart();
  if (!track || !part) return { accepts: false };
  const lane = renderedLanes.get(track.dataset.laneId);
  const rect = track.getBoundingClientRect();
  const bar = chip.kind === 'holdAtEnd'
    ? part.bars
    : Math.max(1, Math.min(part.bars, Math.floor((x - rect.left) / rect.width * part.bars) + 1));
  return {
    accepts: acceptsChip(lane, chip),
    track,
    bar,
    bars: part.bars,
    durationBars: chipDuration(chip, part.bars, bar),
  };
}

// Each pick-up is numbered: a drop whose command answers after a newer
// pick-up has begun leaves that drag alone (no repaint, no focus, no scroll).
let chipDragSerial = 0;

function startChip(chip) {
  closeBlockMenu();
  chipInFlight = chip;
  dragInFlight = false;
  renderPartEditor();
  dragInFlight = true;
  partEditorDirty = false;
  dragGeneration += 1;
  chipDragSerial += 1;
  elements.partEditor.dataset.chipInFlight = 'true';
  return chipDragSerial;
}

// A dropped block takes the keyboard, so Delete and the arrows act on it.
function endChip(droppedActionId, session = chipDragSerial) {
  if (session !== chipDragSerial) return;
  delete elements.partEditor.dataset.chipInFlight;
  chipInFlight = null;
  dragInFlight = false;
  partEditorDirty = false;
  renderPartEditor();
  if (droppedActionId && currentPart()?.actions.some(({ id }) => id === droppedActionId)) {
    selectActionAndFocus(droppedActionId);
  }
}

const chipHooks = {
  start: startChip,
  target: laneTargetAt,
  drop: dropChip,
  end: endChip,
};

// S3d: the palette by keyboard. Enter picks a chip up; Up/Down choose among
// the lanes that take it, Left/Right the bar; Enter drops, Escape cancels.
function acceptingTracks(chip) {
  // A collapsed group's rows are hidden; its margin takes the chip for them.
  return [...elements.actionGrid.querySelectorAll('.action-track')].filter((track) => (
    track.offsetParent !== null && acceptsChip(renderedLanes.get(track.dataset.laneId), chip)
  ));
}

function showKeyboardDrop() {
  const { chip, ghost, tracks, trackIndex, bar } = keyboardDrop;
  const part = currentPart();
  placeGhost(ghost, {
    accepts: true, track: tracks[trackIndex], bar, bars: part.bars,
    durationBars: chipDuration(chip, part.bars, bar),
  });
  tracks[trackIndex].scrollIntoView({ block: 'nearest' });
}

// AB: a chip in hand lands where the pointer clicks, too — the browser's
// Browse door arms a chip, and the next click on a lane that takes it drops
// it at that bar. Arrows and Enter still work as they did. Like a pointer
// drag, the armed chip always ends: a press anywhere else cancels it (review
// of a5363f8: a press on a block under the ghost started a block drag, and a
// click outside the Part editor left the chip armed with no Escape to reach
// it, every repaint held back).
document.addEventListener('pointerdown', (event) => {
  if (!keyboardDrop) return;
  const track = event.target.closest('.action-track');
  if (track && keyboardDrop.tracks.includes(track)) {
    // The lane takes the chip: no block drag under it; the click places.
    event.preventDefault();
    event.stopPropagation();
    return;
  }
  finishKeyboardDrop({ drop: false });
}, true);
document.addEventListener('keydown', (event) => {
  if (!keyboardDrop || event.key !== 'Escape') return;
  event.preventDefault();
  event.stopPropagation();
  finishKeyboardDrop({ drop: false });
}, true);
window.addEventListener('blur', () => {
  if (keyboardDrop) finishKeyboardDrop({ drop: false });
});
elements.actionGrid.addEventListener('click', (event) => {
  if (!keyboardDrop) return;
  const track = event.target.closest('.action-track');
  const index = track ? keyboardDrop.tracks.indexOf(track) : -1;
  if (index === -1) return;
  event.preventDefault();
  event.stopPropagation();
  const part = currentPart();
  const rect = track.getBoundingClientRect();
  keyboardDrop.trackIndex = index;
  keyboardDrop.bar = Math.max(1, Math.min(part.bars, Math.floor((event.clientX - rect.left) / rect.width * part.bars) + 1));
  finishKeyboardDrop({ drop: true });
}, true);

function pickUpChip(chip) {
  if (editingLocked()) return;
  const session = startChip(chip);
  const tracks = acceptingTracks(chip);
  if (!tracks.length) {
    endChip(undefined, session);
    showNotice(`No lane in this Part takes ${chip.label}`, 'error');
    return;
  }
  keyboardDrop = { chip, session, ghost: createGhost(chip), tracks, trackIndex: 0, bar: 1 };
  elements.partEditor.focus({ preventScroll: true });
  showKeyboardDrop();
}

function finishKeyboardDrop({ drop }) {
  const { chip, session, ghost, tracks, trackIndex, bar } = keyboardDrop;
  keyboardDrop = null;
  ghost.remove();
  const done = drop
    ? dropChip(chip, { track: tracks[trackIndex], bar }).catch(() => undefined)
    : Promise.resolve(undefined);
  void done.then((dropped) => {
    endChip(dropped, session);
    if (!dropped) elements.palette.querySelector(`[data-testid="${CSS.escape(chip.testId)}"]`)?.focus();
  });
}

function handleKeyboardDrop(event) {
  const part = currentPart();
  const step = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -1, ArrowDown: 1 }[event.key];
  if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
    keyboardDrop.bar = Math.max(1, Math.min(part.bars, keyboardDrop.bar + step));
    showKeyboardDrop();
  } else if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
    keyboardDrop.trackIndex = Math.max(0, Math.min(
      keyboardDrop.tracks.length - 1, keyboardDrop.trackIndex + step,
    ));
    showKeyboardDrop();
  } else if (event.key === 'Enter') {
    finishKeyboardDrop({ drop: true });
  } else if (event.key === 'Escape') {
    finishKeyboardDrop({ drop: false });
  } else {
    return;
  }
  event.preventDefault();
}

function render() {
  measured('editor:render', paintEditor);
}

// S3b: no backward compatibility. A saved plan the model no longer accepts is
// refused on load; the first-run panel says which actions the Set must be
// re-authored without, one line each.
// S3R walk (maintainer, 2026-09-11: "less cryptic"): a refused saved plan is read
// back in the palette's words: where, which block, and what it lacks or uses.
const LOAD_ACTION_WORDS = Object.freeze({
  recordLoop: 'REC', playLoop: 'PLAY', overdubLoop: 'OVERDUB', monitorOn: 'Monitor', launchClip: 'Clip',
  triggerOneShot: 'One-shot', setParam: 'Set', rampParam: 'Ramp', cue: 'Cue',
  holdAtEnd: 'Hold at end', continueToNext: 'Continue', stopLoop: 'Stop',
  stopSourceLoops: 'Stop all', stopAsset: 'Clip stop', monitorOff: 'Monitor off',
  deviceOnOff: 'Device on/off', captureClick: 'Capture click', metronome: 'CLICK',
});
const RETIRED_SETTINGS = Object.freeze({
  onFinish: 'a finish mode, retired in Series 3: a take plays only where a PLAY block is placed',
  durationMode: 'an "until the end" length, retired in Series 3: every block has a length of its own',
});

function planLoadIssueText(issue) {
  const retired = /^(\w+) was retired in Series 3: (.*)$/u.exec(issue.message ?? '');
  const type = issue.actionType ?? retired?.[1];
  const block = [LOAD_ACTION_WORDS[type] ?? type, issue.actionId].filter(Boolean).join(' ');
  const where = [issue.partName ?? issue.songName, block].filter(Boolean).join(' · ') || issue.path;
  const field = String(issue.path ?? '').split('.').at(-1);
  const word = LOAD_ACTION_WORDS[type] ?? 'this';
  let what = issue.message;
  if (retired) what = `retired in Series 3: ${retired[2]}`;
  else if (issue.code === 'schema.unknown_property') {
    what = RETIRED_SETTINGS[field] ? `uses ${RETIRED_SETTINGS[field]}` : `has a setting Series 3 does not use ("${field}")`;
  } else if (['action.duration', 'record.duration', 'ramp.duration'].includes(issue.code)) {
    what = `has no length: every ${word} block now has one`;
  } else if (issue.code === 'automation.row') what = 'needs an automation row';
  else if (issue.code === 'ramp.from') what = 'needs a start value';
  else if (issue.code === 'ramp.to') what = 'needs an end value';
  return `${where} · ${what}`;
}

function planLoadHeading(error) {
  return error.code === 'plan_blob.invalid'
    ? 'This Set\'s saved plan was made before Series 3 and can\'t be loaded. Rebuild these with the palette, or start a new Setlist:'
    : error.message;
}

function renderPlanLoadError() {
  const error = editorState?.planLoadError;
  const panel = elements.planLoadError;
  panel.hidden = !error;
  panel.replaceChildren();
  if (!error) return;
  const heading = document.createElement('strong');
  heading.textContent = planLoadHeading(error);
  panel.append(heading);
  if (!error.issues?.length) return;
  const list = document.createElement('ul');
  for (const issue of error.issues) {
    const item = document.createElement('li');
    item.dataset.testid = `plan-load-issue-${issue.actionId ?? issue.code}`;
    item.textContent = planLoadIssueText(issue);
    list.append(item);
  }
  panel.append(list);
}

function paintEditor() {
  const activeControl = activeControlSnapshot();
  const song = currentSong();
  const plan = editorState?.plan;
  const hasPlan = Boolean(plan);
  paintShowLock();
  renderValidation({ force: false });
  elements.firstRun.hidden = hasPlan;
  paintSection('planLoadError', [editorState?.planLoadError], renderPlanLoadError);
  elements.validation.hidden = !hasPlan;
  elements.rigEditor.hidden = !hasPlan;
  elements.songArranger.hidden = !hasPlan;
  elements.songScope.hidden = !hasPlan;
  for (const control of elements.planControls) {
    control.disabled = !hasPlan || control.dataset.paintedDisabled === 'true';
  }
  elements.undo.disabled = !hasPlan || !editorState?.canUndo;
  elements.redo.disabled = !hasPlan || !editorState?.canRedo;
  renderTransport();
  elements.showName.value = editorState?.plan?.name ?? '';
  paintSection('setPanel', [hasPlan, editorState?.setList, editorState?.library, song?.id], () => (
    renderSetPanel(song)
  ));
  if (!song) {
    for (const name of ['songHeader', 'rigEditor', 'fullSong', 'partEditor', 'partTabs']) renderedSectionKeys.delete(name);
    elements.partTabs.hidden = true;
    elements.partTabs.replaceChildren();
    elements.songName.value = '';
    elements.tempo.value = '';
    fillKeyPickers(elements.songKeyRoot, elements.songKeyScale, undefined);
    elements.partMeta.replaceChildren();
    elements.fullSongCanvas.replaceChildren();
    elements.partEditor.hidden = true;
    elements.fullSongLayout.hidden = true;
    return;
  }
  paintSection('songHeader', [
    song.id,
    song.name,
    song.bpm,
    song.key,
    song.captureMetronome,
    song.transition,
    song.parts.map(({ id, name }) => [id, name]),
  ], () => {
    elements.captureMetronome.value = song.captureMetronome;
    elements.songTransition.value = song.transition.mode;
    elements.transitionPartField.hidden = song.transition.mode !== 'autoAfterPart';
    elements.transitionPart.replaceChildren(...song.parts.map((part) => option(
      part.id,
      part.name,
      part.id === song.transition.partId,
    )));
    elements.songName.value = song.name;
    elements.tempo.value = String(song.bpm);
    fillKeyPickers(elements.songKeyRoot, elements.songKeyScale, song.key);
  });
  paintSection('rigEditor', [
    plan.rig,
    song.id,
    song.sources,
    song.assets,
    editorState.analysis?.capacity,
    editorState.sources,
    editorState.assets,
  ], () => renderRigEditor(song));
  paintSection('fullSong', [
    song,
    currentSongLayout(),
    plan.rig,
    editorState.assets?.references?.[song.id],
    selectedOccurrenceKey,
    selectedPartId,
    selectedCardPartId,
    selectedActionId,
    fullSongFit,
  ], () => renderFullSongLayout(song));
  renderPartEditor({ force: false });
  paintSection('partTabs', [
    song.id,
    song.arrangement.map(({ partId }) => [partId, song.parts.find(({ id }) => id === partId)?.name]),
    selectedPartId,
    selectedPanel,
  ], () => renderPartTabs(song));
  paintPanels();
  restoreActiveControl(activeControl);
}

function connectEvents() {
  clearTimeout(reconnectTimer);
  const url = new URL('/events', window.location.href);
  url.protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  websocket = new WebSocket(url, sessionToken
    ? ['arranger-v1', `auth.${sessionToken}`]
    : ['arranger-v1']);
  websocket.addEventListener('open', () => {
    socketOpen = true;
    renderConnection();
    void loadState()
      .then(() => refreshBanksNow({ quiet: true, reason: 'timer' }))
      .catch(() => {});
  });
  websocket.addEventListener('close', () => {
    socketOpen = false;
    renderConnection();
    reconnectTimer = setTimeout(connectEvents, 1_000);
  });
  websocket.addEventListener('message', ({ data }) => {
    try {
      const event = JSON.parse(String(data));
      if (event.type === 'bridge') {
        bridgeStatus = event.status;
        renderConnection();
      }
      if (event.type === 'editor' && event.editor) {
        acceptEditorState(event.editor);
      }
      if (event.type === 'setupMetric' && event.status === 'started' && runtimeOperation) {
        runtimeOperation.phase = event.label ?? {
          sourceRefresh: 'Scanning prepared Sources',
          assetRefresh: 'Refreshing prerecorded Clips',
          migration: 'Validating Set',
          compile: 'Compiling Songs',
          provision: 'Provisioning fixed Rig',
          bind: 'Verifying fixed Rig',
          songPreflight: 'Checking every Song',
          sourceRefreshAfterProvision: 'Rechecking prepared Sources',
          assetRefreshAfterProvision: 'Refreshing prerecorded Clips',
          clearRig: 'Clearing recorded takes',
        }[event.phase] ?? `Setup · ${event.phase}`;
        showNotice(`${runtimeOperation.label} · ${runtimeOperation.phase}`);
      }
      if ([
        'assetInventory',
        'assetInventoryChanged',
        'bankInventory',
        'performanceControl',
        'performanceRestart',
        'performanceStop',
        'plan',
        'preflight',
        'showState',
      ].includes(event.type)) void loadState();
    } catch {
      showNotice('Received an invalid editor event', 'error');
    }
  });
}

// V1a: editorState has two writers. User operations and the event stream write
// it directly; loadState fetches a whole-world snapshot and applied it blind.
// loadState runs from refreshBanksNow, window focus, visibilitychange and a
// 60-second interval, so a snapshot asked for BEFORE an edit could answer AFTER
// it and silently revert it — a background refresh undoing what you just typed.
//
// A whole-world snapshot is all-or-nothing: if anything wrote state while this
// was in flight, the response describes a world that no longer exists, and the
// next scan will fetch a current one.
async function loadState() {
  const revisionAtRequest = editorRevision;
  const payload = await request('/editor/state');
  if (editorRevision !== revisionAtRequest) return false;
  clearRuntimeGone();
  return acceptEditorState(payload.editor);
}

// V4 (maintainer, 2026-09-07): the old confirmation said "This replaces the current
// Set", and then replaced the entire library through /editor/new — every
// Setlist, every Song, all of it. A destructive confirmation that understates
// its scope is worse than none, because it buys consent for something smaller
// than what happens. It now names exactly what it destroys, in the vocabulary
// this window uses everywhere else: Setlist -> Song -> Part -> Action.
async function createNewShow() {
  if (
    editorState?.plan
    && !window.confirm(
      'Replace every Setlist in this Arranger device with one starter Setlist?'
      + ' Every Song and Part you have authored here is deleted. This cannot be undone.',
    )
  ) return;
  return runRuntimeOperation('Replacing every Setlist', async () => {
    const payload = await request('/editor/new');
    selectedSongId = payload.editor?.plan?.songs?.[0]?.id;
    selectedCardPartId = undefined;
    selectedPartId = payload.editor?.plan?.songs?.[0]?.arrangement?.[0]?.partId;
    selectedActionId = undefined;
    selectedOccurrenceKey = undefined;
    acceptEditorState(payload.editor);
    showNotice('Created a starter Setlist with the standard fixed Rig');
  });
}

async function exportPlan() {
  try {
    const response = await fetch('/editor/export', {
      method: 'POST',
      headers: { authorization: `Bearer ${sessionToken}` },
    });
    if (!response.ok) throw new Error(`Export failed (${response.status})`);
    const blob = await response.blob();
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = 'arranger-show-v2.json';
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 0);
    showNotice('Exported canonical show JSON');
  } catch (error) {
    showNotice(error.message, 'error');
  }
}

async function importPlan(file) {
  if (!file) return;
  // H9: this replaces every Setlist and clears Undo exactly as New Set does,
  // and New Set confirmed while this did not. Same scope, same wording. Undo
  // instead would need PlanHistory.replace (core/model/commands.js) to keep
  // history — a runtime change; a confirm is the editor's alone.
  if (
    editorState?.plan
    && !window.confirm(
      'Replace every Setlist in this Arranger device with the Setlists in this file?'
      + ' Every Song and Part you have authored here is deleted. This cannot be undone.',
    )
  ) {
    // Declined: the same file must be choosable again, and a file input
    // fires `change` only for a different value.
    elements.importFile.value = '';
    return;
  }
  return runRuntimeOperation('Importing Set JSON', async () => {
    try {
      const plan = JSON.parse(await file.text());
      const imported = await request('/plan', { method: 'PUT', body: plan });
      await loadState();
      showNotice(plan.schemaVersion === 1 && imported.plan?.schemaVersion === 2
        ? 'Migrated older JSON and imported the Set'
        : 'Imported the Set JSON');
    } catch (error) {
      const details = error.payload?.details;
      const suffix = Array.isArray(details) && details.length
        ? ` · ${details[0].code ?? 'validation'} · ${details[0].path}: ${details[0].message}`
        : '';
      error.message = `${error.message}${suffix}`;
      throw error;
    } finally {
      elements.importFile.value = '';
    }
  });
}

// Maintainer, 2026-09-20: "what is Refresh banks vs Check Rig? can we just have an
// all-purpose button?" — this is it. Check Rig already refreshed the prepared
// Sources and Assets on its way in, so the two buttons were a superset and its
// half. Preflight now runs the bank refresh first in its own right, so the
// pickers are current even when the check that follows refuses, and then runs
// the check. One button, one notice.
// Maintainer, 2026-09-21: "we need a simple path for the performer — when Perform is
// selected can we just do a preflight and a clear track and drive forward
// without duelling error messages?" This is that path. Perform prepares the
// Rig, and if the ONLY thing standing in the way is recorded takes it clears
// exactly the Songs holding them, re-checks, and hands off Ready. It says what
// it cleared; it does not ask, by the maintainer's decision — only managed capture slots
// are ever touched, never your own clips.
//
// It auto-resolves take occupancy and nothing else. A missing track, a Source
// with no instrument, an unrouted input: those need a person, so they stop the
// hand-off and are reported once, in the editor, where they can be fixed.
async function handOffToPerformer() {
  return runRuntimeOperation('Opening performer', async () => {
    showNotice('Opening performer · refreshing the prepared banks…');
    await refreshBanksNow({ quiet: true });
    let cleared = '';
    // Two passes at most: check, clear what is in the way, check again. A
    // second refusal for the same reason is a real one and is reported.
    for (let attempt = 0; attempt < 2; attempt += 1) {
      showNotice(`Opening performer · ${cleared}checking the prepared Rig and selected song…`);
      try {
        await request('/preflight');
        break;
      } catch (error) {
        const takes = attempt === 0 ? occupiedTakes(error.payload) : null;
        const songs = songsHoldingTakes(takes);
        if (!songs.length || !CLEARABLE_STATES.includes(editorState?.performanceStatus)) {
          await loadState().catch(() => {});
          throw error;
        }
        const names = songs.map(({ name }) => name).join(', ');
        showNotice(`Opening performer · clearing recorded takes from ${names}…`);
        const deleted = await deleteTakesFromSongs(songs);
        cleared = `cleared ${deleted} take${deleted === 1 ? '' : 's'} from ${names} · `;
      } finally {
        await loadState().catch(() => {});
      }
    }
    showNotice(`Ready${cleared ? ` · ${cleared.replace(/ · $/u, '')}` : ''} · opening the performer…`);
    window.location.assign(sessionToken ? `/#token=${sessionToken}` : '/');
  });
}

async function runPreflight() {
  return runRuntimeOperation('Preparing', async () => {
    showNotice('Preparing · refreshing the prepared banks…');
    await refreshBanksNow({ quiet: true });
    showNotice('Preparing · checking the prepared Rig and selected song…');
    let payload;
    try {
      payload = await request('/preflight');
    } finally {
      await loadState().catch(() => {});
    }
    const count = payload.result?.mutableSlots?.length ?? 0;
    const metrics = setupMetricSummary(payload.result?.metrics);
    showNotice(`Preflight passed · ${count} mutable capture slot${count === 1 ? '' : 's'} declared${metrics ? ` · ${metrics}` : ''}`);
    return payload;
  });
}

let bankRefreshPromise;
let lastBankRefreshAt = 0;
let lastBankRefreshError;

// CY2 (2026-09-22, Techno set journal): the 60 s refresh ran 26 times while a
// performance was Running and one automation-target read froze the transport
// tick for 4,359 ms. A refresh nobody asked for says `timer`, and the runtime
// defers it while the transport moves; a deferred reply keeps the banks this
// page has and says nothing. Preflight and Perform are a performer asking.
async function refreshBanksNow({ quiet = false, required = false, reason = 'performer' } = {}) {
  if (!['idle', 'prepared', 'stopped', 'complete', 'error', undefined]
    .includes(editorState?.performanceStatus)) return undefined;
  if (!bankRefreshPromise) {
    lastBankRefreshError = undefined;
    if (!quiet) showNotice('Refreshing Inputs and prerecorded clips…');
    bankRefreshPromise = (async () => {
      try {
        const payload = await request('/editor/banks/refresh', { body: { reason } });
        if (payload.deferred) return;
        await loadState();
        lastBankRefreshAt = Date.now();
        const count = payload.refresh?.assets?.catalogue?.entries?.length
          ?? payload.inventory?.catalogue?.entries?.length
          ?? 0;
        if (!quiet) {
          const issues = payload.refresh?.issues?.length ?? 0;
          showNotice(
            `Banks refreshed · ${count} prerecorded clip${count === 1 ? '' : 's'}${issues ? ` · ${issues} item${issues === 1 ? '' : 's'} need attention` : ''}`,
            issues ? 'error' : 'success',
          );
        }
      } catch (error) {
        lastBankRefreshError = error;
        if (!quiet) showNotice(error.message, 'error');
      }
    })().finally(() => { bankRefreshPromise = undefined; });
  }
  await bankRefreshPromise;
  if (required && lastBankRefreshError) throw lastBankRefreshError;
  return undefined;
}

// V4: Clear Recorded Loops left the Advanced menu, where it read as a step
// someone was meant to take, and survived only as the recovery beside the
// refusal that needs it.
//
// KR walk (maintainer, 2026-09-15): that left the editor with no way to clear a take
// it could see — Preflight refused with "Restart Song for a fresh take", and
// Restart Song is on the Perform page, so the fix was on another screen. It is
// back in Advanced as "Clear takes" AND on the notice, for the Song that
// actually holds the takes (which is not always the Song open in the editor),
// it asks first, it is refused while the Set is running, and it runs Preflight
// again afterwards so the notice that sent you here answers for itself.
const CLEARABLE_STATES = ['idle', 'prepared', 'stopped', 'complete', 'error', undefined];

// The takes the last Preflight found on a Song, when it found any.
function knownTakes(songId) {
  return (editorState?.preflight?.errors ?? [])
    .flatMap((error) => occupiedTakes(error) ?? [])
    .filter((take) => take.songId === songId);
}

function clearTakesFromRefusal(details) {
  const takes = details?.occupiedCaptures ?? [];
  const songIds = [...new Set(takes.map(({ songId }) => songId))];
  return clearTakes(songIds.length ? songIds : [currentSong()?.id]);
}

// The deletion itself, with no dialog and no operation wrapper: Perform runs
// it inside its own recipe, and the Advanced button wraps it in both.
async function deleteTakesFromSongs(songs) {
  let deleted = 0;
  for (const song of songs) {
    const payload = await request('/reset-song', { body: { songId: song.id } });
    deleted += payload.result?.deleted?.length ?? 0;
  }
  return deleted;
}

function songsHoldingTakes(takes) {
  const ids = [...new Set((takes ?? []).map(({ songId }) => songId))];
  return ids
    .map((songId) => editorState?.plan?.songs?.find(({ id }) => id === songId))
    .filter(Boolean);
}

async function clearTakes(songIds) {
  const songs = songIds
    .map((songId) => editorState?.plan?.songs?.find(({ id }) => id === songId))
    .filter(Boolean);
  if (!songs.length) return undefined;
  if (!CLEARABLE_STATES.includes(editorState?.performanceStatus)) {
    showNotice('The Set is running — Stop it before clearing takes', 'error');
    return undefined;
  }
  const counted = songs.map((song) => ({ song, takes: knownTakes(song.id).length }));
  const message = `${counted.map(({ song, takes }) => (
    takes ? `Clear ${takes} take${takes === 1 ? '' : 's'} from ${song.name}?`
      : `Clear recorded takes from ${song.name}?`
  )).join('\n')}\nThis can't be undone. Prerecorded Clips and your own clips are not touched.`;
  if (!window.confirm(message)) return undefined;
  return runRuntimeOperation(`Clearing takes from ${songs.map(({ name }) => name).join(', ')}`, async () => {
    const deleted = await deleteTakesFromSongs(counted.map(({ song }) => song));
    // Preflight again: the refusal that offered this button is what the
    // performer is watching, and it must answer for itself.
    let refused;
    try {
      await request('/preflight');
    } catch (error) {
      refused = error;
    } finally {
      await loadState().catch(() => {});
    }
    const cleared = `Cleared ${deleted} take${deleted === 1 ? '' : 's'} from ${songs.map(({ name }) => name).join(', ')}`;
    if (refused) showNotice(`${cleared} · Preflight still refuses`, 'error');
    else showNotice(`${cleared} · Preflight passed`);
  });
}

function visibleActionBlocks() {
  return [...elements.actionGrid.querySelectorAll('.action-block')]
    .filter((block) => block.offsetParent !== null);
}

function navigateRow(key) {
  const blocks = visibleActionBlocks();
  if (!blocks.length) return;
  const current = blocks.find(({ dataset }) => dataset.actionId === selectedActionId) ?? blocks[0];
  const rows = [...elements.actionGrid.querySelectorAll('.lane-row')]
    .filter((row) => row.offsetParent !== null);
  const direction = key === 'ArrowUp' ? -1 : 1;
  let rowIndex = rows.indexOf(current.closest('.lane-row')) + direction;
  while (rowIndex >= 0 && rowIndex < rows.length) {
    const candidates = [...rows[rowIndex].querySelectorAll('.action-block')];
    if (candidates.length) {
      const target = candidates.reduce((nearest, candidate) => (
        Math.abs(Number(candidate.dataset.bar) - Number(current.dataset.bar))
          < Math.abs(Number(nearest.dataset.bar) - Number(current.dataset.bar))
          ? candidate : nearest
      ));
      selectActionAndFocus(target.dataset.actionId);
      return;
    }
    rowIndex += direction;
  }
}

// S3d walk (maintainer, 2026-09-10): a REC that is its loop's only recording and is
// played elsewhere goes with those PLAYs, after a confirm naming them, as the
// loop's delete in one command (`deleteSourceLoop`, `cascade`) and one undo
// step. Any other block is one `deleteAction`.
// A Source's blocks anywhere in the Song: its loop, Monitor and automation blocks.
function sourceBlocks(song, alias) {
  return song.parts.flatMap(({ actions }) => actions).filter((candidate) => (
    candidate.source === alias
    || (['setParam', 'rampParam'].includes(candidate.type)
      && automationOwner(candidate.target, song.sources) === alias)
  ));
}

// S3R walk (maintainer, 2026-09-11): a Source whose last block goes is removed with
// it, in one command, so no empty track is left (and preflight stops
// checking a Source nothing uses).
function removeSource(alias) {
  selectedActionId = undefined;
  void execute({ type: 'deleteSource', songId: currentSong().id, source: alias, cascade: true });
}

function deleteBlock(action) {
  const song = currentSong();
  const where = { songId: song.id };
  const owner = action.source
    ?? (['setParam', 'rampParam'].includes(action.type) ? automationOwner(action.target, song.sources) : null);
  if (owner && sourceBlocks(song, owner).every(({ id }) => id === action.id)) {
    removeSource(owner);
    return;
  }
  if (action.type === 'recordLoop') {
    const uses = song.parts.flatMap((part) => part.actions
      .filter((candidate) => candidate.id !== action.id
        && candidate.source === action.source && candidate.loop === action.loop)
      .map((candidate) => ({ part, action: candidate })));
    const recordedElsewhere = uses.some(({ action: use }) => use.type === 'recordLoop');
    if (uses.length && !recordedElsewhere) {
      const places = [...new Set(uses.map(({ part, action: use }) => `${part.name} (bar ${use.bar})`))];
      const list = places.length > 1 ? `${places.slice(0, -1).join(', ')} and ${places.at(-1)}` : places[0];
      const question = `Delete the recording of ${action.loop}? ${action.loop} is played in ${list}; those PLAYs go with it.`;
      if (!window.confirm(question)) return;
      selectedActionId = undefined;
      void execute({
        type: 'deleteSourceLoop', ...where, source: action.source, loop: action.loop, cascade: true,
      });
      return;
    }
  }
  selectedActionId = undefined;
  void execute({ type: 'deleteAction', ...where, partId: currentPart().id, actionId: action.id });
}

// One command per key; the block keeps focus once the runtime answers.
function keyCommand(command, focusId, refusedFocusId = focusId) {
  void execute({
    songId: currentSong().id, partId: currentPart().id, validateDrop: true, ...command,
  }).then(() => selectActionAndFocus(focusId), () => selectActionAndFocus(refusedFocusId));
}

const RECORD_STEPS = [1, 2, 4];

function nextRecordLength(current, step) {
  const index = RECORD_STEPS.indexOf(current);
  return RECORD_STEPS[Math.max(0, Math.min(RECORD_STEPS.length - 1, index + step))];
}

// S3d key bindings (maintainer, S3d gate, 2026-09-10). In the palette: arrows choose
// a chip, Enter picks it up (then handleKeyboardDrop). On a selected block:
// Left/Right move it a bar, Shift resizes the end, Alt+Shift the start,
// Up/Down select the nearest block on the next lane, Enter opens its ▾ (or the
// inspector), Delete removes it, Cmd-D duplicates it one bar later.
function handleEditorKey(event) {
  if (editingLocked()) return;
  if (keyboardDrop) {
    handleKeyboardDrop(event);
    return;
  }
  if (event.target.matches('input, select, textarea, [contenteditable="true"]')) return;
  // A group's margin is its own toggle (Enter and Space open and close it).
  if (event.target.closest('summary')) return;
  const chip = event.target.closest('.palette-chip');
  if (chip) {
    const step = { ArrowLeft: -1, ArrowUp: -1, ArrowRight: 1, ArrowDown: 1 }[event.key];
    if (step) {
      event.preventDefault();
      focusNeighbourChip(elements.palette, chip, step);
    } else if (event.key === 'Enter' || event.key === ' ') {
      // AB: the Browse chip is a button; its own click opens the browser.
      if (chip.classList.contains('palette-browse')) return;
      event.preventDefault();
      const picked = paletteChips(currentPaletteRows())
        .find(({ testId }) => testId === chip.dataset.testid);
      if (picked) pickUpChip(picked);
    }
    return;
  }
  if (event.target.closest('button') && !event.target.closest('.action-block')) return;
  const actionId = event.target.closest('.action-block')?.dataset.actionId ?? selectedActionId;
  if (actionId) selectedActionId = actionId;
  const action = currentAction();
  const horizontal = { ArrowLeft: -1, ArrowRight: 1 }[event.key];
  if (horizontal && action) {
    event.preventDefault();
    if (action.type === 'holdAtEnd') return;
    const isBlock = BLOCKS.has(action.type) && action.durationBars !== undefined;
    // The model clamps at the Part's edges; a key that would change nothing sends nothing.
    const lastBar = action.bar + (isBlock ? action.durationBars : 1) - 1;
    if (horizontal > 0 && !event.altKey && lastBar >= currentPart().bars) return;
    if (event.shiftKey && event.altKey && isBlock) {
      const bar = action.bar + horizontal;
      const end = action.bar + action.durationBars - 1;
      const patch = action.type === 'overdubLoop'
        ? (() => {
          const durationBars = snapToCycles(end - bar + 1, overdubCycleBars(action), end);
          return { bar: end - durationBars + 1, durationBars };
        })()
        : action.type === 'recordLoop'
        ? (() => {
          const durationBars = nextRecordLength(action.durationBars, -horizontal);
          return { bar: end - durationBars + 1, durationBars };
        })()
        : { bar, durationBars: end - bar + 1 };
      if (patch.bar === action.bar || patch.bar < 1 || patch.durationBars < 1) return;
      keyCommand({ type: 'updateAction', actionId: action.id, patch }, action.id);
    } else if (event.shiftKey && isBlock) {
      const durationBars = action.type === 'recordLoop'
        ? nextRecordLength(action.durationBars, horizontal)
        : action.type === 'overdubLoop'
          ? action.durationBars + horizontal * (overdubCycleBars(action) ?? 1)
          : action.durationBars + horizontal;
      if (durationBars === action.durationBars || durationBars < 1) return;
      keyCommand({ type: 'resizeAction', actionId: action.id, durationBars }, action.id);
    } else if (!event.shiftKey && !event.altKey) {
      const bar = action.bar + horizontal;
      if (bar < 1) return;
      keyCommand({ type: 'moveAction', actionId: action.id, bar }, action.id);
    }
    return;
  }
  if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
    event.preventDefault();
    navigateRow(event.key);
    return;
  }
  if (event.key === 'Enter' && action) {
    event.preventDefault();
    const block = elements.actionGrid.querySelector(`[data-action-id="${CSS.escape(action.id)}"]`);
    if (MENU_ACTIONS.has(action.type) && block) openMenuFor(action.id);
    else selectActionAndFocus(action.id, { inspector: true });
    return;
  }
  if ((event.key === 'Delete' || event.key === 'Backspace') && action) {
    event.preventDefault();
    deleteBlock(action);
    return;
  }
  if (event.metaKey && event.key.toLowerCase() === 'd' && action) {
    event.preventDefault();
    const newActionId = uniqueActionId(`${action.id}-copy`);
    selectedActionId = newActionId;
    keyCommand({
      type: 'duplicateAction', actionId: action.id, newActionId, bar: action.bar + 1,
    }, newActionId, action.id);
    return;
  }
  if (event.key === 'Escape') {
    event.preventDefault();
    selectedActionId = undefined;
    renderPartEditor();
  }
}

elements.partEditor.addEventListener('keydown', handleEditorKey);
// Rail (2026-09-18): the palette sits outside the Part editor now.
elements.palette.addEventListener('keydown', handleEditorKey);


document.addEventListener('click', (event) => {
  const action = event.target.closest('[data-action]')?.dataset.action;
  if (!action || !editorState || editingLocked()) return;
  if (action === 'new-show') void createNewShow();
  if (action === 'undo' || action === 'redo') void historyAction(action);
  if (action === 'export') void exportPlan();
  if (action === 'preflight') void runPreflight();
  // KR walk: the Song open in the editor, cleared from the editor.
  if (action === 'clear-takes') void clearTakes([currentSong()?.id]);
  // Rail (maintainer, 2026-09-18): the Set name field shows only to rename.
  if (action === 'rename-set') {
    elements.showNameField.hidden = false;
    elements.showName.focus();
    elements.showName.select();
    return;
  }
  if (action === 'perform') {
    // C11 F5: the prominent hand-off to the performance surface — still no
    // auto-start; the performer takes the one Start press on the HUD. What
    // changed (maintainer, 2026-09-21) is that the Rig is made ready on the way.
    void handOffToPerformer();
    return;
  }
  // F12g: set-list operations, all through the undo stack.
  if (action === 'new-set') {
    const setId = uniqueSetId();
    const songId = uniqueSongId();
    void runRuntimeOperation('Creating Setlist', async () => {
      await execute({
        type: 'addSet', setId, name: `Set ${(editorState.setList?.sets?.length ?? 0) + 1}`, songId,
      });
      selectedSongId = songId;
      selectedCardPartId = undefined;
      selectedPartId = currentSong()?.arrangement?.[0]?.partId;
      selectedActionId = undefined;
      render();
    });
  }
  if (action === 'delete-set') {
    const active = activeSetList();
    if ((editorState.setList?.sets?.length ?? 0) <= 1) {
      showNotice('The library must keep at least one Set', 'error');
    } else if (window.confirm(`Delete the set "${active?.name ?? ''}"? Songs used by no other set are deleted with it.`)) {
      void execute({ type: 'removeSet', setId: active.id }).then(() => {
        selectedSongId = editorState.plan?.songs?.[0]?.id;
        selectedPartId = currentSong()?.arrangement?.[0]?.partId;
        render();
      });
    }
  }
  if (action === 'add-library-song') {
    const songId = elements.librarySongs.value;
    if (songId) {
      void execute({ type: 'addSongToSet', songId }).then(() => selectSongInArranger(songId));
    }
  }
  if (action === 'fit-full-song') {
    fullSongFit = true;
    elements.fullSongCanvas.dataset.fit = 'true';
    elements.fullSongScroll.scrollLeft = 0;
  }
  if (action === 'add-part') addPartToCurrentSong();
  if (action === 'add-song') {
    const songId = uniqueSongId();
    void execute({
      type: 'addSong', songId, name: `Song ${editorState.plan.songs.length + 1}`,
      afterSongId: currentSong().id,
    }).then(() => {
      selectedPanel = 'part';
      selectedSongId = songId;
      selectedPartId = currentSong()?.arrangement?.[0]?.partId;
      render();
    });
  }
});

elements.partTabs.addEventListener('keydown', tabStripKeys);

elements.importFile.addEventListener('change', () => {
  if (!editingLocked()) void importPlan(elements.importFile.files[0]);
});
elements.showLockStop.addEventListener('click', () => void runShowLockAction(stopShowFromEditor));
elements.showLockReset.addEventListener('click', () => void runShowLockAction(resetSongFromEditor));
elements.showName.addEventListener('change', () => void execute({
  type: 'renameSet', name: elements.showName.value,
}));
// The field folds away once the rename is committed or abandoned.
elements.showName.addEventListener('blur', () => { elements.showNameField.hidden = true; });
elements.showName.addEventListener('keydown', (event) => {
  if (event.key === 'Enter' || event.key === 'Escape') elements.showName.blur();
});
elements.songName.addEventListener('change', () => void execute({
  type: 'renameSong', songId: currentSong().id, name: elements.songName.value,
}));
elements.tempo.addEventListener('change', () => void execute({
  type: 'setSongBpm', songId: currentSong().id, bpm: Number(elements.tempo.value),
}));
for (const picker of [elements.songKeyRoot, elements.songKeyScale]) {
  picker.addEventListener('change', () => void execute({
    type: 'setSongKey',
    songId: currentSong().id,
    key: keyFromPickers(elements.songKeyRoot, elements.songKeyScale),
  }));
}
elements.fullSongZoom.addEventListener('input', () => {
  fullSongFit = false;
  elements.fullSongCanvas.dataset.fit = 'false';
  elements.fullSongCanvas.style.setProperty('--bar-width', `${elements.fullSongZoom.value}px`);
});
elements.setSelector.addEventListener('change', () => void execute({
  type: 'selectSet', setId: elements.setSelector.value,
}).then(() => {
  selectedSongId = editorState.plan?.songs?.[0]?.id;
  selectedCardPartId = undefined;
  selectedPartId = currentSong()?.arrangement?.[0]?.partId;
  selectedActionId = undefined;
  selectedOccurrenceKey = undefined;
  render();
}));
// A tap on a set-list row opens that song — but a drag that ends on the row is
// not a tap, so the reorder/duplicate gesture swallows the click it would fire.
elements.setSongs.addEventListener('click', (event) => {
  if (suppressNextClick) { suppressNextClick = false; return; }
  if (event.target.closest('button, input')) return;
  selectSongInArranger(event.target.closest('[data-song-id]')?.dataset.songId);
});
// EC2: the row carries the keyboard too — Enter opens, Delete removes,
// Alt+↑/↓ reorders, Alt+D duplicates.
elements.setSongs.addEventListener('keydown', (event) => {
  if (event.target.closest('input')) return;
  const songId = event.target.closest('[data-song-id]')?.dataset.songId;
  if (!songId) return;
  if (event.key === 'Enter' || event.key === ' ') {
    event.preventDefault();
    selectSongInArranger(songId);
  } else if (event.key === 'Delete' || event.key === 'Backspace') {
    event.preventDefault();
    removeSongById(songId);
  } else if (event.altKey && (event.key === 'ArrowUp' || event.key === 'ArrowDown')) {
    event.preventDefault();
    const songs = activeSetList()?.songs ?? [];
    const from = songs.findIndex(({ id }) => id === songId);
    reorderSongInSet(songId, from + (event.key === 'ArrowUp' ? -1 : 1));
  } else if ((event.altKey || event.metaKey || event.ctrlKey) && (event.key === 'd' || event.key === 'D')) {
    event.preventDefault();
    duplicateSongById(songId);
  }
});
elements.captureMetronome.addEventListener('change', () => void execute({
  type: 'setCaptureMetronome',
  songId: currentSong().id,
  mode: elements.captureMetronome.value,
}));
elements.songTransition.addEventListener('change', () => void execute({
  type: 'setSongTransition',
  songId: currentSong().id,
  mode: elements.songTransition.value,
  ...(elements.songTransition.value === 'autoAfterPart'
    ? { partId: currentSong().transition.partId ?? currentSong().parts[0].id }
    : {}),
}));
elements.transitionPart.addEventListener('change', () => void execute({
  type: 'setSongTransition', songId: currentSong().id,
  mode: 'autoAfterPart', partId: elements.transitionPart.value,
}));

function refreshBanksIfStale() {
  if (Date.now() - lastBankRefreshAt >= 15_000) void refreshBanksNow({ quiet: true, reason: 'timer' });
}

window.addEventListener('focus', refreshBanksIfStale);
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') refreshBanksIfStale();
});
if ('IntersectionObserver' in window) {
  new IntersectionObserver((entries) => {
    if (entries.some(({ isIntersecting }) => isIntersecting)) refreshBanksIfStale();
  }).observe(elements.rigEditor);
}
setInterval(() => void refreshBanksNow({ quiet: true, reason: 'timer' }), 60_000);

async function bootstrap() {
  sessionToken = tokenFromFragment();
  try {
    // With no fragment token (a reload), the HttpOnly session cookie set on
    // the first authorized request re-accepts the session.
    await loadState();
    connectEvents();
    void refreshBanksNow({ quiet: true, reason: 'timer' });
  } catch (error) {
    if (!sessionToken) showNotice('Open the one-time Arranger editor link', 'error');
    else showNotice(error.message, 'error');
  }
}

void bootstrap();
