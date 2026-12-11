// AB (maintainer, 2026-09-23): the Asset browser. The palette holds only the Assets
// this Song uses plus one Browse chip; every other discovered Asset is picked
// here: a list that drops down under the Assets chips (maintainer at the rig:
// "lets just make it a drop down scrollable list and not a popup") and stays
// open while rows are dragged out to the lanes. A row is a chip: drag it to
// its lane, or click it to arm it for the next lane click. Tabs are the
// rig's Asset lanes by number, All first and by default; a lane with nothing
// on it stays in place, dimmed, so the strip never shifts. Search applies
// within the active tab. Escape, × and the Browse chip close it.
//
// Pure DOM: the editor gives it a container, the entries and the lanes, and
// hears `onPick` and `onDrag`.

const ALL = 'all';

// The tab the browser opened on last, for the session. A lane-cell door
// always opens on its own lane; the Browse door remembers.
let rememberedTab = ALL;

function laneOrdinal(laneId) {
  return Number(String(laneId).match(/(\d+)$/u)?.[1] ?? 0);
}

/**
 * The leading words a run of labels shares, when the run is long enough for
 * them to be noise rather than the name: dimmed, never hidden. A run is the
 * labels that start with the same word; its prefix is at least two words and
 * leaves every label at least one word of its own.
 * @param {string[]} labels
 * @returns {Map<string, string>} label → its dimmed prefix (labels with none are absent)
 */
export function sharedPrefixes(labels) {
  const runs = new Map();
  for (const label of labels) {
    const words = label.split(' ');
    if (words.length < 3) continue;
    const run = runs.get(words[0]) ?? [];
    run.push(words);
    runs.set(words[0], run);
  }
  const prefixes = new Map();
  for (const run of runs.values()) {
    if (run.length < 3) continue;
    const first = run[0];
    let count = 0;
    while (count < first.length - 1 && run.every((other) => other[count] === first[count] && other.length > count + 1)) {
      count += 1;
    }
    if (count < 2) continue;
    const prefix = `${first.slice(0, count).join(' ')} `;
    for (const words of run) prefixes.set(words.join(' '), prefix);
  }
  return prefixes;
}

/**
 * Entries in the tab, filtered by the search term, in catalogue order.
 * Exported so the ordering has a test without a page.
 */
export function visibleEntries(entries, { tab = ALL, term = '' } = {}) {
  const needle = term.trim().toLowerCase();
  return entries.filter((entry) => (
    (tab === ALL || entry.laneId === tab)
    && (needle === '' || String(entry.label ?? '').toLowerCase().includes(needle))
  ));
}

/**
 * @param {object} options
 * @param {HTMLElement} options.container where the list mounts (the palette's drawer)
 * @param {object[]} options.entries the discovered Assets (catalogue entries)
 * @param {{ id: string }[]} options.lanes the rig's Asset lanes, in rig order
 * @param {Set<string>} options.usedIds prepared ids this Song already holds
 * @param {string} [options.laneId] open on this lane's tab (the lane-cell door)
 * @param {string} [options.placement] what a pick does, for the header
 * @param {(entry: object) => void} options.onPick a click on a row
 * @param {(entry: object, event: PointerEvent, row: HTMLElement) => void} [options.onDrag]
 *   a press on a row: the editor starts a chip drag from it
 * @param {() => void} [options.onClose]
 * @returns {{ close: () => void, element: HTMLElement,
 *   mount: (container: HTMLElement) => void,
 *   update: (next: { entries?: object[], usedIds?: Set<string> }) => void }}
 */
