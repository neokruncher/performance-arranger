// S3d: the palette above the lanes. A chip is picked up and dropped on a lane;
// the editor answers where a point lands and what a drop sends (hooks).

/**
 * @typedef {object} ChipTarget
 * @property {boolean} accepts the lane under the point takes this chip
 * @property {HTMLElement} [track] the lane's `.action-track`
 * @property {number} [bar] the bar under the point
 * @property {number} [durationBars] the chip's length there (`partEnd` resolved)
 * @property {number} [bars] the Part's length
 *
 * @typedef {object} ChipHooks
 * @property {(chip: object) => unknown} start a chip left the palette; returns the drag's session
 * @property {(x: number, y: number, chip: object) => ChipTarget | null} target
 * @property {(chip: object, target: ChipTarget) => Promise<string | undefined>} drop the dropped block's id
 * @property {(droppedActionId?: string, session?: unknown) => void} end the chip is back or dropped
 */

/**
 * Three rows of labelled groups; one roving tab stop for the chips. S3e walk:
 * a group with a `toggle` has its label as a button (CUES folds the cue
 * lanes, AUTOMATION opens and closes every track group).
 */
export function renderPalette(container, rows, { onPointerDown, onToggle, onBrowse }) {
  const rowElements = rows.map((row) => {
    const element = document.createElement('div');
    element.className = 'palette-row';
    element.dataset.testid = `palette-${row.id}`;
    row.groups.forEach((group, index) => {
      const label = document.createElement(group.toggle ? 'button' : 'span');
      label.className = index === 0 ? 'palette-row-label' : 'palette-group-label';
      label.textContent = group.label;
      if (group.toggle) {
        label.type = 'button';
        label.classList.add('palette-toggle');
        label.dataset.testid = `palette-toggle-${group.toggle}`;
        label.dataset.toggle = group.toggle;
        label.addEventListener('click', () => onToggle?.(group.toggle));
      }
      element.append(label);
      if (!group.chips.length && group.empty) {
        const empty = document.createElement('span');
        empty.className = 'palette-empty';
        empty.textContent = group.empty;
        element.append(empty);
      }
      for (const chip of group.chips) {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'palette-chip';
        button.dataset.kind = chip.kind;
        button.dataset.testid = chip.testId;
        button.textContent = chip.label;
        // KR walk: a REC chip is as wide as the take it drops.
        if (chip.kind === 'recordLoop') button.style.setProperty('--chip-bars', String(chip.durationBars));
        button.tabIndex = -1;
        // AB: the Browse chip opens the Asset browser; it is never dragged.
        if (chip.kind === 'browseAssets') {
          button.classList.add('palette-browse');
          button.setAttribute('aria-haspopup', 'dialog');
          button.addEventListener('click', () => onBrowse?.(button));
        } else {
          button.addEventListener('pointerdown', (event) => onPointerDown(event, chip, button));
        }
        element.append(button);
      }
    });
    // AB: the Browse list drops down under the Assets chips, into this.
    if (row.id === 'assets') {
      const drawer = document.createElement('div');
      drawer.className = 'palette-drawer';
      drawer.dataset.testid = 'palette-assets-drawer';
      element.append(drawer);
    }
    return element;
  });
  container.replaceChildren(...rowElements);
  const first = container.querySelector('.palette-chip');
  if (first) first.tabIndex = 0;
}

/** Arrow keys walk the chips in reading order; the focused chip is the tab stop. */
export function focusNeighbourChip(container, from, step) {
  const chips = [...container.querySelectorAll('.palette-chip')];
  const next = chips[Math.max(0, Math.min(chips.length - 1, chips.indexOf(from) + step))];
  if (!next) return;
  for (const chip of chips) chip.tabIndex = chip === next ? 0 : -1;
  next.focus();
}

export function createGhost(chip) {
  const ghost = document.createElement('div');
  ghost.className = 'chip-ghost';
  ghost.dataset.testid = 'chip-ghost';
  ghost.dataset.kind = chip.kind;
  ghost.textContent = chip.label;
  return ghost;
}

/** Snapped into an accepting lane, or following the point struck through. */
export function placeGhost(ghost, target, point) {
  if (target?.accepts && target.track) {
    ghost.dataset.accepts = 'true';
    ghost.style.removeProperty('left');
    ghost.style.removeProperty('top');
    ghost.style.setProperty('--bars', String(target.bars));
    ghost.style.setProperty('--bar', String(target.bar));
    ghost.style.setProperty('--duration', String(target.durationBars ?? 1));
    ghost.dataset.bar = String(target.bar);
    // A block that would run past the Part's end is shown struck through.
    const fits = target.durationBars === undefined || target.bar + target.durationBars - 1 <= target.bars;
    ghost.dataset.fits = String(fits);
    if (!fits) ghost.style.setProperty('--duration', String(target.bars - target.bar + 1));
    if (ghost.parentElement !== target.track) target.track.append(ghost);
    return;
  }
  ghost.dataset.accepts = 'false';
  delete ghost.dataset.bar;
  if (point) {
    ghost.style.left = `${point.x + 8}px`;
    ghost.style.top = `${point.y + 8}px`;
  }
  if (ghost.parentElement !== document.body) document.body.append(ghost);
}

// The one chip drag in flight, so a second pick-up ends the first.
let cancelActiveDrag = null;

/**
 * A chip drag. Pointer capture keeps every move and the release on the chip;
 * pointercancel, or a release over a lane that does not take the chip, sends
 * nothing. A drag always ends (S3d walk: an abandoned "Drums Intro" ghost
 * stayed on screen and held the Part editor): losing the pointer capture, a
 * context menu, the window losing focus and Escape all cancel it.
 * @param {PointerEvent} event
 * @param {object} chip
 * @param {HTMLElement} chipElement
 * @param {ChipHooks} hooks
 */
export function beginChipDrag(event, chip, chipElement, hooks) {
  if (event.button !== 0) return;
  event.preventDefault();
  cancelActiveDrag?.();
  try {
    chipElement.setPointerCapture(event.pointerId);
  } catch {
    // A synthetic pointer has no capture; the chip still hears its own events.
  }
  const session = hooks.start(chip);
  const ghost = createGhost(chip);
  const at = (pointerEvent) => {
    const point = { x: pointerEvent.clientX, y: pointerEvent.clientY };
    return { point, target: hooks.target(point.x, point.y, chip) };
  };
  // S3R walk: a chip held near the window's top or bottom edge scrolls the
  // page, so lanes below the window are reachable; the ghost follows.
  let lastPoint = { x: event.clientX, y: event.clientY };
  let scrollFrame = null;
  const edgeScroll = () => {
    scrollFrame = null;
    const edge = 48;
    const step = lastPoint.y > window.innerHeight - edge ? 18 : lastPoint.y < edge ? -18 : 0;
    if (!step) return;
    window.scrollBy(0, step);
    placeGhost(ghost, hooks.target(lastPoint.x, lastPoint.y, chip), lastPoint);
    scrollFrame = requestAnimationFrame(edgeScroll);
  };
  const onMove = (moveEvent) => {
    const { point, target } = at(moveEvent);
    lastPoint = point;
    placeGhost(ghost, target, point);
    if (scrollFrame === null) edgeScroll();
  };
  const onKey = (keyEvent) => {
    if (keyEvent.key !== 'Escape') return;
    keyEvent.preventDefault();
    keyEvent.stopPropagation();
    onCancel();
  };
  const detach = () => {
    if (scrollFrame !== null) cancelAnimationFrame(scrollFrame);
    scrollFrame = null;
    chipElement.removeEventListener('pointermove', onMove);
    chipElement.removeEventListener('pointerup', onUp);
    chipElement.removeEventListener('pointercancel', onCancel);
    chipElement.removeEventListener('lostpointercapture', onCancel);
    window.removeEventListener('contextmenu', onCancel, true);
    window.removeEventListener('blur', onCancel);
    document.removeEventListener('keydown', onKey, true);
    ghost.remove();
    if (cancelActiveDrag === onCancel) cancelActiveDrag = null;
  };
  function onCancel() {
    detach();
    hooks.end(undefined, session);
  }
  const onUp = async (upEvent) => {
    const { target } = at(upEvent);
    detach();
    let dropped;
    try {
      if (target?.accepts) dropped = await hooks.drop(chip, target);
    } catch {
      // The editor has shown the reason; the chip springs back.
    }
    hooks.end(dropped, session);
  };
  chipElement.addEventListener('pointermove', onMove);
  chipElement.addEventListener('pointerup', onUp);
  chipElement.addEventListener('pointercancel', onCancel);
  chipElement.addEventListener('lostpointercapture', onCancel);
  window.addEventListener('contextmenu', onCancel, true);
  window.addEventListener('blur', onCancel);
  document.addEventListener('keydown', onKey, true);
  cancelActiveDrag = onCancel;
  placeGhost(ghost, null, { x: event.clientX, y: event.clientY });
}