export function openAssetBrowser({ container, entries, lanes, usedIds, laneId, placement, onPick, onDrag, onClose }) {
  const root = document.createElement('div');
  root.className = 'asset-browser';
  root.dataset.testid = 'asset-browser';
  root.setAttribute('role', 'region');
  root.setAttribute('aria-label', 'Prerecorded Clips');

  let tab = laneId ?? rememberedTab;
  if (tab !== ALL && !lanes.some(({ id }) => id === tab)) tab = ALL;
  let term = '';
  let current = { entries, usedIds };

  const head = document.createElement('div');
  head.className = 'asset-browser-head';
  head.dataset.testid = 'asset-browser-head';
  const where = document.createElement('span');
  where.className = 'asset-browser-where';
  where.dataset.testid = 'asset-browser-where';
  where.textContent = placement ?? '';
  const closeButton = document.createElement('button');
  closeButton.type = 'button';
  closeButton.className = 'asset-browser-close';
  closeButton.dataset.testid = 'asset-browser-close';
  closeButton.setAttribute('aria-label', 'Close');
  closeButton.textContent = '×';
  closeButton.addEventListener('click', () => close());
  head.append(where, closeButton);

  const tabs = document.createElement('div');
  tabs.className = 'asset-browser-tabs';
  tabs.setAttribute('role', 'tablist');
  tabs.setAttribute('aria-label', 'Asset lane');
  const tabSpecs = () => {
    const countByLane = new Map();
    for (const entry of current.entries) countByLane.set(entry.laneId, (countByLane.get(entry.laneId) ?? 0) + 1);
    return [{ id: ALL, label: 'All', title: 'Every Asset lane', count: current.entries.length }, ...lanes.map((lane) => ({
      id: lane.id,
      label: String(laneOrdinal(lane.id)),
      title: `Clip Lane ${laneOrdinal(lane.id)} · ${lane.trackAlias ?? lane.id}`,
      count: countByLane.get(lane.id) ?? 0,
    }))];
  };
  const tabButtons = tabSpecs().map((spec) => {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'asset-browser-tab';
    button.setAttribute('role', 'tab');
    button.dataset.testid = `asset-browser-tab-${spec.id}`;
    button.dataset.lane = spec.id;
    button.textContent = spec.label;
    button.addEventListener('click', () => selectTab(spec.id));
    tabs.append(button);
    return button;
  });

  const searchRow = document.createElement('div');
  searchRow.className = 'asset-browser-search';
  const search = document.createElement('input');
  search.type = 'search';
  search.id = 'asset-browser-search';
  search.dataset.testid = 'asset-browser-search';
  search.autocomplete = 'off';
  search.spellcheck = false;
  search.setAttribute('aria-label', 'Search prerecorded clips');
  search.addEventListener('input', () => {
    term = search.value;
    paintList();
  });
  searchRow.append(search);

  const list = document.createElement('div');
  list.className = 'asset-browser-list';
  list.dataset.testid = 'asset-browser-list';
  list.setAttribute('role', 'listbox');

  const foot = document.createElement('div');
  foot.className = 'asset-browser-foot';
  foot.dataset.testid = 'asset-browser-foot';

  root.append(head, tabs, searchRow, list, foot);

  const tabName = () => (tab === ALL ? 'All' : `Lane ${laneOrdinal(tab)}`);

  function paintTabs() {
    const specs = tabSpecs();
    tabButtons.forEach((button, index) => {
      const spec = specs[index];
      const on = button.dataset.lane === tab;
      button.setAttribute('aria-selected', String(on));
      button.tabIndex = on ? 0 : -1;
      button.title = `${spec.title} · ${spec.count} Asset${spec.count === 1 ? '' : 's'}`;
      if (spec.count === 0) button.dataset.empty = 'true';
      else delete button.dataset.empty;
    });
    search.placeholder = tab === ALL
      ? `Search all ${current.entries.length} Asset${current.entries.length === 1 ? '' : 's'}`
      : `Search Clip Lane ${laneOrdinal(tab)}`;
    root.dataset.tab = tab;
  }

  function paintList() {
    const shown = visibleEntries(current.entries, { tab, term });
    const prefixes = sharedPrefixes(shown.map(({ label }) => String(label ?? '')));
    list.replaceChildren(...shown.map((entry) => {
      const row = document.createElement('button');
      row.type = 'button';
      row.className = 'asset-browser-item';
      row.setAttribute('role', 'option');
      row.dataset.testid = `asset-browser-item-${entry.id}`;
      row.dataset.lane = entry.laneId;
      row.tabIndex = -1;
      const name = document.createElement('span');
      name.className = 'asset-browser-name';
      const label = String(entry.label ?? entry.id);
      const prefix = prefixes.get(label);
      if (prefix) {
        const dim = document.createElement('span');
        dim.className = 'asset-browser-prefix';
        dim.textContent = prefix;
        const rest = document.createElement('b');
        rest.textContent = label.slice(prefix.length);
        name.append(dim, rest);
      } else {
        const rest = document.createElement('b');
        rest.textContent = label;
        name.append(rest);
      }
      name.title = label;
      row.append(name);
      if (tab === ALL) {
        const lane = document.createElement('span');
        lane.className = 'asset-browser-lane';
        lane.textContent = String(laneOrdinal(entry.laneId));
        lane.title = `Clip Lane ${laneOrdinal(entry.laneId)}`;
        row.append(lane);
      }
      const used = document.createElement('span');
      used.className = 'asset-browser-used';
      if (current.usedIds.has(entry.id)) {
        used.textContent = '✓';
        used.title = 'In this Song';
        row.dataset.used = 'true';
      }
      row.append(used);
      // A press may become a drag (the editor's chip drag, from this row);
      // a click that did not move is a pick. With pointer capture the click
      // lands on the row even after a drag, so the movement decides.
      let press = null;
      row.addEventListener('pointerdown', (event) => {
        if (event.button !== 0) return;
        press = { x: event.clientX, y: event.clientY, moved: false };
        onDrag?.(entry, event, row);
      });
      row.addEventListener('pointermove', (event) => {
        if (press && Math.hypot(event.clientX - press.x, event.clientY - press.y) > 4) press.moved = true;
      });
      row.addEventListener('click', () => {
        const moved = press?.moved;
        press = null;
        if (moved || closed) return;
        onPick(entry);
      });
      return row;
    }));
    if (shown.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'asset-browser-empty';
      empty.textContent = term.trim()
        ? `Nothing in ${tabName()} matches “${term.trim()}”`
        : `Nothing on ${tabName()} yet · put a clip in its slot and Refresh`;
      list.append(empty);
    }
    const noun = term.trim() ? 'match' : 'Asset';
    foot.textContent = `${tabName()} · ${shown.length} ${noun}${shown.length === 1 ? '' : (noun === 'match' ? 'es' : 's')}`;
  }

  function selectTab(next) {
    tab = next;
    if (!laneId) rememberedTab = next;
    paintTabs();
    paintList();
  }

  function rows() {
    return [...list.querySelectorAll('.asset-browser-item')];
  }

  function moveFocus(step) {
    const items = rows();
    if (!items.length) return;
    const index = items.indexOf(document.activeElement);
    const next = index === -1
      ? (step > 0 ? 0 : items.length - 1)
      : Math.max(0, Math.min(items.length - 1, index + step));
    items[next].focus();
    items[next].scrollIntoView({ block: 'nearest' });
  }

  root.addEventListener('keydown', (event) => {
    // The editor's Escape clears the selection and the palette's arrows walk
    // the chips: none of that while the browser has the keys.
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      close();
      return;
    }
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      if (event.target.closest('.asset-browser-tabs')) return;
      event.preventDefault();
      event.stopPropagation();
      moveFocus(event.key === 'ArrowDown' ? 1 : -1);
      return;
    }
    if ((event.key === 'ArrowLeft' || event.key === 'ArrowRight') && event.target.closest('.asset-browser-tabs')) {
      event.preventDefault();
      event.stopPropagation();
      const order = tabButtons.map(({ dataset }) => dataset.lane);
      const index = order.indexOf(tab);
      const next = order[Math.max(0, Math.min(order.length - 1, index + (event.key === 'ArrowRight' ? 1 : -1)))];
      selectTab(next);
      tabButtons[order.indexOf(next)].focus();
      return;
    }
    if (event.key === 'Enter' && event.target === search) {
      event.preventDefault();
      event.stopPropagation();
      rows()[0]?.click();
    }
  });

  let closed = false;
  function close() {
    if (closed) return;
    closed = true;
    root.remove();
    onClose?.();
  }

  container.append(root);
  paintTabs();
  paintList();
  search.focus({ preventScroll: true });
  return {
    close,
    element: root,
    // The palette repaints when the Song's Assets change; the list moves into
    // the new drawer and reads the new ticks, keeping its tab and search.
    mount: (next) => { if (!closed && root.parentElement !== next) next.append(root); },
    update: ({ entries: nextEntries, usedIds: nextUsed } = {}) => {
      if (closed) return;
      current = { entries: nextEntries ?? current.entries, usedIds: nextUsed ?? current.usedIds };
      paintTabs();
      paintList();
    },
  };
}
