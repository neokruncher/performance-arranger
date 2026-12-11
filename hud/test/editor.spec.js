import { expect, test } from '@playwright/test';
import { readFile } from 'node:fs/promises';
import { representativeFixedPoolShow } from '../../core/fixtures/representative-12-bars.js';
import { createStarterShow } from '../../core/model/starter.js';
import { templateDemoShow } from '../../core/fixtures/demo-template.js';
import { startFakeEventServer } from './fake-event-server.mjs';

let eventServer;

// Maintainer, 2026-09-20: Perform, Undo, Redo and Preflight are on the header bar;
// Export/Import, Clear takes and the destructive starter live in Advanced.
async function openAdvanced(page) {
  const menu = page.getByTestId('advanced-menu');
  if (!(await menu.evaluate((node) => node.open))) await menu.locator('summary').click();
}

test.beforeEach(async ({ page }) => {
  eventServer = await startFakeEventServer();
  await page.goto(eventServer.editorBootstrapUrl);
  await expect(page.getByTestId('editor-connection')).toHaveAttribute('data-connected', 'true');
  await expect(page.getByTestId('validation')).toHaveAttribute('data-valid', 'true');
});

test.afterEach(async () => {
  await eventServer?.close();
  eventServer = undefined;
});

// E2 (maintainer, 2026-09-15): Master collapses like a track and starts collapsed,
// so a spec that reaches its four rows opens it first.
async function openMaster(page) {
  const group = page.getByTestId('group-master');
  if (!(await group.evaluate((node) => node.open))) await group.locator('summary').click();
}

// S3d: a chip dragged from the palette onto a lane at a bar, by the pointer.
// The lane may appear only once the chip is in flight (a dim lane).
// Centred, not just in view: the sticky header covers the top edge.
const centre = (locator) => locator.evaluate((node) => node.scrollIntoView({ block: 'center' }));

async function dropChip(page, chipTestId, laneId, bar) {
  const chip = page.getByTestId(chipTestId);
  await centre(chip);
  const chipBox = await chip.boundingBox();
  await page.mouse.move(chipBox.x + chipBox.width / 2, chipBox.y + chipBox.height / 2);
  await page.mouse.down();
  const track = page.getByTestId(`lane-${laneId}`).locator('.action-track');
  await centre(track);
  const box = await track.boundingBox();
  const bars = Number(await track.evaluate((node) => node.style.getPropertyValue('--bars')));
  await page.mouse.move(box.x + (bar - 0.5) * box.width / bars, box.y + box.height / 2, { steps: 5 });
  await page.mouse.up();
  // The drop has settled (and its block taken focus) before the next gesture.
  await expect(page.getByTestId('part-editor')).not.toHaveAttribute('data-chip-in-flight', 'true');
}

// AB: an Asset this Song does not hold yet is placed through the browser —
// click the empty cell on the lane row at the bar, then the row in the list.
async function placeAsset(page, entryId, laneId, bar) {
  const track = page.getByTestId(`lane-${laneId}`).locator('.action-track');
  await centre(track);
  const box = await track.boundingBox();
  const bars = Number(await track.evaluate((node) => node.style.getPropertyValue('--bars')));
  await page.mouse.click(box.x + (bar - 0.5) * box.width / bars, box.y + box.height / 2);
  await expect(page.getByTestId('asset-browser')).toBeVisible();
  await page.getByTestId(`asset-browser-item-${entryId}`).click();
  await page.getByTestId('asset-browser-close').click();
  await expect(page.getByTestId('asset-browser')).toHaveCount(0);
}

// AB: through the Browse chip — a pick arms the chip (the keyboard drop), and
// the lane that takes it, dim if the Song has nothing on it yet, is clicked.
async function browseAsset(page, entryId, laneId, bar) {
  await page.getByTestId('chip-browse-assets').click();
  await page.getByTestId(`asset-browser-item-${entryId}`).click();
  await expect(page.getByTestId('part-editor')).toHaveAttribute('data-chip-in-flight', 'true');
  const track = page.getByTestId(`lane-${laneId}`).locator('.action-track');
  await centre(track);
  const box = await track.boundingBox();
  const bars = Number(await track.evaluate((node) => node.style.getPropertyValue('--bars')));
  await page.mouse.click(box.x + (bar - 0.5) * box.width / bars, box.y + box.height / 2);
  await expect(page.getByTestId('part-editor')).not.toHaveAttribute('data-chip-in-flight', 'true');
  await page.getByTestId('asset-browser-close').click();
  await expect(page.getByTestId('asset-browser')).toHaveCount(0);
}

// A block dragged by its body (a move, or with Alt a copy) or by an edge.
async function dragBlock(page, actionId, deltaBars, { edge = null, alt = false } = {}) {
  const block = page.getByTestId(`action-${actionId}`);
  // A click repaints the block it lands on; scroll the one that is there now,
  // until it is centred (a repaint can replace the node just scrolled, and the
  // sticky header covers the top of the page).
  const viewport = page.viewportSize();
  await expect(async () => {
    await centre(block);
    const shown = await block.boundingBox();
    // Rail (2026-09-18): the page is shorter, so a block near its foot cannot
    // always be centred; on screen, clear of the sticky header, is enough.
    expect(shown.y).toBeGreaterThan(70);
    expect(shown.y + shown.height).toBeLessThan(viewport.height);
  }).toPass();
  const track = await block.locator('xpath=..').boundingBox();
  const bars = Number(await block.evaluate((node) => node.style.getPropertyValue('--bars')));
  const grip = edge === 'end'
    ? page.getByTestId(`resize-${actionId}`)
    : edge === 'start' ? page.getByTestId(`resize-start-${actionId}`) : block.locator('.action-block-label');
  const box = await grip.boundingBox();
  const x = box.x + box.width / 2;
  const y = box.y + box.height / 2;
  if (alt) await page.keyboard.down('Alt');
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + deltaBars * track.width / bars, y, { steps: 4 });
  await page.mouse.up();
  if (alt) await page.keyboard.up('Alt');
}

function partActions(partId) {
  return eventServer.history.snapshot().songs[0].parts.find(({ id }) => id === partId).actions;
}

async function addOpenPart(page, bars = 4, id = 'new-part') {
  // EC4: the "+" folder tab adds a Part and opens it; bars/repeats are in the
  // title row (no deck, no "Open" button, and the title no longer shows bars).
  await page.getByTestId('part-tab-add').click();
  await expect(page.getByTestId(`part-tab-${id}`)).toHaveAttribute('data-selected', 'true');
  if (bars !== 4) {
    await page.getByTestId(`duration-${id}`).fill(String(bars));
    await page.getByTestId(`duration-${id}`).press('Tab');
    await expect(page.getByTestId(`duration-${id}`)).toHaveValue(String(bars));
  }
}

// S3b: no backward compatibility. A refused Blob names what the Set must be
// re-authored without, one line per action, in the first-run panel.
test('a refused saved plan lists each retired action in the first-run panel', async ({ page }) => {
  await eventServer.close();
  eventServer = await startFakeEventServer({
    plan: null,
    planLoadError: {
      code: 'plan_blob.invalid',
      message: 'The saved Set Blob is invalid and was not replaced',
      issues: [{
        path: '$.songs[0].parts[1].actions[2].type',
        code: 'action.retired',
        message: "stopLoop was retired in Series 3: a block's end is its stop",
        songName: 'Practice', partName: 'Verse', actionId: 'verse-stop',
      }],
    },
  });
  await page.goto(eventServer.editorBootstrapUrl);
  await expect(page.getByTestId('editor-connection')).toHaveAttribute('data-connected', 'true');
  const panel = page.getByTestId('plan-load-error');
  await expect(panel).toBeVisible();
  // S3R walk (maintainer, 2026-09-11: "less cryptic"): no "Blob", no schema words.
  await expect(panel).toContainText('This Set\'s saved plan was made before Series 3 and can\'t be loaded');
  await expect(panel).not.toContainText('Blob');
  await expect(page.getByTestId('plan-load-issue-verse-stop')).toHaveText(
    "Verse · Stop verse-stop · retired in Series 3: a block's end is its stop",
  );
});

test('S3R walk: each refused setting reads in words: the block, what it lacks or uses, and why', async ({ page }) => {
  const at = (actionType, actionId, partName, code, field) => ({
    path: `$.songs[0].parts[0].actions[0].${field}`, code, message: 'schema words', partName, actionId, actionType,
  });
  await eventServer.close();
  eventServer = await startFakeEventServer({
    plan: null,
    planLoadError: {
      code: 'plan_blob.invalid',
      message: 'The saved Set Blob is invalid and was not replaced',
      issues: [
        at('recordLoop', 'take-a', 'Record', 'schema.unknown_property', 'onFinish'),
        at('monitorOn', 'mon-guitar', 'Round', 'action.duration', 'durationBars'),
        at('rampParam', 'fade-out', 'Fade', 'automation.row', 'row'),
        { ...at('rampParam', 'fade-out', 'Fade', 'ramp.from', 'from'), actionId: 'fade-out' },
        at('playLoop', 'odd', 'Round', 'schema.unknown_property', 'sparkle'),
      ],
    },
  });
  await page.goto(eventServer.editorBootstrapUrl);
  await expect(page.getByTestId('editor-connection')).toHaveAttribute('data-connected', 'true');
  await expect(page.getByTestId('plan-load-error').locator('li')).toHaveText([
    'Record · REC take-a · uses a finish mode, retired in Series 3: a take plays only where a PLAY block is placed',
    'Round · Monitor mon-guitar · has no length: every Monitor block now has one',
    'Fade · Ramp fade-out · needs an automation row',
    'Fade · Ramp fade-out · needs a start value',
    'Round · PLAY odd · has a setting Series 3 does not use ("sparkle")',
  ]);
  await expect(page.getByTestId('plan-load-error')).not.toContainText('schema');
});

test('blank device creates a complete starter Show without JSON and exposes setlist controls', async ({ page }) => {
  await eventServer.close();
  eventServer = await startFakeEventServer({ plan: null });
  await page.goto(eventServer.editorBootstrapUrl);
  await expect(page.getByTestId('editor-connection')).toHaveAttribute('data-connected', 'true');

  await expect(page.getByTestId('first-run')).toBeVisible();
  await expect(page.getByTestId('rig-editor')).toBeHidden();
  await expect(page.getByTestId('preflight')).toBeDisabled();
  await expect(page.getByTestId('advanced-menu')).toContainText('Advanced');
  await page.getByTestId('first-run').getByRole('button', { name: 'Create starter Setlist' }).click();

  await expect(page.getByTestId('first-run')).toBeHidden();
  await expect(page.getByTestId('show-name')).toHaveValue('Untitled Set');
  await expect(page.getByTestId('editor-song-name')).toHaveValue('Song 1');
  await expect(page.getByTestId('editor-tempo')).toHaveValue('120');
  await expect(page.getByTestId('part-tabs').locator('.editor-tab.part-tab')).toHaveCount(1);

  // Rail (2026-09-18): the Set name field shows only to rename.
  await page.getByTestId('rename-set').click();
  await page.getByTestId('show-name').fill('Rehearsal Show');
  await page.getByTestId('show-name').press('Tab');
  await page.getByTestId('editor-song-name').fill('Opening Song');
  await page.getByTestId('editor-song-name').press('Tab');
  await page.getByTestId('editor-tempo').fill('118.5');
  await page.getByTestId('editor-tempo').press('Tab');
  await page.getByTitle('Add Song').click();

  await expect(page.getByTestId('set-songs').locator('.set-song')).toHaveCount(2);
  await expect(page.getByTestId('editor-song-name')).toHaveValue('Song 2');
  await page.getByTestId('set-song-song-1').locator('.set-song-name').click();
  await expect(page.getByTestId('editor-song-name')).toHaveValue('Opening Song');
  await expect(page.getByTestId('editor-tempo')).toHaveValue('118.5');
  await page.getByTestId('song-transition').selectOption('autoAfterPart');
  await expect(page.getByTestId('transition-part-field')).toBeVisible();
  await expect.poll(() => eventServer.history.snapshot().songs[0].transition).toEqual({
    mode: 'autoAfterPart', partId: 'song-1-part-1',
  });
});

test('the Part tabs and title row cover every Part operation with independent variations', async ({ page }) => {
  const tabs = page.getByTestId('part-tabs').locator('.editor-tab.part-tab');
  const renameSelectedTab = async (id, name) => {
    await page.getByTestId(`part-tab-${id}`).dblclick();
    await page.locator('.inline-rename').fill(name);
    await page.locator('.inline-rename').press('Enter');
  };
  await expect(tabs).toHaveCount(7);

  // "+" adds a Part and opens it.
  await page.getByTestId('part-tab-add').click();
  await expect(tabs).toHaveCount(8);
  await expect(page.getByTestId('part-tab-new-part')).toHaveAttribute('data-selected', 'true');

  // Rename by double-clicking the tab.
  await renameSelectedTab('new-part', 'Breakdown');
  await expect.poll(() => eventServer.history.snapshot().songs[0].parts
    .find((part) => part.id === 'new-part').name).toBe('Breakdown');
  await expect(page.getByTestId('selected-part-name')).toContainText('Breakdown');

  // Bars, repeats and hold from the title row.
  await page.getByTestId('duration-new-part').fill('6');
  await page.getByTestId('duration-new-part').press('Tab');
  await page.getByTestId('repeats-new-part').fill('2');
  await page.getByTestId('repeats-new-part').press('Tab');
  await page.getByTestId('hold-new-part').check();
  await expect.poll(() => {
    const plan = eventServer.history.snapshot();
    const part = plan.songs[0].parts.find((candidate) => candidate.id === 'new-part');
    const entry = plan.songs[0].arrangement.find((candidate) => candidate.partId === 'new-part');
    return { bars: part.bars, repeats: entry.repeats, holdBar: part.actions[0]?.bar };
  }).toEqual({ bars: 6, repeats: 2, holdBar: 6 });

  // Duplicate to an independent variation from the tab menu, then rename it.
  await page.getByTestId('part-tab-new-part').click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Duplicate' }).click();
  await expect(tabs).toHaveCount(9);
  await renameSelectedTab('new-part-variation', 'Breakdown Variation 2');
  await expect.poll(() => eventServer.history.snapshot().songs[0].parts
    .find((part) => part.id === 'new-part-variation').name).toBe('Breakdown Variation 2');
  // The original is untouched — the variation is independent.
  await expect.poll(() => eventServer.history.snapshot().songs[0].parts
    .find((part) => part.id === 'new-part').name).toBe('Breakdown');

  // (Reorder by drag/keyboard is covered by its own spec.)

  // Delete the variation from the menu.
  await page.getByTestId('part-tab-new-part-variation').click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Delete' }).click();
  await expect(tabs).toHaveCount(8);
  await expect(page.getByTestId('part-tab-new-part-variation')).toHaveCount(0);
});

// V1d found it; S3a/EC4 fixed it: the focused title-row field survives a render.
test('a number field keeps its selection when a state frame re-renders mid-edit', async ({ page }) => {
  await page.getByTestId('part-tab-intro').click();
  const duration = page.getByTestId('duration-intro');
  const before = await duration.inputValue();
  expect(before.length).toBeGreaterThan(0);
  await duration.focus();
  await duration.evaluate((input) => input.select());

  // Change the plan underneath the edit, then announce it: the tab picking up
  // the rename is proof the re-render completed, not a sleep.
  const song = eventServer.history.snapshot().songs[0];
  eventServer.history.execute({
    type: 'renamePart', songId: song.id, partId: 'intro', name: 'Intro Renamed',
  });
  eventServer.publish({ type: 'plan' });
  await expect(page.getByTestId('part-tab-intro')).toHaveText('Intro Renamed');

  await page.keyboard.type('6');
  await expect(duration).toHaveValue('6');
});

// EC4: a state frame that does not change the open Part's bars/repeats/key/hold
// leaves the title-row field node in place; nothing is rebuilt that did not
// change (the meta paints in its own narrow section).
test('an unrelated state frame keeps the Part meta field node', async ({ page }) => {
  await page.getByTestId('part-tab-intro').click();
  const song = eventServer.history.snapshot().songs[0];
  eventServer.history.execute({
    type: 'duplicateSong', songId: song.id, newSongId: 'other-song', name: 'Other Song',
  });
  eventServer.publish({ type: 'plan' });
  await expect(page.getByTestId('set-song-other-song')).toContainText('Other Song');

  const handle = await page.getByTestId('duration-intro').elementHandle();
  eventServer.history.execute({ type: 'renameSong', songId: 'other-song', name: 'Other Song Renamed' });
  eventServer.publish({ type: 'plan' });
  await expect(page.getByTestId('set-song-other-song')).toContainText('Other Song Renamed');

  expect(await handle.evaluate((element) => element.isConnected)).toBe(true);
  expect(await handle.evaluate((element) => element.dataset.testid)).toBe('duration-intro');
});

// S3a: a frame landing mid-drag used to rebuild the grid under the pointer,
// leaving the preview on a detached block. The drag now owns its block.
test('a state frame landing mid-drag does not end the drag', async ({ page }) => {
  const commands = [];
  page.on('request', (request) => {
    if (request.url().includes('/editor/command')) commands.push(JSON.parse(request.postData() ?? '{}'));
  });
  await page.getByTestId('part-tab-verse-2').click();
  const actionId = 'verse-2-guitar-b';
  const block = page.getByTestId(`action-${actionId}`);
  await block.scrollIntoViewIfNeeded();
  const box = await block.boundingBox();
  const trackBox = await block.locator('xpath=..').boundingBox();
  const barWidth = trackBox.width / 8;
  const y = box.y + box.height / 2;
  const x = box.x + box.width / 3;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + barWidth * 2, y, { steps: 4 });
  await expect(block).toHaveAttribute('data-preview', 'bar 3');

  const song = eventServer.history.snapshot().songs[0];
  eventServer.history.execute({
    type: 'renamePart', songId: song.id, partId: 'bridge', name: 'Bridge Renamed',
  });
  eventServer.publish({ type: 'plan' });
  await expect(page.getByTestId('part-tab-bridge')).toHaveText('Bridge Renamed');

  await page.mouse.move(x + barWidth * 3, y, { steps: 2 });
  await expect(block).toHaveAttribute('data-preview', 'bar 4');
  await page.mouse.up();
  await expect.poll(() => eventServer.history.snapshot().songs[0].parts
    .find((part) => part.id === 'verse-2').actions[0].bar).toBe(4);
  await expect(page.getByTestId(`action-${actionId}`)).toHaveAttribute('data-bar', '4');
  expect(commands.filter(({ command }) => command?.type === 'moveAction')).toHaveLength(1);
});

// S3a: the focused field is the same node before and after a frame that
// changes its own Part card, so the caret never moves.
test('a state frame mid-typing keeps the caret', async ({ page }) => {
  await page.getByTestId('part-tab-intro').click();
  const duration = page.getByTestId('duration-intro');
  await duration.fill('1');
  const handle = await duration.elementHandle();

  const song = eventServer.history.snapshot().songs[0];
  eventServer.history.execute({
    type: 'renamePart', songId: song.id, partId: 'intro', name: 'Intro Renamed',
  });
  eventServer.publish({ type: 'plan' });
  await expect(page.getByTestId('part-tab-intro')).toHaveText('Intro Renamed');

  await page.keyboard.type('2');
  await expect(duration).toHaveValue('12');
  expect(await handle.evaluate((element) => element.isConnected)).toBe(true);
});

test('Part Editor drag and resize snap action blocks to integer bars', async ({ page }) => {
  await page.getByTestId('part-tab-verse-2').click();
  const actionId = 'verse-2-guitar-b';
  let block = page.getByTestId(`action-${actionId}`);
  let handle = page.getByTestId(`resize-${actionId}`);
  await handle.scrollIntoViewIfNeeded();
  const initialBox = await block.boundingBox();
  const handleBox = await handle.boundingBox();
  await page.mouse.move(handleBox.x + handleBox.width / 2, handleBox.y + handleBox.height / 2);
  await page.mouse.down();
  await page.mouse.move(initialBox.x + initialBox.width * 0.49, handleBox.y + handleBox.height / 2);
  await page.mouse.up();
  await expect.poll(() => eventServer.history.snapshot().songs[0].parts
    .find((part) => part.id === 'verse-2').actions[0].durationBars).toBe(2);

  block = page.getByTestId(`action-${actionId}`);
  await expect(block).toHaveAttribute('data-duration', '2');
  const resizedBox = await block.boundingBox();
  const trackBox = await block.locator('xpath=..').boundingBox();
  await page.mouse.move(resizedBox.x + resizedBox.width / 3, resizedBox.y + resizedBox.height / 2);
  await page.mouse.down();
  await page.mouse.move(
    resizedBox.x + resizedBox.width / 3 + trackBox.width * 2.2 / 8,
    resizedBox.y + resizedBox.height / 2,
  );
  await page.mouse.up();
  await expect.poll(() => eventServer.history.snapshot().songs[0].parts
    .find((part) => part.id === 'verse-2').actions[0].bar).toBe(3);
  await expect(page.getByTestId(`action-${actionId}`)).toHaveAttribute('data-bar', '3');
  await expect(page.getByTestId('inspector')).toContainText('Guitar Voice 2 · Guitar B');
});

test('a chip over a lane that does not take it is refused without a command', async ({ page }) => {
  const commands = [];
  page.on('request', (request) => {
    if (request.url().includes('/editor/command')) commands.push(request.postData());
  });
  await page.getByTestId('part-tab-intro').click();
  const chip = page.getByTestId('chip-recordLoop-2');
  await chip.scrollIntoViewIfNeeded();
  const chipBox = await chip.boundingBox();
  await page.mouse.move(chipBox.x + chipBox.width / 2, chipBox.y + chipBox.height / 2);
  await page.mouse.down();
  const cues = page.getByTestId('lane-cues').locator('.action-track');
  const box = await cues.boundingBox();
  await page.mouse.move(box.x + box.width / 4, box.y + box.height / 2, { steps: 4 });
  await expect(page.getByTestId('chip-ghost')).toHaveAttribute('data-accepts', 'false');
  await page.mouse.up();
  await expect(page.getByTestId('chip-ghost')).toHaveCount(0);
  expect(commands).toEqual([]);
  expect(partActions('intro')).toHaveLength(1);
});

test('a drop past the Part end springs back with the reason', async ({ page }) => {
  await page.getByTestId('part-tab-intro').click();
  await dropChip(page, 'chip-recordLoop-4', 'source-Synth', 3);
  await expect(page.getByTestId('editor-notice')).toHaveAttribute('data-tone', 'error');
  await expect(page.getByTestId('editor-notice')).toContainText('REC 4 bars at bar 3 must end inside its Part (bar 4)');
  await expect(page.locator('.action-block[data-kind="recordLoop"]')).toHaveCount(1);
  expect(partActions('intro').map(({ type }) => type)).toEqual(['recordLoop']);
});

test('undo and redo restore the visible canonical document', async ({ page }) => {
  const introTab = page.getByTestId('part-tab-intro');
  await introTab.dblclick();
  await page.locator('.inline-rename').fill('Opening');
  await page.locator('.inline-rename').press('Enter');
  await expect(introTab).toHaveText('Opening');
  await openAdvanced(page);
  await page.getByTestId('undo').click();
  await expect(introTab).toHaveText('Intro');
  await openAdvanced(page);
  await page.getByTestId('redo').click();
  await expect(introTab).toHaveText('Opening');
});

test('JSON export/import is byte-identical and invalid imports validate inline', async ({ page }) => {
  // H9: Import confirms before it replaces every Setlist.
  page.on('dialog', (dialog) => dialog.accept());
  await page.getByTestId('advanced-menu').locator('summary').click();
  const downloadPromise = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Export JSON' }).click();
  const download = await downloadPromise;
  const exportedPath = await download.path();
  const exported = await readFile(exportedPath, 'utf8');
  expect(exported).toBe(eventServer.history.state().serialized);

  await page.getByTestId('part-tab-add').click();
  await expect(page.getByTestId('part-tabs').locator('.editor-tab.part-tab')).toHaveCount(8);
  await page.getByTestId('import-file').setInputFiles(exportedPath);
  await expect(page.getByTestId('part-tabs').locator('.editor-tab.part-tab')).toHaveCount(7);
  expect(eventServer.history.state().serialized).toBe(exported);

  await page.getByTestId('import-file').setInputFiles({
    name: 'legacy.json',
    mimeType: 'application/json',
    buffer: Buffer.from(JSON.stringify({
      schemaVersion: 1,
      name: 'Legacy import',
      songs: [{
        id: 'legacy', name: 'Legacy', bpm: 120, timeSig: { num: 4, den: 4 },
        sources: [], assets: [],
        parts: [{ id: 'part', name: 'Part', bars: 4, actions: [] }],
        arrangement: ['part'], transition: { mode: 'wait' },
      }],
    })),
  });
  await expect(page.getByTestId('editor-notice')).toContainText('Migrated older JSON');
  expect(eventServer.history.snapshot().schemaVersion).toBe(2);
  const migrated = eventServer.history.state().serialized;

  const slotless = representativeFixedPoolShow();
  delete slotless.songs[0].assets[0].slot;
  delete slotless.songs[0].assets[0].preparedId;
  await page.getByTestId('import-file').setInputFiles({
    name: 'slotless-v2.json',
    mimeType: 'application/json',
    buffer: Buffer.from(JSON.stringify(slotless)),
  });
  await expect(page.getByTestId('editor-notice')).toHaveAttribute('data-tone', 'error');
  await expect(page.getByTestId('editor-notice')).toContainText('asset.slot_missing');
  expect(eventServer.history.state().serialized).toBe(migrated);

  await page.getByTestId('import-file').setInputFiles({
    name: 'invalid.json',
    mimeType: 'application/json',
    buffer: Buffer.from('{"schemaVersion":2,"name":"Invalid","songs":[]}'),
  });
  await expect(page.getByTestId('editor-notice')).toHaveAttribute('data-tone', 'error');
  await expect(page.getByTestId('editor-notice')).toContainText('invalid_plan');
  expect(eventServer.history.state().serialized).toBe(migrated);
});

test('fixed-pool editor exposes prepared routing, automatic capacity, and constrained capture blocks', async ({ page }) => {
  await expect(page.getByTestId('capture-metronome')).toHaveValue('firstRecord');
  await expect(page.locator('[data-testid^="source-bank-"]')).toHaveCount(12);
  await expect(page.locator('[data-testid^="source-assignment-"]')).toHaveCount(3);
  await expect(page.locator('[data-testid^="asset-assignment-"]')).toHaveCount(1);
  const preparedCard = page.getByTestId('source-bank-source-audio-1');
  await expect(preparedCard).not.toContainText('source-audio-1');
  await expect(preparedCard).toContainText('Needs an input');
  await page.getByLabel('source-audio-1 capture input', { exact: true }).selectOption('Ext. In');
  // V5: the channel is a select over Live's enumerated channels, not free text.
  await page.getByLabel('source-audio-1 capture subroute', { exact: true }).selectOption('1');
  await expect(page.getByTestId('source-bank-source-audio-1'))
    .toContainText('Ready');
  const bankEntry = page.getByTestId('source-label-source-audio-1');
  await bankEntry.fill('Clean guitar preset');
  await bankEntry.press('Tab');
  await expect.poll(() => eventServer.history.snapshot().rig.sourceBank[0].preparedState)
    .toBe('Clean guitar preset');
  expect(eventServer.history.snapshot().rig.sourceBank[0].trackAlias).toBe('ARR-S1-Audio');
  await page.getByTestId('capture-metronome').selectOption('always');
  await expect.poll(() => eventServer.history.snapshot().songs[0].captureMetronome).toBe('always');
  const guitarAssignment = page.getByTestId('source-assignment-Guitar');
  // KR walk counted this Song's Sources against the Rig's loop tracks; the maintainer
  // (2026-09-18) moved that count to one line under the section title.
  await expect(guitarAssignment.getByRole('listbox')).toHaveCount(0);
  await guitarAssignment.getByLabel('Guitar input').selectOption('source-audio-2');
  await expect.poll(() => eventServer.history.snapshot().songs[0].sources[0]).toMatchObject({
    sourceBankId: 'source-audio-2',
  });
  expect(eventServer.history.snapshot().songs[0].sources[0].laneIds).toBeUndefined();

  await page.getByTestId('part-tab-intro').click();
  // S3d: the palette offers a REC at the three lengths a capture takes.
  await expect(page.getByTestId('palette-loops').locator('.palette-chip[data-kind="recordLoop"]')).toHaveText([
    'REC 1 bar', 'REC 2 bars', 'REC 4 bars',
  ]);
  await addOpenPart(page);
  await dropChip(page, 'chip-recordLoop-2', 'source-Guitar', 1);
  await expect(page.locator('.action-block[data-kind="recordLoop"]')).toHaveCount(1);
  await expect.poll(() => partActions('new-part')[0]).toMatchObject({
    type: 'recordLoop', bar: 1, durationBars: 2, source: 'Guitar',
  });
  await openAdvanced(page);
  await page.getByTestId('undo').click();
  await expect(page.locator('.action-block[data-kind="recordLoop"]')).toHaveCount(0);
});

test('capture route controls expose safe Live choices, Custom stale values, and honest empty copy', async ({ page }) => {
  const midiRoute = page.getByLabel('source-midi-1 capture input', { exact: true });
  await expect(midiRoute).toHaveJSProperty('tagName', 'SELECT');
  await expect(midiRoute.locator('option')).toHaveText([
    'Choose…', 'All Ins', 'FromPush', 'Push2 Input — incompatible', 'Custom…',
  ]);
  await expect(midiRoute.locator('option', { hasText: 'Push2 Input' })).toBeDisabled();
  await expect(midiRoute.locator('option', { hasText: 'FromPush' })).toBeEnabled();

  await midiRoute.selectOption('__custom__');
  const custom = page.getByLabel('source-midi-1 capture input custom');
  await expect(custom).toBeVisible();
  await expect(custom).toHaveAttribute('placeholder', 'Type the exact Live route');
  await custom.fill('Offline Stage Port');
  await custom.press('Tab');
  await expect.poll(() => eventServer.history.snapshot().rig.sourceBank
    .find(({ id }) => id === 'source-midi-1').captureInputRouting).toBe('Offline Stage Port');
  await expect(page.getByLabel('source-midi-1 capture input', { exact: true }))
    .toHaveValue('__custom__');
  await expect(page.getByLabel('source-midi-1 capture input custom')).toHaveValue('Offline Stage Port');

  await eventServer.close();
  eventServer = await startFakeEventServer({ plan: createStarterShow() });
  await page.goto(eventServer.editorBootstrapUrl);
  const emptyRoute = page.getByLabel('source-audio-1 capture input', { exact: true });
  await expect(emptyRoute).toHaveValue('');
  await expect(emptyRoute.locator('option').first()).toHaveText('Choose…');
  await expect(page.getByTestId('source-bank-source-audio-1'))
    .toContainText('Needs an input');
});

// V5: the route was already a select over Live's enumerated routings; the
// channel beneath it stayed free text — "Type the exact Live input channel" —
// so the pair read as a broken dropdown. No new capability was needed: Live's
// channel list was already fetched, already crossed the bridge, and the editor
// threw it away.
test('the capture channel is a select over the channels Live enumerated', async ({ page }) => {
  const channel = page.getByLabel('source-audio-1 capture subroute', { exact: true });
  await expect(channel).toHaveJSProperty('tagName', 'SELECT');
  await expect(channel.locator('option')).toHaveText([
    'Any', '1', '2', 'Custom…',
  ]);

  // T6 (maintainer at the rig, 2026-09-10): a MIDI Source never asks Live for its
  // channels — a fixed vocabulary under Advanced assignment, no Custom….
  const midiChannel = page.getByLabel('source-midi-1 capture subroute', { exact: true });
  await expect(midiChannel.locator('option')).toHaveText([
    'Any', 'All Channels', ...Array.from({ length: 16 }, (_, index) => `Ch. ${index + 1}`),
  ]);
  // 2026-12-11 (layout B): the Channel column holds it; no disclosure.
  await expect(page.locator('[data-testid^="advanced-assignment-source-"]')).toHaveCount(0);
  await expect(page.getByTestId('source-bank-source-midi-1').getByLabel('source-midi-1 capture subroute', { exact: true })).toBeVisible();
});

// T6: at Ready an audio Source sits gated on No Input and Live lists no
// channels for it. That is "not known", not "your value is wrong".
test('an audio Source whose channel list comes back empty keeps its stored channel selected', async ({ page }) => {
  await eventServer.close();
  const plan = createStarterShow();
  Object.assign(plan.rig.sourceBank.find(({ id }) => id === 'source-audio-1'), {
    captureInputRouting: 'Ext. In', captureInputSubRouting: '1',
  });
  eventServer = await startFakeEventServer({
    plan,
    sourceReadings: { 'source-audio-1': { availableInputSubRoutings: [] } },
  });
  await page.goto(eventServer.editorBootstrapUrl);
  const channel = page.getByLabel('source-audio-1 capture subroute', { exact: true });
  await expect(channel).toHaveValue('1');
  await expect(channel.locator('option')).toHaveText(['Any', '1', 'Custom…']);
  await expect(page.getByLabel('source-audio-1 capture subroute custom')).toBeHidden();
});

// T6 (maintainer at the rig, 2026-09-10): one Source, three names — Bank `Piano`,
// Song Source `Bass`, loop `Piano a`. A Song Source shows its Bank entry's
// name until renamed on purpose, a new loop is that name plus Loop N (K7), and
// a Bank rename follows through.
test('a Song Source reads its Bank entry\'s name, a new loop follows it, and a Bank rename follows through', async ({ page }) => {
  await page.goto(eventServer.editorBootstrapUrl);
  await expect(page.getByTestId('editor-connection')).toHaveAttribute('data-connected', 'true');
  const bankName = page.getByTestId('source-label-source-audio-1');
  await bankName.fill('Piano');
  await bankName.press('Tab');
  const sourceName = page.getByLabel('Guitar name');
  await expect(sourceName).toHaveValue('Piano');
  await expect(sourceName).toHaveAttribute('data-name-origin', 'bank');

  await bankName.fill('Rhodes');
  await bankName.press('Tab');
  await expect(page.getByLabel('Guitar name')).toHaveValue('Rhodes');

  await page.getByLabel('Guitar name').fill('Low End');
  await page.getByLabel('Guitar name').blur();
  await expect(page.getByLabel('Low End name')).toHaveValue('Low End');
  await expect(page.getByLabel('Low End name')).toHaveAttribute('data-name-origin', 'renamed');
});

test('a blank capture channel stays legal and is never forced', async ({ page }) => {
  const channel = page.getByLabel('source-audio-1 capture subroute', { exact: true });
  await expect(channel).toHaveValue('');
  // Every readiness check guards on Boolean(captureInputSubRouting), so blank
  // must remain a first-class choice rather than an unfilled field: readiness
  // complains about the missing route, and says nothing about the channel.
  await expect(page.getByTestId('source-bank-source-audio-1').locator('.entity-meta'))
    .not.toContainText('channel');
  await channel.selectOption('1');
  await expect.poll(() => eventServer.history.snapshot().rig.sourceBank
    .find(({ id }) => id === 'source-audio-1').captureInputSubRouting).toBe('1');
  // Back to Any channel: the bank carries no channel at all. Unset and empty
  // are the same thing to every guard, so this accepts either.
  await channel.selectOption('');
  await expect.poll(() => eventServer.history.snapshot().rig.sourceBank
    .find(({ id }) => id === 'source-audio-1').captureInputSubRouting ?? '').toBe('');
});

// S2R walk fix 4: the runtime accepts the legacy `Input 1` for Live's `1`
// (inputSubRoutingMatches); the editor compared raw strings and showed the
// same stored value as Custom… with a free-text box beneath a populated list.
test('a legacy channel spelling the runtime accepts selects the matching Live channel, not Custom', async ({ page }) => {
  const channel = page.getByLabel('source-audio-1 capture subroute', { exact: true });
  await channel.selectOption('__custom__');
  const custom = page.getByLabel('source-audio-1 capture subroute custom');
  await custom.fill('Input 1');
  await custom.press('Tab');
  await expect.poll(() => eventServer.history.snapshot().rig.sourceBank
    .find(({ id }) => id === 'source-audio-1').captureInputSubRouting).toBe('Input 1');
  await expect(page.getByLabel('source-audio-1 capture subroute', { exact: true })).toHaveValue('1');
  await expect(page.getByLabel('source-audio-1 capture subroute custom')).toBeHidden();
});

test('a capture channel Live does not enumerate survives through Custom', async ({ page }) => {
  const channel = page.getByLabel('source-audio-1 capture subroute', { exact: true });
  await channel.selectOption('__custom__');
  const custom = page.getByLabel('source-audio-1 capture subroute custom');
  await expect(custom).toBeVisible();
  await custom.fill('17');
  await custom.press('Tab');
  await expect.poll(() => eventServer.history.snapshot().rig.sourceBank
    .find(({ id }) => id === 'source-audio-1').captureInputSubRouting).toBe('17');
  // And it comes back selected as Custom rather than silently reverting.
  await expect(page.getByLabel('source-audio-1 capture subroute', { exact: true }))
    .toHaveValue('__custom__');
  await expect(page.getByLabel('source-audio-1 capture subroute custom')).toHaveValue('17');
});

test('Song Sources are created lazily from actions and remain dependency-safe', async ({ page }) => {
  // Guitar and Guitar Voice 2 are two lanes on one rig track.
  await expect(page.getByLabel('Guitar Voice 2 input')).toHaveValue('source-audio-1');
  await page.getByTestId('source-label-source-audio-2').fill('Vocal');
  await page.getByTestId('source-label-source-audio-2').press('Tab');
  // S3d: a REC dropped on a lane the Song does not use yet creates the Song Source.
  await addOpenPart(page);
  await dropChip(page, 'chip-recordLoop-1', 'bank-source-audio-2', 1);
  await expect(page.getByTestId('source-assignment-Vocal')).toBeVisible();
  await expect(page.getByTestId('lane-source-Vocal')).toBeVisible();
  expect(eventServer.history.snapshot().songs[0].sources.find(({ alias }) => alias === 'Vocal').laneIds)
    .toBeUndefined();

  await page.getByLabel('Vocal name').fill('Lead Vox');
  await page.getByLabel('Vocal name').press('Tab');
  await expect(page.getByTestId('source-assignment-Lead Vox')).toBeVisible();
  await expect.poll(() => eventServer.history.snapshot().songs[0].sources
    .find(({ alias }) => alias === 'Lead Vox').loops).toEqual(['Take A']);

  // Maintainer, 2026-09-18: a second lane on the track is "<name> B", with no loops.
  await page.getByTestId('source-assignment-Lead Vox').getByRole('button', { name: 'Duplicate' }).click();
  await expect(page.getByTestId('source-assignment-Lead Vox B')).toBeVisible();
  await expect.poll(() => eventServer.history.snapshot().songs[0].sources
    .find(({ alias }) => alias === 'Lead Vox B').loops).toEqual([]);
  await page.getByTestId('source-assignment-Lead Vox B').getByRole('button', { name: 'Delete', exact: true }).click();
  await expect(page.getByTestId('source-assignment-Lead Vox B')).toHaveCount(0);

  page.once('dialog', async (dialog) => {
    expect(dialog.message()).toContain('Synth is used by Song actions');
    await dialog.accept();
  });
  await page.getByTestId('source-assignment-Synth').getByRole('button', { name: 'Delete', exact: true }).click();
  await expect(page.getByTestId('source-assignment-Synth')).toHaveCount(0);
  expect(eventServer.history.snapshot().songs[0].parts.flatMap(({ actions }) => actions)
    .some(({ source }) => source === 'Synth')).toBe(false);

  // Maintainer, 2026-09-18: the lane card lists no loops; a loop is retired with its REC.
});

test('discovered Assets refresh, adopt, and explicitly remap without clip deletion', async ({ page }) => {
  await expect(page.locator('[data-testid^="asset-lane-"]')).toHaveCount(8);
  await expect(page.locator('[data-testid^="asset-entry-"]')).toHaveCount(3);
  await expect(page.getByTestId('asset-entry-asset-audio-1:0')).toContainText('Ready as Drums');
  const refreshes = eventServer.assetRefreshes;
  await page.getByTestId('preflight').click();
  await expect.poll(() => eventServer.assetRefreshes).toBe(refreshes + 1);

  await addOpenPart(page);
  await placeAsset(page, 'asset-audio-1:1', 'asset-asset-audio-1', 1);
  await expect(page.getByTestId('asset-assignment-Drums Main')).toBeVisible();
  await expect.poll(() => eventServer.history.snapshot().songs[0].assets
    .find(({ alias }) => alias === 'Drums Main')).toMatchObject({
    laneId: 'asset-audio-1', slot: 1, preparedId: 'asset-audio-1:1', label: 'Drums Main',
  });

  const assignment = page.getByTestId('asset-assignment-Drums Main');
  await assignment.getByLabel('Drums Main remap target').selectOption('asset-audio-2:0');
  await assignment.getByRole('button', { name: 'Remap' }).click();
  await expect.poll(() => eventServer.history.snapshot().songs[0].assets
    .find(({ alias }) => alias === 'Drums Main')).toMatchObject({
    laneId: 'asset-audio-2', slot: 0, preparedId: 'asset-audio-2:0', label: 'Crash One Shot',
  });
  // A3: the remap says where it landed; one Song holds this Asset, so there is
  // no per-Song exception to offer.
  await expect(page.getByTestId('editor-notice')).toContainText('Drums Main remapped to Crash One Shot in 1 Song');
  await expect(assignment.getByText('This Song only')).toHaveCount(0);
  await expect(page.getByTestId('song-assets').getByRole('button', { name: /delete/iu }))
    .toHaveCount(0);
});

// A4 (maintainer, 2026-09-22): a clip dropped into an Asset slot is followed by
// every Song bound to it - automatically, and said.
test('an Asset the scan followed is announced once', async ({ page }) => {
  eventServer.setFollowedAssets([{
    preparedId: 'asset-audio-1:0', label: 'FeelTight Fill', fileIdentity: 'fixture:feeltight',
    assets: ['Drums'], was: ['Drums Intro'], songs: 4,
  }]);
  await page.reload();
  await expect(page.getByTestId('editor-notice')).toContainText('Drums now plays FeelTight Fill in 4 Songs');
});

// A2 (2026-09-22, at the rig): the slot's clip changed in Live and the picker
// opened on the newcomer, so Remap silently rebound the Song to another loop.
// It opens on the Asset's own clip, and when that is gone it asks.
test('the remap picker opens on the Asset\'s own clip, and asks when that clip is gone', async ({ page }) => {
  await addOpenPart(page);
  await placeAsset(page, 'asset-audio-1:1', 'asset-asset-audio-1', 1);
  const picker = () => page.getByTestId('asset-assignment-Drums Main')
    .getByLabel('Drums Main remap target');
  const remap = () => page.getByTestId('asset-assignment-Drums Main')
    .getByRole('button', { name: 'Remap' });
  await expect(picker()).toHaveValue('asset-audio-1:1');
  await expect(remap()).toBeEnabled();

  eventServer.replaceAssetEntry('asset-audio-1:1', {
    label: 'FeelTight Fill', fileIdentity: 'fixture:feeltight-fill',
  });
  await page.reload();
  await expect(picker()).toHaveValue('');
  await expect(picker().locator('option:checked')).toHaveText('Choose a clip…');
  await expect(remap()).toBeDisabled();
  await picker().selectOption('asset-audio-1:1');
  await expect(remap()).toBeEnabled();
});

test('every chip dropped on its lane creates the block the table says', async ({ page }) => {
  await addOpenPart(page, 8);
  const actions = () => partActions('new-part');
  const ofType = (type) => actions().filter((action) => action.type === type);

  await dropChip(page, 'chip-recordLoop-1', 'source-Guitar', 1);
  await expect.poll(() => ofType('recordLoop')).toHaveLength(1);
  const [record] = ofType('recordLoop');
  expect(record).toMatchObject({ bar: 1, durationBars: 1, source: 'Guitar' });
  const guitarLoops = eventServer.history.snapshot().songs[0].sources
    .find(({ alias }) => alias === 'Guitar').loops;
  expect(guitarLoops).toContain(record.loop);
  await expect(page.getByTestId('inspector')).toContainText(`Guitar · ${record.loop}`);

  // Maintainer, 2026-09-18: ⌘D duplicates one bar later; Delete removes; undo and
  // redo each move one step. The inspector has no buttons for these.
  await page.getByTestId(`action-${record.id}`).focus();
  await page.getByTestId(`action-${record.id}`).press('Meta+d');
  await expect(page.locator('.action-block[data-kind="recordLoop"]')).toHaveCount(2);
  await page.locator('.action-block[data-kind="recordLoop"]').last().press('Delete');
  await expect(page.locator('.action-block[data-kind="recordLoop"]')).toHaveCount(1);
  await openAdvanced(page);
  await page.getByTestId('undo').click();
  await expect(page.locator('.action-block[data-kind="recordLoop"]')).toHaveCount(2);
  await openAdvanced(page);
  await page.getByTestId('redo').click();
  await expect(page.locator('.action-block[data-kind="recordLoop"]')).toHaveCount(1);
  await page.getByTestId('advanced-menu').locator('summary').click();

  // PLAY runs to the Part end, a number; its loop is the one RECorded before it.
  await dropChip(page, 'chip-playLoop', 'source-Guitar', 3);
  await expect.poll(() => ofType('playLoop')[0]).toMatchObject({
    bar: 3, durationBars: 6, source: 'Guitar', loop: record.loop,
  });
  await dropChip(page, 'chip-monitorOn', 'monitor-Synth', 5);
  await expect.poll(() => ofType('monitorOn')[0]).toMatchObject({ bar: 5, durationBars: 4, source: 'Synth' });
  // An Asset chip is a launch; its ▾ makes it a one-shot, in one undo step.
  await dropChip(page, 'chip-asset-asset-audio-1:0', 'asset-asset-audio-1', 1);
  await expect.poll(() => ofType('launchClip')[0]).toMatchObject({ bar: 1, durationBars: 8 });
  const launch = ofType('launchClip')[0];
  await page.getByTestId(`menu-${launch.id}`).click();
  await page.getByTestId(`block-menu-kind-${launch.id}-triggerOneShot`).click();
  await expect.poll(() => ofType('triggerOneShot')[0]?.bar).toBe(1);
  expect(ofType('triggerOneShot')[0].durationBars).toBeUndefined();
  expect(ofType('launchClip')).toHaveLength(0);
  await dropChip(page, 'chip-asset-asset-audio-1:0', 'asset-asset-audio-1', 2);
  await expect.poll(() => ofType('launchClip')[0]).toMatchObject({ bar: 2, durationBars: 7 });
  await dropChip(page, 'chip-cue', 'cues', 1);
  await expect.poll(() => ofType('cue')[0]).toMatchObject({ bar: 1, text: 'New performer cue' });
  await dropChip(page, 'chip-setParam', 'group-master', 1);
  await expect.poll(() => ofType('setParam')[0]).toMatchObject({ bar: 1, target: 'Song Bus/volume', row: 0 });
  await dropChip(page, 'chip-rampParam-down', 'group-master', 3);
  await expect.poll(() => ofType('rampParam')[0]).toMatchObject({ bar: 3, durationBars: 6, from: 0.85, to: 0 });
  await expect(page.getByTestId('action-grid')).toContainText('Ramp ↓ · Song Bus volume');

  const types = new Set(actions().map(({ type }) => type));
  expect(types).toEqual(new Set([
    'recordLoop', 'playLoop', 'monitorOn', 'launchClip', 'triggerOneShot',
    'setParam', 'rampParam', 'cue',
  ]));
});

test('Part Editor groups musical lanes, blocks carry no In/Out badges, and automation collapses', async ({ page }) => {
  await page.getByTestId('part-tab-chorus').click();
  const laneOrder = await page.getByTestId('action-grid').locator('.lane-row').evaluateAll((rows) => (
    rows.map(({ dataset }) => dataset.laneId)
  ));
  // S3e: each Source's loop lane, then its group (Monitor and automation rows).
  // Compact workspace (maintainer, 2026-09-17): the Source tracks lead, under the
  // palette; the performer cues, capture click and Asset lanes close the list.
  expect(laneOrder.slice(0, 2)).toEqual(['source-Guitar', 'monitor-Guitar']);
  expect(laneOrder.slice(-3)).toEqual(['cues', 'capture-click', 'asset-asset-audio-1']);
  const groups = await page.getByTestId('action-grid').locator('.track-group').evaluateAll((nodes) => (
    nodes.map(({ dataset }) => dataset.groupKey)
  ));
  // E2: Master is one more group, and the last.
  expect(groups).toEqual(['Guitar', 'Guitar Voice 2', 'Synth', 'master']);
  // S3d: blocks are self-contained; the carry badges are gone.
  await expect(page.getByTestId('action-grid').locator('.carry-state')).toHaveCount(0);
  await expect(page.getByTestId('action-chorus-guitar-a'))
    .toHaveAttribute('aria-label', /Guitar · Guitar A, starts bar 1, 8 bars/u);
  await expect(page.getByTestId('action-chorus-guitar-a')).toHaveText(/^Guitar A▾?$/u);

  // A target no Source owns (authored before S3e) sits in Master, which E2
  // made a group of the same shape as a track's.
  await page.getByTestId('part-tab-final-chorus').click();
  await expect(page.getByTestId('group-master').locator('summary .group-toggle')).toHaveText('Master');
  await openMaster(page);
  await expect(page.getByTestId('lane-auto-master-0').getByTestId('action-final-filter-start')).toBeVisible();
  await expect(page.getByTestId('action-final-filter-ramp')).toBeVisible();
});

test('13-bar ruler labels boundaries and one-bar geometry spans exactly one cell', async ({ page }) => {
  await page.getByTestId('part-tab-add').click();
  await page.getByTestId('duration-new-part').fill('13');
  await page.getByTestId('duration-new-part').press('Tab');
  await expect(page.getByTestId('bar-ruler').locator('.bar-labels span')).toHaveText([
    '1', '2', '3', '4', '5', '6', '7', '8', '9', '10', '11', '12', '13', 'End',
  ]);
  await dropChip(page, 'chip-recordLoop-1', 'source-Guitar', 1);
  const block = page.locator('.action-block[data-kind="recordLoop"]');
  await expect(block).toHaveCount(1);
  const track = block.locator('xpath=..');
  const blockBox = await block.boundingBox();
  const trackBox = await track.boundingBox();
  expect(Math.abs(blockBox.x - trackBox.x)).toBeLessThan(2);
  expect(Math.abs(blockBox.width - trackBox.width / 13)).toBeLessThan(3);
  // Maintainer, 2026-09-18 (rig walk): a thin ruler is back above the lanes.
  await expect(page.getByTestId('bar-ruler')).toBeVisible();
  expect((await page.getByTestId('bar-ruler').boundingBox()).height).toBeLessThanOrEqual(16);
});

test('Option-drag copies horizontally with a fresh identity', async ({ page }) => {
  await page.getByTestId('part-tab-bridge').click();
  const original = page.getByTestId('action-bridge-cue');
  const blockBox = await original.boundingBox();
  const trackBox = await original.locator('xpath=..').boundingBox();
  await original.dispatchEvent('pointerdown', {
    button: 0, buttons: 1, pointerId: 7, pointerType: 'mouse', altKey: true,
    clientX: blockBox.x + blockBox.width / 2,
    clientY: blockBox.y + blockBox.height / 2,
  });
  await expect(original).toHaveAttribute('data-drag-mode', 'copy');
  // S3a: a captured pointer's events arrive at the block, not the window.
  await original.dispatchEvent('pointermove', {
    button: 0, buttons: 1, pointerId: 7, pointerType: 'mouse', altKey: true,
    clientX: blockBox.x + blockBox.width / 2 - trackBox.width / 4,
    clientY: blockBox.y + blockBox.height / 2,
  });
  await expect(original).toHaveAttribute('data-preview', 'bar 2');
  await original.dispatchEvent('pointerup', {
    button: 0, buttons: 0, pointerId: 7, pointerType: 'mouse', altKey: true,
    clientX: blockBox.x + blockBox.width / 2 - trackBox.width / 4,
    clientY: blockBox.y + blockBox.height / 2,
  });
  await expect(page.locator('.action-block[data-kind="cue"]')).toHaveCount(2);
  const actions = eventServer.history.snapshot().songs[0].parts.find(({ id }) => id === 'bridge').actions;
  expect(actions.find(({ id }) => id === 'bridge-cue').bar).toBe(3);
  expect(actions.find(({ id }) => id === 'bridge-cue-copy').bar).toBe(2);
});

test('invalid copy preview returns to origin and explains the conflict', async ({ page }) => {
  await page.getByTestId('part-tab-verse-2').click();
  const original = page.getByTestId('action-verse-2-guitar-b');
  const box = await original.boundingBox();
  const point = { clientX: box.x + box.width / 2, clientY: box.y + box.height / 2 };
  await original.dispatchEvent('pointerdown', {
    ...point, button: 0, buttons: 1, pointerId: 9, pointerType: 'mouse', altKey: true,
  });
  await original.dispatchEvent('pointerup', {
    ...point, button: 0, buttons: 0, pointerId: 9, pointerType: 'mouse', altKey: true,
  });
  await expect(page.locator('.action-block[data-kind="recordLoop"]')).toHaveCount(1);
  await expect(page.getByTestId('action-verse-2-guitar-b')).toHaveAttribute('data-bar', '1');
  await expect(page.getByTestId('editor-notice')).toHaveAttribute('data-tone', 'error');
  await expect(page.getByTestId('editor-notice')).toContainText('Drop is not valid');
});

// S3b: every block ends inside its Part; lengths run to the Part's end.
test('a Play block edge drag clamps at its Part end, and a shorter Part clips it', async ({ page }) => {
  await page.getByTestId('part-tab-final-chorus').click();
  const actionId = 'final-guitar-b';
  const lengthOf = () => partActions('final-chorus').find(({ id }) => id === actionId).durationBars;
  // S3d: the inspector has no length; the block's own edges set it.
  await page.getByTestId(`action-${actionId}`).click();
  await expect(page.getByTestId('inspector').locator('select[name="durationBars"]')).toHaveCount(0);
  await dragBlock(page, actionId, -12, { edge: 'end' });
  await expect.poll(lengthOf).toBe(4);
  await dragBlock(page, actionId, 30, { edge: 'end' });
  await expect.poll(lengthOf).toBe(16);
  await expect(page.getByTestId(`action-${actionId}`)).toHaveAttribute('data-duration', '16');

  await page.getByTestId('duration-final-chorus').fill('12');
  await page.getByTestId('duration-final-chorus').press('Tab');
  await expect.poll(lengthOf).toBe(12);
});

test('a Monitor block resizes by Shift+arrow and stops at its Part end', async ({ page }) => {
  await page.getByTestId('part-tab-bridge').click();
  const action = () => partActions('bridge').find(({ id }) => id === 'bridge-monitor');
  await page.getByTestId('action-bridge-monitor').click();
  await page.getByTestId('action-bridge-monitor').press('Shift+ArrowLeft');
  await expect.poll(() => action().durationBars).toBe(3);
  await expect(page.getByTestId('full-monitor-Guitar').locator('.margin-cell[data-monitored="true"]')).toHaveCount(3);
  await expect(page.getByTestId('action-bridge-monitor')).toBeFocused();
  await page.getByTestId('action-bridge-monitor').press('Shift+ArrowRight');
  await expect.poll(() => action().durationBars).toBe(4);
  // The editor has the answer before the next key is judged at the edge.
  await expect(page.getByTestId('action-bridge-monitor')).toHaveAttribute('data-duration', '4');
  const commands = [];
  page.on('request', (request) => {
    if (request.url().includes('/editor/command')) commands.push(request.postData());
  });
  await page.getByTestId('action-bridge-monitor').press('Shift+ArrowRight');
  await page.getByTestId('action-bridge-monitor').press('ArrowRight');
  expect(commands).toEqual([]);
  expect(action().durationBars).toBe(4);
});

test('the inspector keeps warning bars and cue text, not bar, length or quantization', async ({ page }) => {
  await page.getByTestId('part-tab-outro').click();
  await openMaster(page);
  await page.getByTestId('action-outro-fade').click();
  const inspector = page.getByTestId('inspector');
  await expect(inspector.locator('select[name="warningBars"]')).toBeVisible();
  // Maintainer, 2026-09-18: every scheduled action fires on the bar; the field is gone.
  await expect(inspector.locator('select[name="quantization"]')).toHaveCount(0);
  await expect(inspector.locator('[name="bar"], [name="durationBars"], [name="loop"]')).toHaveCount(0);
});

test('Part tabs and action blocks support focus-safe keyboard navigation and editing', async ({ page }) => {
  await page.getByTestId('part-tab-intro').focus();
  await page.getByTestId('part-tab-intro').press('ArrowRight');
  await expect(page.getByTestId('selected-part-name')).toContainText('Verse 1');

  // Double-click a tab renames it in place.
  await page.getByTestId('part-tab-chorus').dblclick();
  await page.locator('.inline-rename').fill('Chorus Set');
  await page.locator('.inline-rename').press('Enter');
  await expect(page.getByTestId('part-tab-chorus')).toHaveText('Chorus Set');

  // Meta+D on a focused tab duplicates it; Delete removes the duplicate.
  await page.getByTestId('part-tab-chorus').focus();
  await page.getByTestId('part-tab-chorus').press('Meta+d');
  await expect(page.getByTestId('part-tabs').locator('.editor-tab.part-tab')).toHaveCount(8);
  await page.getByTestId('part-tab-chorus-variation').focus();
  await page.getByTestId('part-tab-chorus-variation').press('Delete');
  await expect(page.getByTestId('part-tabs').locator('.editor-tab.part-tab')).toHaveCount(7);

  await page.getByTestId('part-tab-bridge').click();
  const cue = page.getByTestId('action-bridge-cue');
  await cue.click();
  const cueText = page.getByTestId('inspector').locator('input[name="text"]');
  await cueText.fill('AB');
  await cueText.press('Backspace');
  await expect(cueText).toHaveValue('A');
  await expect(page.locator('.action-block[data-kind="cue"]')).toHaveCount(1);
  // S3d: Up/Down walk the lanes; Left/Right move the block a bar.
  // Compact workspace (maintainer, 2026-09-17): the cue lane now closes the list,
  // below Master, so the walk is checked between the two Monitor lanes.
  await page.getByTestId('action-bridge-monitor').focus();
  await page.getByTestId('action-bridge-monitor').press('ArrowDown');
  await expect(page.getByTestId('inspector')).toContainText('Guitar Voice 2 · Monitor');
  await page.getByTestId('action-bridge-monitor-voice-2').press('ArrowUp');
  await expect(page.getByTestId('inspector')).toContainText('Guitar · Monitor');
  await expect(page.getByTestId('action-bridge-monitor')).toBeFocused();
  const cueBar = () => partActions('bridge').find(({ id }) => id === 'bridge-cue').bar;
  await page.getByTestId('action-bridge-cue').press('ArrowLeft');
  await expect.poll(cueBar).toBe(2);
  await expect(page.getByTestId('action-bridge-cue')).toBeFocused();
  await page.getByTestId('action-bridge-cue').press('ArrowRight');
  await expect.poll(cueBar).toBe(3);
  await page.getByTestId('action-bridge-cue').press('Meta+d');
  await expect(page.locator('.action-block[data-kind="cue"]')).toHaveCount(2);
  expect(partActions('bridge').find(({ id }) => id === 'bridge-cue-copy').bar).toBe(4);
  await page.getByTestId('action-bridge-cue-copy').press('Backspace');
  await expect(page.locator('.action-block[data-kind="cue"]')).toHaveCount(1);
  // Shift resizes the end; Alt+Shift the start, the end staying put.
  const monitor = () => partActions('bridge').find(({ id }) => id === 'bridge-monitor');
  await page.getByTestId('action-bridge-monitor').focus();
  await page.getByTestId('action-bridge-monitor').press('Shift+ArrowLeft');
  await expect.poll(() => monitor().durationBars).toBe(3);
  await page.getByTestId('action-bridge-monitor').press('Alt+Shift+ArrowRight');
  await expect.poll(() => monitor()).toMatchObject({ bar: 2, durationBars: 2 });
  await page.getByTestId('action-bridge-cue').press('Escape');
  await page.getByTestId('part-editor').focus();
  await page.getByTestId('part-editor').press('Escape');
  await expect(page.getByTestId('part-editor')).toBeVisible();
  await expect(page.getByTestId('inspector')).toContainText('Select an action block');
});

test('grouped lanes remain usable at a narrow desktop viewport', async ({ page }) => {
  await page.setViewportSize({ width: 900, height: 800 });
  await page.getByTestId('part-tab-chorus').click();
  await expect(page.getByTestId('lane-source-Guitar')).toBeVisible();
  await expect(page.getByTestId('lane-asset-asset-audio-1')).toBeVisible();
  const editorBox = await page.getByTestId('part-editor').boundingBox();
  expect(editorBox.width).toBeLessThanOrEqual(900);
});

test('Full Song Layout expands repeats, capture-once behavior, holds, and owning-Part navigation', async ({ page }) => {
  await expect(page.locator('.editor-content > section').last()).toHaveAttribute('data-testid', 'rig-editor');
  const canvas = page.getByTestId('full-song-canvas');
  await expect(canvas).toHaveAttribute('data-total-bars', '52');
  await expect(canvas).toHaveAttribute('data-holds', '1');
  await expect(page.locator('.full-song-part')).toHaveCount(7);
  await page.getByTestId('repeats-intro').fill('2');
  await page.getByTestId('repeats-intro').press('Tab');

  await expect(canvas).toHaveAttribute('data-total-bars', '56');
  await expect(canvas).toHaveAttribute('data-holds', '1');
  await expect(page.locator('.full-song-part')).toHaveCount(8);
  await expect(page.getByTestId('full-occurrence-intro-2')).toContainText('derived repeat · 1 capture skipped');
  await expect(page.getByTestId('full-action-intro-guitar-a')).toHaveCount(1);
  // S3e: the Full Song's lanes read as the Part editor's do.
  await page.getByTestId('part-tab-intro').click();
  const partLabel = await page.getByTestId('lane-source-Guitar').locator('.lane-label strong').textContent();
  // Part A: the label may now carry a readiness badge beside the name, so the
  // two surfaces are compared by the name they share, not by exact text.
  await expect(page.getByTestId('full-lane-source-Guitar').locator('.full-song-lane-label')).toContainText(partLabel);
  await expect(page.getByTestId('full-lane-asset-asset-audio-1')).toContainText('Drums Intro');

  // E1: Full Song is an inner TAB, so reaching it replaces the Part editor.
  await page.getByTestId('part-tab-full-song').click();
  await expect(page.getByTestId('part-editor')).toBeHidden();
  await page.getByTestId('full-occurrence-intro-2').click();
  await expect(page.getByTestId('part-tab-intro')).toHaveAttribute('aria-current', 'true');
  await page.getByTestId('full-occurrence-intro-2').dblclick();
  await expect(page.getByTestId('selected-part-name')).toContainText('Intro');
  await expect(page.getByTestId('full-song-layout')).toBeHidden();

  await page.getByTestId('part-tab-full-song').click();
  await page.getByTestId('full-action-chorus-drums').dblclick();
  await expect(page.getByTestId('selected-part-name')).toContainText('Chorus');
  await expect(page.getByTestId('inspector')).toContainText('Drums Intro');

  await page.getByTestId('part-tab-intro').dblclick();
  await page.locator('.inline-rename').fill('Opening');
  await page.locator('.inline-rename').press('Enter');
  await expect(page.locator('.full-song-part').filter({ hasText: 'Opening' })).toHaveCount(2);

  await page.getByTestId('part-tab-full-song').click();
  await page.getByTestId('full-song-zoom').fill('90');
  await expect(page.getByTestId('full-song-canvas')).toHaveAttribute('data-fit', 'false');
  await page.getByTestId('fit-full-song').click();
  await expect(page.getByTestId('full-song-canvas')).toHaveAttribute('data-fit', 'true');
});

// E1 (maintainer, 2026-09-15): "can we have the parts names as tabs along top for
// quick navigation?" — then, in the interview, two levels with Full Song as an
// inner tab, both strips pinned, and the Banks moved below the editor panel.
test('Part folder tabs navigate, and Full Song is an inner tab that replaces the panel', async ({ page }) => {
  await expect(page.getByTestId('song-tabs')).toHaveCount(0);
  await expect(page.getByTestId('part-tabs')).toBeVisible();
  await expect(page.getByTestId('part-tab-add')).toBeVisible();

  await page.getByTestId('part-tab-chorus').click();
  await expect(page.getByTestId('selected-part-name')).toContainText('Chorus');
  await expect(page.getByTestId('part-tab-chorus')).toHaveAttribute('data-selected', 'true');
  await expect(page.getByTestId('part-tab-intro')).toHaveAttribute('data-selected', 'false');

  await page.getByTestId('part-tab-full-song').click();
  await expect(page.getByTestId('full-song-layout')).toBeVisible();
  await expect(page.getByTestId('part-editor')).toBeHidden();
  // The Part is still the current one; the panel on screen is not its editor.
  await expect(page.getByTestId('part-tab-chorus')).toHaveAttribute('aria-current', 'true');
  await expect(page.getByTestId('part-tab-chorus')).toHaveAttribute('data-selected', 'false');

  await page.getByTestId('part-tab-intro').click();
  await expect(page.getByTestId('part-editor')).toBeVisible();
  await expect(page.getByTestId('full-song-layout')).toBeHidden();
  await expect(page.getByTestId('selected-part-name')).toContainText('Intro');

  // Arrow keys walk a strip, as a tablist owes.
  await page.getByTestId('part-tab-intro').press('ArrowRight');
  await expect(page.getByTestId('selected-part-name')).not.toContainText('Intro');
});

// EC3: the Part strip is folder tabs — "+" adds, drag reorders, the menu deletes.
test('Part folder tabs add with "+", reorder by drag, and delete from the menu', async ({ page }) => {
  const tabs = page.getByTestId('part-tabs').locator('.editor-tab.part-tab');
  const order = () => tabs.evaluateAll((els) => els.map((el) => el.getAttribute('data-testid')));
  const before = await order();

  await page.getByTestId('part-tab-add').click();
  await expect(page.getByTestId('part-tab-new-part')).toBeVisible();
  await expect(page.getByTestId('selected-part-name')).toContainText('New Part');
  await expect.poll(order).toEqual([...before, 'part-tab-new-part']);

  // Drag the new tab to the front of the strip.
  const added = await page.getByTestId('part-tab-new-part').boundingBox();
  const first = await tabs.first().boundingBox();
  await page.mouse.move(added.x + added.width / 2, added.y + added.height / 2);
  await page.mouse.down();
  await page.mouse.move(first.x + 3, first.y + first.height / 2, { steps: 8 });
  await page.mouse.up();
  await expect.poll(order).toEqual(['part-tab-new-part', ...before]);

  // Delete it from the right-click menu.
  await page.getByTestId('part-tab-new-part').click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Delete' }).click();
  await expect(page.getByTestId('part-tab-new-part')).toHaveCount(0);
});

test('the Setlist selects the Song and lands on that Song\'s first Part', async ({ page }) => {
  await page.getByTestId('new-song').click();
  const rows = page.getByTestId('set-songs').locator('.set-song');
  await expect(rows).toHaveCount(2);
  await expect(page.getByTestId('set-song-song-2')).toHaveAttribute('data-selected', 'true');

  // Away to the first Song by its row, out to Full Song, then back by the row.
  await rows.first().click();
  await expect(page.getByTestId('set-song-song-2')).toHaveAttribute('data-selected', 'false');
  await page.getByTestId('part-tab-full-song').click();
  await expect(page.getByTestId('full-song-layout')).toBeVisible();

  await page.getByTestId('set-song-song-2').click();
  await expect(page.getByTestId('set-song-song-2')).toHaveAttribute('data-selected', 'true');
  await expect(page.getByTestId('editor-song-name')).toHaveValue('Song 2');
  // Selecting a Song lands on that Song's first Part, not the panel it left.
  await expect(page.getByTestId('part-editor')).toBeVisible();
  await expect(page.getByTestId('full-song-layout')).toBeHidden();
  await expect(page.getByTestId('part-tabs').locator('.editor-tab.part-tab[data-selected="true"]')).toHaveCount(1);

  // Selecting the Song already open is still "show me this Song".
  await page.getByTestId('part-tab-full-song').click();
  await expect(page.getByTestId('full-song-layout')).toBeVisible();
  await page.getByTestId('set-song-song-2').click();
  await expect(page.getByTestId('part-editor')).toBeVisible();
});

test('two Parts sharing a name stay distinguishable in the strip', async ({ page }) => {
  await page.getByTestId('part-tab-intro').click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Duplicate' }).click();
  await page.getByTestId('part-tab-intro-variation').dblclick();
  await page.locator('.inline-rename').fill('Intro');
  await page.locator('.inline-rename').press('Enter');

  // Only ids are unique (core/model/commands.js refuses a duplicate id, never
  // a duplicate name), so colliding tabs take an ordinal and keep the real
  // name in the tooltip.
  await expect(page.getByTestId('part-tab-intro')).toHaveText('Intro (1)');
  await expect(page.getByTestId('part-tab-intro-variation')).toHaveText('Intro (2)');
  await expect(page.getByTestId('part-tab-intro')).toHaveAttribute('title', 'Intro');
  // A name nothing else shares is never suffixed.
  await expect(page.getByTestId('part-tab-chorus')).toHaveText('Chorus');
});

test('the Part editor sits above Song Sources, and the folder tabs stay pinned', async ({ page }) => {
  // EC4: Song scope + folder tabs + editor, then Full Song, then Song Sources
  // and the Banks below — the editor is first, Sources drop beneath it.
  const order = await page.locator('.editor-content > section, .editor-content > div.tab-strips')
    .evaluateAll((nodes) => nodes.map((node) => node.dataset.testid));
  expect(order).toEqual([
    'song-arranger', 'tab-strips', 'part-editor', 'full-song-layout', 'song-scope', 'rig-editor',
  ]);

  // EC5: the tabs pin below the header, so they stay reachable deep in the page.
  await page.getByTestId('rig-editor').scrollIntoViewIfNeeded();
  const viewport = page.viewportSize();
  const box = await page.getByTestId('part-tabs').boundingBox();
  expect(box.y).toBeGreaterThanOrEqual(0);
  expect(box.y + box.height).toBeLessThan(viewport.height / 2);
});

test('an empty Song becomes a complete mixed-source show without authoring JSON', async ({ page }) => {
  const empty = representativeFixedPoolShow();
  empty.name = 'UI Authored Show';
  Object.assign(empty.songs[0], {
    name: 'UI Authored Song', sources: [], assets: [], parts: [], arrangement: [],
  });
  await eventServer.close();
  eventServer = await startFakeEventServer({ plan: empty });
  await page.goto(eventServer.editorBootstrapUrl);
  await expect(page.getByTestId('editor-connection')).toHaveAttribute('data-connected', 'true');
  await expect(page.getByTestId('full-song-canvas')).toHaveAttribute('data-total-bars', '0');

  const preparedAudio = page.getByTestId('source-label-source-audio-1');
  await preparedAudio.fill('Guitar');
  await preparedAudio.press('Tab');
  const preparedMidi = page.getByTestId('source-label-source-midi-1');
  await preparedMidi.fill('Bass');
  await preparedMidi.press('Tab');

  const addPart = async (id, name, repeats = 1) => {
    await page.getByTestId('part-tab-add').click();
    await page.getByTestId(`part-tab-${id}`).dblclick();
    await page.locator('.inline-rename').fill(name);
    await page.locator('.inline-rename').press('Enter');
    await expect.poll(() => eventServer.history.snapshot().songs[0].parts
      .find((part) => part.id === id)?.name).toBe(name);
    await expect(page.getByTestId(`part-tab-${id}`)).toHaveText(name);
    if (repeats !== 1) {
      await page.getByTestId(`repeats-${id}`).fill(String(repeats));
      await page.getByTestId(`repeats-${id}`).press('Tab');
      await expect.poll(() => eventServer.history.snapshot().songs[0].arrangement
        .find((entry) => entry.partId === id)?.repeats).toBe(repeats);
    }
  };
  const open = (id) => page.getByTestId(`part-tab-${id}`).click();

  await addPart('new-part', 'Build');
  await open('new-part');
  // AB: an empty Song holds no Asset, so none is a chip; Browse arms one and
  // the dim lane that takes it is where it lands.
  await browseAsset(page, 'asset-audio-1:0', 'asset-asset-audio-1', 1);
  await expect(page.getByTestId('asset-assignment-Drums Intro')).toBeVisible();
  await dropChip(page, 'chip-recordLoop-1', 'bank-source-midi-1', 1);
  await expect(page.getByTestId('source-assignment-Bass')).toBeVisible();
  await dropChip(page, 'chip-recordLoop-1', 'bank-source-audio-1', 2);
  await expect(page.getByTestId('source-assignment-Guitar')).toBeVisible();
  await expect.poll(() => eventServer.history.snapshot().songs[0].sources.map(({ loops }) => loops))
    .toEqual([['Take A'], ['Take A']]);
  await page.getByTestId('source-assignment-Guitar').getByRole('button', { name: 'Duplicate' }).click();
  await page.getByLabel('Guitar B name').fill('Vocal');
  await page.getByLabel('Guitar B name').press('Tab');
  // Two lanes on Audio Source 1: both cards say so.
  await expect(page.getByTestId('source-assignment-Vocal').getByLabel('Vocal input')).toHaveValue('source-audio-1');

  // S3b: a Monitor block's end turns monitoring off; nothing is stopped by hand.
  await addPart('new-part-2', 'Open Space', 2);
  await open('new-part-2');
  await dropChip(page, 'chip-monitorOn', 'monitor-Vocal', 1);
  await dropChip(page, 'chip-cue', 'cues', 2);
  await expect.poll(() => eventServer.history.snapshot().songs[0].parts
    .find(({ id }) => id === 'new-part-2').actions.map(({ type }) => type)).toEqual(['monitorOn', 'cue']);

  await addPart('new-part-3', 'Return');
  await open('new-part-3');
  // The PLAY's loop is the one RECorded earlier in the arrangement.
  await dropChip(page, 'chip-playLoop', 'source-Bass', 1);
  await dropChip(page, 'chip-rampParam-down', 'group-master', 3);
  await expect.poll(() => eventServer.history.snapshot().songs[0].parts
    .find(({ id }) => id === 'new-part-3').actions).toMatchObject([
    { type: 'playLoop', loop: 'Take A', durationBars: 4 },
    { type: 'rampParam', target: 'Song Bus/volume', bar: 3, durationBars: 2, to: 0 },
  ]);

  await expect(page.getByTestId('validation')).toHaveAttribute('data-valid', 'true');
  await expect(page.getByTestId('full-song-canvas')).toHaveAttribute('data-total-bars', '16');
  await expect(page.locator('.full-song-part')).toHaveCount(4);
  await expect(page.getByTestId('full-occurrence-new-part-2-2')).toContainText('derived repeat');
  await expect(page.getByTestId('full-song-layout')).not.toContainText('ARR-L');
  const types = new Set(eventServer.history.snapshot().songs[0].parts
    .flatMap(({ actions }) => actions.map(({ type }) => type)));
  for (const type of [
    'launchClip', 'recordLoop', 'monitorOn', 'cue', 'playLoop', 'rampParam',
  ]) expect(types.has(type), type).toBe(true);

  await page.getByTestId('preflight').click();
  await expect(page.getByTestId('validation')).toContainText('Preflight passed');
  const canonical = eventServer.history.state().serialized;
  await openAdvanced(page);
  page.on('dialog', (dialog) => dialog.accept());
  await page.getByTestId('import-file').setInputFiles({
    name: 'ui-authored-show.json', mimeType: 'application/json', buffer: Buffer.from(canonical),
  });
  await expect.poll(() => eventServer.history.state().serialized).toBe(canonical);
  await expect(page.getByTestId('full-song-canvas')).toHaveAttribute('data-total-bars', '16');
});

test('Preflight runs preflight and reports it passed', async ({ page }) => {
  await page.getByTestId('preflight').click();
  await expect.poll(() => eventServer.preflightRuns).toBe(1);
  await expect(page.getByTestId('validation')).toContainText('Preflight passed');
});

// V4 (maintainer, 2026-09-07): Setlist -> Song -> Part -> Action. "Set" means an
// Ableton Live Set and nothing else, which is what made this window confusing:
// two meanings for one word, in one place. One concept, one word, everywhere it
// appears — label, confirmation, progress line and toast.
test('replacing everything names what it destroys, in one vocabulary', async ({ page }) => {
  await openAdvanced(page);
  const replace = page.getByTestId('new-show');
  await expect(replace).toHaveText(/Setlist/u);
  await expect(replace).not.toHaveText(/library/iu);

  const messages = [];
  page.on('dialog', async (dialog) => {
    messages.push(dialog.message());
    await dialog.dismiss();
  });
  await replace.click();
  await expect.poll(() => messages.length).toBe(1);
  // It replaces every Setlist in the device, not "the current Set".
  expect(messages[0]).toMatch(/every Setlist/u);
  expect(messages[0]).not.toMatch(/the current Set\b/u);
});

// H9 (finding 1). Choosing a file PUT /plan at once, replacing every Setlist
// and clearing Undo with no warning, while the New Set control beside it
// confirmed in full. Import confirms with the same scope wording; declining
// leaves the device untouched and the picker ready for another choice.
test('importing confirms with the same scope wording as replacing, and declining imports nothing', async ({ page }) => {
  await openAdvanced(page);
  const before = eventServer.history.state().serialized;
  await page.getByTestId('part-tab-add').click();
  await expect(page.getByTestId('part-tabs').locator('.editor-tab.part-tab')).toHaveCount(8);
  const edited = eventServer.history.state().serialized;
  expect(edited).not.toBe(before);

  const messages = [];
  let verdict = 'dismiss';
  page.on('dialog', async (dialog) => {
    messages.push(dialog.message());
    await (verdict === 'accept' ? dialog.accept() : dialog.dismiss());
  });
  const file = {
    name: 'replacement.json', mimeType: 'application/json', buffer: Buffer.from(before),
  };
  await page.getByTestId('import-file').setInputFiles(file);
  await expect.poll(() => messages.length).toBe(1);
  expect(messages[0]).toMatch(/every Setlist/u);
  expect(messages[0]).not.toMatch(/the current Set\b/u);
  await page.waitForTimeout(300);
  expect(eventServer.history.state().serialized).toBe(edited);
  await expect(page.getByTestId('part-tabs').locator('.editor-tab.part-tab')).toHaveCount(8);
  await expect(page.getByTestId('editor-notice')).not.toContainText(/Imported/u);

  // Declined once, the same file can be chosen again, and accepting imports it.
  verdict = 'accept';
  await openAdvanced(page);
  await page.getByTestId('import-file').setInputFiles(file);
  await expect.poll(() => messages.length).toBe(2);
  await expect(page.getByTestId('part-tabs').locator('.editor-tab.part-tab')).toHaveCount(7);
  expect(eventServer.history.state().serialized).toBe(before);
  await expect(page.getByTestId('editor-notice')).toContainText('Imported the Set JSON');
});

// E2 (maintainer, 2026-09-15, with screenshots): six copy and chrome fixes in one pass.
test('E2: the Source Bank card carries a name, a tag and a status, and nothing else', async ({ page }) => {
  // (a) the maintainer's call: the Rack chain list and the variation list go entirely.
  // The tag already says the count, so the names added length, not an answer.
  await expect(page.getByTestId('source-bank-source-midi-1-chains')).toHaveCount(0);
  await expect(page.getByTestId('source-bank-source-midi-1-variations')).toHaveCount(0);
  // 2026-12-11: the row's chip says MIDI; a tag appears only for a Rack.
  await expect(page.getByTestId('source-sound-source-midi-1')).toBeVisible();
  await expect(page.getByTestId('source-tag-source-midi-1')).toHaveCount(0);
  // (a) An unused entry is simply unused; it no longer instructs.
  await expect(page.getByTestId('source-bank-source-audio-2')).not.toContainText('prepare an input');
  // (b) The name field says what it is.
  const label = page.getByTestId('source-label-source-audio-2');
  await expect(label).toHaveAttribute('placeholder', 'Name');
  await expect(label).toHaveAttribute('aria-label', 'Audio 2 name');
  await expect(label).not.toHaveAttribute('aria-label', /prepared sound/u);
});

test('E2: the Asset Bank loses its counter line, and an empty lane reads as empty', async ({ page }) => {
  // (c) the maintainer: "gibberish" — status, an internal generation counter and a
  // deletion promise, over every lane.
  await expect(page.getByTestId('asset-status')).toHaveCount(0);
  await expect(page.getByTestId('asset-bank')).not.toContainText('generation');
  await expect(page.getByTestId('asset-bank')).not.toContainText('never deleted');
  // (d) Eight lanes repeating one sentence become eight empty lanes.
  await expect(page.getByTestId('asset-bank')).not.toContainText('No clip discovered');
  await expect(page.getByTestId('asset-bank').getByText('—').first()).toBeVisible();
});

// E6 (maintainer at the rig, 2026-09-15): naming an Audio Source card nothing used
// refused Start with a red banner. Naming it was the whole offence.
test('E6: a Source nothing declared reports what it carries instead of blocking', async ({ page }) => {
  await eventServer.close();
  eventServer = await startFakeEventServer({
    sourceReadings: {
      'source-audio-2': {
        status: 'empty',
        captureInputRouting: undefined,
        advisory: 'Named, but no Song uses it and it has no saved capture input, so Start does not check it.',
      },
    },
  });
  await page.goto(eventServer.editorBootstrapUrl);
  await expect(page.getByTestId('editor-connection')).toHaveAttribute('data-connected', 'true');

  const card = page.getByTestId('source-bank-source-audio-2');
  await expect(card).toContainText('no Song uses it');
  // It says what it is, not what to go and do, and it is not a fault.
  await expect(card.locator('[data-advisory="true"]')).toHaveCount(1);
  await expect(card).not.toContainText('has no input to record from');
});

test('E2: the Banks say what the rig has, and the Song sections say what this Song uses', async ({ page }) => {
  // (e) the maintainer chose this pair from three: the BANK is the rig, a SONG Source
  // is this Song's use of one. E1 moved them apart; this says why.
});

test('E2: Master collapses like a track and remembers it', async ({ page }) => {
  // (f) Master was a plain heading with four rows always open beneath it.
  await page.getByTestId('part-tab-chorus').click();
  const master = page.getByTestId('group-master');
  await expect(master).toHaveAttribute('data-group-key', 'master');
  await expect(page.getByTestId('lane-auto-master-0')).toBeHidden();
  await openMaster(page);
  await expect(page.getByTestId('lane-auto-master-0')).toBeVisible();
  // Remembered the same way a track's group is.
  await page.reload();
  await page.getByTestId('part-tab-chorus').click();
  await expect(page.getByTestId('lane-auto-master-0')).toBeVisible();
});

test('Song Lane Assignments shows every rig track: a card per lane used, a dimmed + for the rest', async ({ page }) => {
  const sources = page.getByTestId('source-assignments');
  await expect(sources).toBeVisible();
  // Maintainer, 2026-09-18: ten rig tracks, twelve since 2026-09-19; three lanes on
  // two of them (Guitar and Guitar Voice 2 share Audio 1), so ten tracks are
  // unused.
  await expect(sources.locator('.entity-card')).toHaveCount(13);
  await expect(sources.locator('.entity-card[data-unused="true"]')).toHaveCount(10);
});

test('performer cues and derived capture click use independent rows', async ({ page }) => {
  const plan = representativeFixedPoolShow();
  const part = plan.songs[0].parts[0];
  part.actions.push({ id: 'performer-cue', type: 'cue', bar: 1, text: 'Ready' });
  await eventServer.close();
  eventServer = await startFakeEventServer({ plan });
  await page.goto(eventServer.editorBootstrapUrl);

  await page.getByTestId(`part-tab-${part.id}`).click();
  await expect(page.getByTestId('lane-cues')).toContainText('Performer cues');
  await expect(page.getByTestId('lane-capture-click')).toContainText('Capture click');
  await expect(page.getByTestId('lane-cues').getByTestId('action-performer-cue')).toBeVisible();
  await expect(page.getByTestId('lane-capture-click').locator('[data-kind="captureClick"]')).toBeVisible();
  const cueBox = await page.getByTestId('lane-cues').getByTestId('action-performer-cue').boundingBox();
  const clickBox = await page.getByTestId('lane-capture-click').locator('[data-kind="captureClick"]').boundingBox();
  expect(cueBox.y + cueBox.height).toBeLessThanOrEqual(clickBox.y);
  await expect(page.getByTestId('full-lane-cues')).toContainText('Performer cues');
  await expect(page.getByTestId('full-lane-capture-click')).toContainText('Capture click');
});

// Maintainer, 2026-09-18: the five capture-click modes and the CLICK chip, which
// forces the click on wherever it sits on the Capture click lane.
test('the CLICK chip lands on the Capture click lane and the mode select carries the five modes', async ({ page }) => {
  await addOpenPart(page, 8);
  const actions = () => partActions('new-part');
  const ofType = (type) => actions().filter((action) => action.type === type);
  await expect(page.getByTestId('capture-metronome').locator('option')).toHaveText([
    'Lead-in only', 'Lead-in + first record', 'Lead-in + all records', 'Always', 'Off',
  ]);
  // The default for a Song that names no mode.
  await expect(page.getByTestId('capture-metronome')).toHaveValue('firstRecord');
  const lane = page.getByTestId('lane-capture-click');
  // The derived windows follow the mode: none for Off, the whole Part for Always.
  await expect(lane.locator('[data-kind="captureClick"]')).toHaveCount(0);
  await page.getByTestId('capture-metronome').selectOption('always');
  await expect(lane.locator('[data-kind="captureClick"]')).toHaveAttribute('data-duration', '8');
  await page.getByTestId('capture-metronome').selectOption('off');
  await expect(lane.locator('[data-kind="captureClick"]')).toHaveCount(0);

  await dropChip(page, 'chip-metronome', 'capture-click', 3);
  await expect.poll(() => ofType('metronome')[0]).toMatchObject({ bar: 3, durationBars: 6, warningBars: 0 });
  const click = ofType('metronome')[0];
  const block = lane.getByTestId(`action-${click.id}`);
  await expect(block).toHaveAttribute('data-kind', 'metronome');
  await expect(block).toContainText('Click');
  // The inspector: the title and its warning bars, nothing else.
  await expect(page.getByTestId('inspector')).toContainText('Click');
  await expect(page.getByTestId('inspector').locator('select, input')).toHaveCount(1);
  // Resized and deleted like any block.
  await dragBlock(page, click.id, -2, { edge: 'end' });
  await expect.poll(() => ofType('metronome')[0].durationBars).toBe(4);
  await page.getByTestId(`action-${click.id}`).press('Delete');
  await expect.poll(() => ofType('metronome')).toHaveLength(0);
});

test('status banner is neutral before preflight, green only after it passes', async ({ page }) => {
  const banner = page.getByTestId('validation');
  await expect(banner).toHaveAttribute('data-tone', 'pending');
  await openAdvanced(page);
  await page.getByTestId('preflight').click();
  await expect(banner).toHaveAttribute('data-tone', 'ready');
  await expect(banner).toHaveAttribute('data-valid', 'true');
});

test('a failed preflight turns the banner red and names the offending target', async ({ page }) => {
  await eventServer.close();
  eventServer = await startFakeEventServer({
    preflightFailure: {
      code: 'preflight.song',
      message: 'prepared song bank failed preflight',
      details: {
        songId: 'song-1',
        track: 'ARR-L1-Audio',
        slot: 8,
        setupMetrics: {
          activationMs: 1_200,
          phases: { sourceRefresh: 200, assetRefresh: 300, provision: 500 },
        },
      },
    },
  });
  await page.goto(eventServer.editorBootstrapUrl);
  await expect(page.getByTestId('editor-connection')).toHaveAttribute('data-connected', 'true');
  await openAdvanced(page);
  await page.getByTestId('preflight').click();
  const banner = page.getByTestId('validation');
  await expect(banner).toHaveAttribute('data-tone', 'failed');
  await expect(banner).toContainText('ARR-L1-Audio');
  await expect(banner).toContainText('8');
  // S3R walk: a refusal's notice carries no timings; they are for a pass.
  await expect(page.getByTestId('editor-notice')).toContainText('prepared song bank failed preflight');
  await expect(page.getByTestId('editor-notice')).not.toContainText('s total');
  await expect(banner).not.toContainText('Activation');
  await expect(page.getByTestId('preflight')).toBeEnabled();
});

test('validation findings name and open an off-screen Song, Part, and Action', async ({ page }) => {
  const show = representativeFixedPoolShow();
  const opener = structuredClone(show.songs[0]);
  opener.id = 'opener';
  opener.name = 'Opening Song';
  const finale = structuredClone(show.songs[0]);
  finale.id = 'finale';
  finale.name = 'Off-screen Finale';
  finale.parts[0].actions.unshift({
    id: 'early-guitar', type: 'playLoop', bar: 1, durationBars: 1,
    source: 'Guitar', loop: 'Guitar A',
  });
  await eventServer.close();
  eventServer = await startFakeEventServer({
    plan: {
      schemaVersion: 3,
      rig: show.rig,
      warningBars: show.warningBars,
      songs: [finale, opener],
      sets: [{ id: 'set-1', name: 'Reordered Set', songIds: ['opener', 'finale'] }],
      activeSetId: 'set-1',
    },
  });
  await page.goto(eventServer.editorBootstrapUrl);
  await expect(page.getByTestId('editor-song-name')).toHaveValue('Opening Song');
  const finding = page.getByTestId('validation-finding-loop.play_before_record-early-guitar');
  await expect(finding).toContainText('Off-screen Finale');
  await expect(finding).toContainText('Build');
  await finding.click();
  await expect(page.getByTestId('editor-song-name')).toHaveValue('Off-screen Finale');
  await expect(page.getByTestId('selected-part-name')).toContainText('Build');
  await expect(page.getByTestId('action-early-guitar')).toHaveAttribute('data-selected', 'true');
  await expect(page.getByTestId('action-early-guitar')).toBeFocused();
});

test('prepared-source preflight evidence renders as friendly records', async ({ page }) => {
  await eventServer.close();
  eventServer = await startFakeEventServer({
    preflightFailure: {
      code: 'preflight.song',
      message: 'prepared song bank failed preflight',
      details: {
        songId: 'twelve-bars',
        issues: [{
          code: 'source.needs_instrument',
          message: 'prepared MIDI Source needs an instrument',
          details: {
            trackAlias: 'ARR-S1-MIDI',
            id: 'source-midi-1',
            status: 'needs_instrument',
          },
        }],
      },
    },
  });
  await page.goto(eventServer.editorBootstrapUrl);
  await openAdvanced(page);
  await page.getByTestId('preflight').click();
  // S3R walk: the refusal's one line names the Source in words; no ids or
  // status codes, and no second record repeating it.
  // A7: a card per problem, named by the problem's own code.
  const finding = page.getByTestId('preflight-finding-source.needs_instrument');
  await expect(finding).toContainText('Synth needs an instrument · load one on its track in Live');
  await expect(finding).not.toContainText('source-midi-1');
  await expect(page.getByTestId('validation')).not.toContainText('[object Object]');
});

test('a Cue chip dropped on the Performer cues lane adds a cue', async ({ page }) => {
  await page.getByTestId('part-tab-intro').click();
  await expect(page.getByTestId('lane-cues')).toContainText('Performer cues');
  await dropChip(page, 'chip-cue', 'cues', 2);
  await expect.poll(() => partActions('intro').at(-1)).toMatchObject({
    type: 'cue', bar: 2, text: 'New performer cue',
  });
  await page.getByTestId('inspector').locator('input[name="text"]').fill('Hands up');
  await page.getByTestId('inspector').locator('input[name="text"]').press('Tab');
  await expect.poll(() => partActions('intro').at(-1).text).toBe('Hands up');
});

test('runtime operations show phase progress immediately and suppress duplicate Preflight', async ({ page }) => {
  await eventServer.close();
  eventServer = await startFakeEventServer({ preflightDelayMs: 300 });
  await page.goto(eventServer.editorBootstrapUrl);
  await expect(page.getByTestId('editor-connection')).toHaveAttribute('data-connected', 'true');
  await expect.poll(() => eventServer.assetRefreshes).toBeGreaterThanOrEqual(1);
  const refreshesBefore = eventServer.assetRefreshes;

  await page.getByTestId('preflight').evaluate((button) => {
    button.click();
    button.click();
  });
  await expect(page.getByTestId('editor-notice')).toContainText(/Preparing|Scanning|Provisioning/iu);
  await expect(page.getByTestId('preflight')).toBeDisabled();
  await expect(page.getByTestId('perform')).toBeDisabled();
  await expect.poll(() => eventServer.preflightRuns).toBe(1);
  // Maintainer, 2026-09-20: one press is one bank refresh, not two — the second
  // click lands on a button the runtime operation has already disabled.
  expect(eventServer.assetRefreshes).toBe(refreshesBefore + 1);
  await expect(page.getByTestId('validation')).toContainText('Preflight passed');
  await expect(page.getByTestId('editor-notice')).toContainText('0.3s total');
  await expect(page.getByTestId('preflight')).toBeEnabled();
});

// CY2 (2026-09-22, Techno set journal): the 60 s bank refresh ran 26 times
// while a performance was Running and one automation-target read froze the
// transport tick for 4,359 ms. The timer says `timer` so the runtime can defer
// it; a deferred reply keeps the banks the editor has and says nothing. A
// performer's Preflight says `performer` and is never deferred.
test('the 60 s bank refresh says timer and a deferred reply leaves the banks and the notice alone', async ({ page }) => {
  await eventServer.close();
  eventServer = await startFakeEventServer({ deferTimerRefreshes: true });
  await page.clock.install();
  await page.goto(eventServer.editorBootstrapUrl);
  await expect(page.getByTestId('editor-connection')).toHaveAttribute('data-connected', 'true');
  await expect(page.getByTestId('validation')).toHaveAttribute('data-valid', 'true');
  await expect.poll(() => eventServer.bankRefreshReasons.length).toBeGreaterThanOrEqual(1);
  // Opening the page is not a performer asking either.
  expect([...new Set(eventServer.bankRefreshReasons)]).toEqual(['timer']);
  const notice = page.getByTestId('editor-notice');
  await expect(notice).toBeHidden();

  const before = eventServer.bankRefreshReasons.length;
  let stateReads = 0;
  eventServer.onEditorStateRequest = () => { stateReads += 1; };
  await page.clock.runFor(60_000);
  await expect.poll(() => eventServer.bankRefreshReasons.length).toBe(before + 1);
  expect(eventServer.bankRefreshReasons.at(-1)).toBe('timer');
  await page.waitForTimeout(200);
  expect(stateReads, 'a deferred refresh reloads nothing').toBe(0);
  expect(eventServer.assetRefreshes).toBe(0);
  await expect(notice).toBeHidden();

  await page.getByTestId('preflight').click();
  await expect.poll(() => eventServer.preflightRuns).toBe(1);
  expect(eventServer.bankRefreshReasons.at(-1)).toBe('performer');
  expect(eventServer.assetRefreshes).toBe(1);
});

test('an editor page reload keeps the session alive', async ({ page }) => {
  await page.reload();
  await expect(page.getByTestId('editor-connection')).toHaveAttribute('data-connected', 'true');
});

test('the prominent Perform button hands off to the performer HUD without starting', async ({ page }) => {
  await page.getByTestId('perform').click();
  await expect(page.getByTestId('hud')).toBeVisible();
  await expect(page.getByTestId('connection')).toHaveAttribute('data-connected', 'true');
  expect(eventServer.performanceActions).toEqual([]);
});

// Maintainer, 2026-09-20: the header is Perform · Undo · Redo · Preflight ·
// Advanced. "New Setlist" is gone from it — the Setlist rail's "+" builds a
// Set — and Check Rig and Refresh banks are one button, Preflight. The set is
// built from the left column; the editor has no performance control.
test('the header is Perform, Undo, Redo, Preflight, Advanced and holds no performance control', async ({ page }) => {
  const header = page.getByTestId('header-actions');
  await expect(header.locator('> button')).toHaveText(['Perform', 'Undo', 'Redo', 'Preflight']);
  await expect(header.locator('> details > summary')).toHaveText('Advanced');
  await expect(page.locator('[data-testid^="transport-"]')).toHaveCount(0);
  await expect(page.locator('[data-action="start-performance"]')).toHaveCount(0);
  // The side panel's "+" is the only New Setlist there is.
  await expect(header.locator('[data-action="new-set"]')).toHaveCount(0);
  await expect(page.locator('[data-testid="refresh-assets"]')).toHaveCount(0);
  await openAdvanced(page);
  await expect(page.getByTestId('advanced-menu')).not.toContainText('Undo');
  await expect(page.getByTestId('advanced-menu')).not.toContainText('Check Rig');
  await expect(page.getByTestId('advanced-menu')).not.toContainText('Refresh banks');
  // V4: Clear Recorded Loops is folded into Reset. It was the Idle-only
  // per-Song resetSong, which V2's Restart Song supersedes for the case a
  // performer actually meets.
  await expect(page.getByTestId('advanced-menu')).not.toContainText('Clear Recorded Loops');
  await expect(page.getByTestId('reset-song')).toHaveCount(0);
  await expect(page.getByTestId('advanced-menu')).toContainText('Export JSON');
  await expect(page.getByTestId('advanced-menu')).toContainText('Clear takes');
});

test('the set list builds the set: select, add, duplicate, move, remove, undo', async ({ page }) => {
  const rows = page.getByTestId('set-songs').locator('.set-song');
  await expect(rows).toHaveCount(1);
  await expect(page.getByTestId('set-selector').locator('option')).toHaveCount(1);
  const title = page.getByTestId('editor-song-name');

  await page.getByTestId('new-song').click();
  await expect(rows).toHaveCount(2);
  await expect(title).toHaveValue('Song 2');
  await rows.first().locator('.set-song-name').click();
  await expect(title).not.toHaveValue('Song 2');
  const firstName = await title.inputValue();

  // EC2: duplicate via the right-click menu.
  await rows.first().click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Duplicate' }).click();
  await expect(rows).toHaveCount(3);
  await expect(rows.nth(1)).toContainText(`${firstName} Copy`);
  await expect(rows.nth(1)).toContainText(/Wait|Auto/u);
  await expect.poll(() => eventServer.history.snapshot().songs.length).toBe(3);

  // EC2: move the copy down one with the keyboard (Alt+↓).
  await rows.nth(1).focus();
  await page.keyboard.press('Alt+ArrowDown');
  await expect(rows.nth(2)).toContainText(`${firstName} Copy`);
  await expect.poll(() => eventServer.history.snapshot().songs[2].name).toBe(`${firstName} Copy`);

  // EC2: delete via the right-click menu, confirming the library-removal dialog.
  page.once('dialog', (dialog) => dialog.accept());
  await rows.nth(2).click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Delete' }).click();
  await expect(rows).toHaveCount(2);
  await expect.poll(() => eventServer.history.library().songs.length).toBe(2);

  await openAdvanced(page);
  await page.getByTestId('undo').click();
  await expect(rows).toHaveCount(3);
  await expect.poll(() => eventServer.history.library().songs.length).toBe(3);
});

// EC2: the row itself is the drag handle — dragging one past another reorders
// the Set (Alt-drag would duplicate instead).
test('a Setlist row reorders by dragging it past another', async ({ page }) => {
  const rows = page.getByTestId('set-songs').locator('.set-song');
  const order = () => rows.evaluateAll((els) => els.map((el) => el.querySelector('.set-song-name').textContent));
  await page.getByTestId('new-song').click();
  await expect(rows).toHaveCount(2);
  const before = await order();

  const first = await rows.nth(0).boundingBox();
  const second = await rows.nth(1).boundingBox();
  await page.mouse.move(first.x + 24, first.y + first.height / 2);
  await page.mouse.down();
  await page.mouse.move(first.x + 24, second.y + second.height * 0.8, { steps: 8 });
  await page.mouse.up();

  await expect.poll(order).toEqual([before[1], before[0]]);
});

// KR walk (maintainer, 2026-09-15): with every library Song already in the Setlist,
// "Add song…" was an empty dropdown beside a dead Add button — it reads as a
// broken control, not a finished Setlist.
test('"Add song…" is hidden when every library Song is in the Setlist', async ({ page }) => {
  // Maintainer, 2026-09-18: the "All Songs are in this Setlist" line is gone too;
  // the row simply is not there.
  await expect(page.getByTestId('add-library-song-row')).toBeHidden();
  await expect(page.getByTestId('add-library-song')).toBeHidden();

  // A second Setlist leaves the first Setlist's Song available to this one.
  await page.getByTestId('new-set').click();
  await expect(page.getByTestId('add-library-song-row')).toBeVisible();
  await expect(page.getByTestId('library-songs').locator('option')).toHaveCount(1);
  await page.getByTestId('add-library-song').click();
  await expect(page.getByTestId('add-library-song-row')).toBeHidden();
});

test('switching sets swaps the list, and songs are shared between sets', async ({ page }) => {
  const rows = page.getByTestId('set-songs').locator('.set-song');
  const firstSetName = await page.getByTestId('show-name').inputValue();
  await page.getByTestId('new-set').click();
  await expect(page.getByTestId('set-selector').locator('option')).toHaveCount(2);
  await expect(page.getByTestId('show-name')).toHaveValue('Set 2');
  await expect(rows).toHaveCount(1);
  await expect(page.getByTestId('editor-song-name')).toHaveValue('Song 1');

  // Pull a song from the library into the new set.
  await page.getByTestId('library-songs').selectOption({ index: 0 });
  await page.getByTestId('add-library-song').click();
  await expect(rows).toHaveCount(2);
  await expect.poll(() => eventServer.history.state().setList.sets[1].songs.length).toBe(2);

  await page.getByTestId('rename-set').click();
  await page.getByTestId('show-name').fill('Saturday');
  await page.getByTestId('show-name').press('Tab');
  await expect.poll(() => eventServer.history.state().setList.sets[1].name).toBe('Saturday');

  await page.getByTestId('set-selector').selectOption('set-1');
  await expect(page.getByTestId('show-name')).toHaveValue(firstSetName);
  await expect(rows).toHaveCount(1);
  await expect.poll(() => eventServer.history.state().setList.activeSetId).toBe('set-1');

  page.once('dialog', (dialog) => dialog.accept());
  await page.getByTestId('set-selector').selectOption('set-2');
  await page.getByTestId('delete-set').click();
  await expect(page.getByTestId('set-selector').locator('option')).toHaveCount(1);
  await expect.poll(() => eventServer.history.library().songs.length).toBe(1);
});

// P6: on 2026-09-05 a source_preflight_stale failure rendered three identical
// "preflight · Preflight finding" bullets, because the panel drew each issue as
// `code · message` and these issues carry trackAlias and status instead. The
// cause was an Ableton audio setting, but the panel gave no way to tell a Live
// settings problem from a device problem — and the same hunt happened three
// times in one session.
test('a Source readiness failure names each track and its reason', async ({ page }) => {
  await eventServer.close();
  eventServer = await startFakeEventServer({
    preflightFailure: {
      code: 'source_preflight_stale',
      message: 'Prepared Sources are missing required input, instrument, or compatible track state',
      details: {
        generation: 44,
        issues: [
          {
            id: 'source-midi-3',
            trackAlias: 'ARR-S3-MIDI',
            type: 'midi',
            status: 'needs_instrument',
            deviceCount: 0,
          },
          {
            id: 'source-audio-1',
            trackAlias: 'ARR-S1-Audio',
            type: 'audio',
            status: 'input_unavailable',
            captureInputRouting: 'Ext. In',
            captureInputSubRouting: '1',
          },
        ],
      },
    },
  });
  await page.goto(eventServer.editorBootstrapUrl);
  await expect(page.getByTestId('editor-connection')).toHaveAttribute('data-connected', 'true');
  await openAdvanced(page);
  await page.getByTestId('preflight').click();

  const banner = page.getByTestId('validation');
  await expect(banner).toHaveAttribute('data-tone', 'failed');
  // S3R walk: each named by its Source (a Song Source's name, else the Bank's).
  await expect(banner).toContainText('MIDI Source 3 needs an instrument · load one on its track in Live');
  await expect(banner).toContainText('Guitar\'s input Ext. In / 1 is not available · choose one in Inputs');
  // The bullet that told you nothing.
  await expect(banner).not.toContainText('Preflight finding');
});

// S2b: a sound is a Rack chain; the Source Bank card shows the chains the
// runtime read from the MIDI Source's Instrument Rack, nothing selectable yet.
test('a MIDI Source card lists the chains of its Instrument Rack', async ({ page }) => {
  await eventServer.close();
  eventServer = await startFakeEventServer({
    sourceReadings: {
      'source-midi-1': { deviceCount: 1, rack: { chains: ['Keys', 'Pad'], selector: 0 } },
      'source-midi-2': { deviceCount: 1, rack: null },
    },
  });
  await page.goto(eventServer.editorBootstrapUrl);
  await expect(page.getByTestId('editor-connection')).toHaveAttribute('data-connected', 'true');
  // E2a (the maintainer's call, 2026-09-15) removed the chain list from the card; the
  // tag is what says the Rack was read, and it counts the same chains.
  await expect(page.getByTestId('source-tag-source-midi-1')).toHaveText(/2/u);
  await expect(page.getByTestId('source-bank-source-midi-1')).not.toContainText('Keys · Pad');
  await expect(page.getByTestId('source-bank-source-midi-2')).not.toContainText('Keys');
  // T6: route, custom route, prepared name, channel — MIDI has no custom channel.
  await expect(page.getByTestId('source-bank-source-midi-1').locator('select, input')).toHaveCount(4);
});

// P6: the Source name is an <input> styled as a heading, and a refused rename
// used to name the wrong kind of thing — renaming a Source to a name held by a
// Loop reported "Source Bass already exists" when no Source was called Bass.
// The maintainer hit both on 2026-09-05 and read the result as a field that silently
// reverted.
test('renaming a Source works from its heading and explains a refusal', async ({ page }) => {
  await page.goto(eventServer.editorBootstrapUrl);
  await expect(page.getByTestId('editor-connection')).toHaveAttribute('data-connected', 'true');

  const name = page.getByLabel('Guitar name');
  await expect(name).toBeEditable();

  // The obvious mistake: give the Source the name its own Loop already holds.
  await name.fill('Guitar A');
  await name.blur();
  const notice = page.getByTestId('editor-notice');
  await expect(notice).toContainText('already used by a Loop on');
  await expect(notice).toContainText('share one set of names');

  // And a free name goes through.
  await page.getByLabel('Guitar name').fill('Rhodes');
  await page.getByLabel('Guitar name').blur();
  await expect(page.getByLabel('Rhodes name')).toHaveValue('Rhodes');
});

// V1a. editorState has two writers: user operations and the event stream write
// it directly, while loadState() fetches a whole-world snapshot and applies it
// blind. loadState runs from refreshBanks, window focus, visibilitychange and a
// 60-second interval, so a snapshot asked for BEFORE an edit can answer AFTER it
// and silently revert it. Three different editor specs flaked across three runs
// on 2026-09-06 with no code change between them, which is what an unguarded
// overwrite looks like from the outside.
test('a background state refresh in flight never reverts an edit made while it waited', async ({ page }) => {
  await eventServer.close();
  eventServer = await startFakeEventServer({ editorStateDelayMs: 1_500 });
  await page.goto(eventServer.editorBootstrapUrl);
  await expect(page.getByTestId('editor-connection')).toHaveAttribute('data-connected', 'true');
  const original = await page.getByTestId('editor-song-name').inputValue();
  expect(original).not.toBe('Opening Song');

  // Preflight refreshes the banks and then loadState(); the snapshot is slow.
  await page.getByTestId('preflight').click();

  // The edit lands while that snapshot is still in flight.
  await page.getByTestId('editor-song-name').fill('Opening Song');
  await page.getByTestId('editor-song-name').press('Tab');
  await expect(page.getByTestId('editor-song-name')).toHaveValue('Opening Song');

  // The stale snapshot answers here, describing a world without the edit.
  await page.waitForTimeout(2_500);
  await expect(page.getByTestId('editor-song-name')).toHaveValue('Opening Song');
});

// K7 (maintainer, 2026-09-15): one sound picker per Song Source, filled with what
// the Rack on its track offers — its chains, its variations by the saved
// Set's names, or both as two groups — and "Current selection" (nothing
// written) when blank. No picker where the Rack offers neither.
const KIT_READING = { count: 3, labels: ['909', '808', 'ER'], hasMacroMappings: true, savedNames: true };

// KR walk (maintainer, 2026-09-15): two Sources on ONE track naming different kits
// or chains was allowed and compiled; the transition recalled both in order,
// so the last won and both played it. The picker refuses it in the names the
// card shows, and the Song's plan says so too.
test('a second Source on one track cannot pick a different chain or kit', async ({ page }) => {
  const plan = representativeFixedPoolShow();
  plan.songs[0].sources.push({
    alias: 'Hats', type: 'midi', sourceBankId: 'source-midi-1', loops: ['Hats A'],
  });
  await eventServer.close();
  eventServer = await startFakeEventServer({
    plan,
    sourceReadings: {
      'source-midi-1': {
        deviceCount: 1,
        device: { name: 'Selector Kit', className: 'DrumGroupDevice' },
        rack: { chains: ['Keys', 'Pad'], selector: 0 },
        variations: KIT_READING,
      },
    },
  });
  await page.goto(eventServer.editorBootstrapUrl);
  await expect(page.getByTestId('editor-connection')).toHaveAttribute('data-connected', 'true');

  await page.getByLabel('Bass sound', { exact: true }).selectOption({ label: 'Keys' });
  await expect.poll(() => eventServer.history.snapshot().songs[0].sources[0].sound).toBe('Keys');

  // The second Source on the same track: a different chain is refused, in words.
  const hats = page.getByLabel('Hats sound', { exact: true });
  await hats.selectOption({ label: 'Pad' });
  await expect(page.getByTestId('editor-notice'))
    .toHaveText('Selector Kit already plays Keys for Bass on this track');
  await expect(hats).toHaveValue('');
  expect(eventServer.history.snapshot().songs[0].sources[3].sound).toBeUndefined();

  // A kit is the same rule, and "Current selection" stays legal.
  await page.getByLabel('Bass sound', { exact: true }).selectOption('');
  await page.getByLabel('Bass sound', { exact: true }).selectOption({ label: '909' });
  await expect.poll(() => eventServer.history.snapshot().songs[0].sources[0].variation).toBe(0);
  await hats.selectOption({ label: '808' });
  await expect(page.getByTestId('editor-notice'))
    .toHaveText('Selector Kit already plays variation 1 for Bass on this track');
  await hats.selectOption({ label: '909' });
  await expect.poll(() => eventServer.history.snapshot().songs[0].sources[3].variation).toBe(0);
});

test('a Source picks a chain from its Rack, and Current selection writes nothing', async ({ page }) => {
  await eventServer.close();
  eventServer = await startFakeEventServer({
    plan: representativeFixedPoolShow(),
    sourceReadings: {
      'source-midi-1': { deviceCount: 1, rack: { chains: ['Keys', 'Pad'], selector: 0 } },
      'source-midi-2': { deviceCount: 1, rack: null },
    },
  });
  await page.goto(eventServer.editorBootstrapUrl);
  await expect(page.getByTestId('editor-connection')).toHaveAttribute('data-connected', 'true');

  const sound = page.getByLabel('Bass sound', { exact: true });
  await expect(sound.locator('option')).toHaveText(['Current selection', 'Keys', 'Pad']);
  await expect(sound).toHaveValue('');
  await sound.selectOption({ label: 'Pad' });
  await expect.poll(() => eventServer.history.snapshot().songs[0].sources[0].sound).toBe('Pad');
  await expect(page.getByLabel('Bass sound', { exact: true })).toHaveValue('chain:Pad');
  await page.getByLabel('Bass sound', { exact: true }).selectOption('');
  await expect.poll(() => eventServer.history.snapshot().songs[0].sources[0].sound).toBeUndefined();

  // No Rack: the MIDI card keeps its Sound row (maintainer, 2026-09-18: the cards
  // line up), greyed, with nothing to choose. An audio Source with nothing
  // read has no picker at all.
  const synthSound = page.getByLabel('Synth sound', { exact: true });
  await expect(synthSound).toBeDisabled();
  await expect(synthSound.locator('option')).toHaveText(['Current selection']);
  await expect(page.getByLabel('Guitar sound', { exact: true })).toHaveCount(0);
});

test('a sound the Rack no longer holds is greyed with a warning naming the track and the chain', async ({ page }) => {
  const plan = representativeFixedPoolShow();
  plan.songs[0].sources[0].sound = 'Organ';
  await eventServer.close();
  eventServer = await startFakeEventServer({
    plan,
    sourceReadings: {
      'source-midi-1': { deviceCount: 1, rack: { chains: ['Keys', 'Pad'], selector: 0 } },
    },
  });
  await page.goto(eventServer.editorBootstrapUrl);
  await expect(page.getByTestId('editor-connection')).toHaveAttribute('data-connected', 'true');

  const sound = page.getByLabel('Bass sound', { exact: true });
  await expect(sound).toHaveValue('chain:Organ');
  await expect(sound).toHaveAttribute('data-missing', 'true');
  await expect(sound.locator('option:checked')).toHaveText('Organ — missing');
  await expect(page.getByTestId('source-sound-Bass-warning'))
    .toContainText('Sound missing · ARR-S1-MIDI has no chain named Organ');
  await sound.selectOption({ label: 'Keys' });
  await expect.poll(() => eventServer.history.snapshot().songs[0].sources[0].sound).toBe('Keys');
  await expect(page.getByTestId('source-sound-Bass-warning')).toHaveCount(0);
});

test('a kit Source picks its variation by the saved names, on any Source type, and not where nothing is mapped', async ({ page }) => {
  await eventServer.close();
  eventServer = await startFakeEventServer({
    plan: representativeFixedPoolShow(),
    sourceReadings: {
      'source-midi-1': { deviceCount: 1, rack: null, variations: KIT_READING },
      'source-audio-1': { variations: { ...KIT_READING, labels: ['Variation 1', 'Variation 2', 'Variation 3'], savedNames: false } },
      'source-midi-2': { deviceCount: 1, rack: null, variations: { ...KIT_READING, hasMacroMappings: false } },
    },
  });
  await page.goto(eventServer.editorBootstrapUrl);
  await expect(page.getByTestId('editor-connection')).toHaveAttribute('data-connected', 'true');

  const sound = page.getByLabel('Bass sound', { exact: true });
  await expect(sound.locator('option')).toHaveText(['Current selection', '909', '808', 'ER']);
  await sound.selectOption({ label: '808' });
  await expect.poll(() => eventServer.history.snapshot().songs[0].sources[0].variation).toBe(1);
  await expect(page.getByLabel('Bass sound', { exact: true })).toHaveValue('variation:1');
  await page.getByLabel('Bass sound', { exact: true }).selectOption('');
  await expect.poll(() => eventServer.history.snapshot().songs[0].sources[0].variation).toBeUndefined();
  // E2a removed the variation list from the Bank card; the per-Song picker
  // above is where those names are chosen, and it still carries them.
  await expect(page.getByTestId('source-bank-source-midi-1')).not.toContainText('909 · 808 · ER');

  await expect(page.getByLabel('Guitar sound', { exact: true }).locator('option'))
    .toHaveText(['Current selection', 'Variation 1', 'Variation 2', 'Variation 3']);
  // Nothing mapped on Synth: its Sound row is there, greyed, with one choice.
  await expect(page.getByLabel('Synth sound', { exact: true })).toBeDisabled();
  await expect(page.getByLabel('Synth sound', { exact: true }).locator('option')).toHaveText(['Current selection']);
});

test('a Rack with chains and variations offers both groups, and choosing one kind clears the other', async ({ page }) => {
  const plan = representativeFixedPoolShow();
  plan.songs[0].sources[0].sound = 'Keys';
  await eventServer.close();
  eventServer = await startFakeEventServer({
    plan,
    sourceReadings: {
      'source-midi-1': { deviceCount: 1, rack: { chains: ['Keys', 'Pad'], selector: 0 }, variations: KIT_READING },
    },
  });
  await page.goto(eventServer.editorBootstrapUrl);
  await expect(page.getByTestId('editor-connection')).toHaveAttribute('data-connected', 'true');

  const sound = page.getByLabel('Bass sound', { exact: true });
  await expect(sound.locator('optgroup')).toHaveCount(2);
  await expect(sound.locator('optgroup').nth(0)).toHaveAttribute('label', 'Chains');
  await expect(sound.locator('optgroup').nth(1)).toHaveAttribute('label', 'Variations');
  await expect(sound).toHaveValue('chain:Keys');
  await sound.selectOption({ label: 'ER' });
  await expect.poll(() => eventServer.history.snapshot().songs[0].sources[0].variation).toBe(2);
  await expect.poll(() => eventServer.history.snapshot().songs[0].sources[0].sound).toBeUndefined();
});

test('a variation the Rack no longer has stays selected, greyed, with a warning naming the track', async ({ page }) => {
  const plan = representativeFixedPoolShow();
  plan.songs[0].sources[0].variation = 5;
  await eventServer.close();
  eventServer = await startFakeEventServer({
    plan,
    sourceReadings: { 'source-midi-1': { deviceCount: 1, rack: null, variations: KIT_READING } },
  });
  await page.goto(eventServer.editorBootstrapUrl);
  await expect(page.getByTestId('editor-connection')).toHaveAttribute('data-connected', 'true');

  const sound = page.getByLabel('Bass sound', { exact: true });
  await expect(sound).toHaveValue('variation:5');
  await expect(sound).toHaveAttribute('data-missing', 'true');
  await expect(sound.locator('option:checked')).toHaveText('Variation 6 — missing');
  await expect(page.getByTestId('source-variation-Bass-warning'))
    .toContainText('Variation missing · ARR-S1-MIDI has no variation 6');
  await sound.selectOption({ label: '909' });
  await expect.poll(() => eventServer.history.snapshot().songs[0].sources[0].variation).toBe(0);
  await expect(page.getByTestId('source-variation-Bass-warning')).toHaveCount(0);
});

// K7: cards are named by what is loaded and washed by type; a Song can add a
// Source with no Loop.
test('a MIDI card is named by its device and tagged by what its Rack offers, and cards carry their type', async ({ page }) => {
  await eventServer.close();
  eventServer = await startFakeEventServer({
    plan: representativeFixedPoolShow(),
    sourceReadings: {
      'source-midi-1': {
        deviceCount: 1, rack: null, device: { name: 'Drum Machine Selector Kit', className: 'DrumGroupDevice' }, variations: KIT_READING,
      },
      'source-midi-2': {
        deviceCount: 1, rack: { chains: ['Keys', 'Pad', 'Organ'], selector: 0 }, device: { name: 'My Pianos', className: 'InstrumentGroupDevice' },
      },
    },
  });
  await page.goto(eventServer.editorBootstrapUrl);
  await expect(page.getByTestId('editor-connection')).toHaveAttribute('data-connected', 'true');

  const kit = page.getByTestId('source-bank-source-midi-1');
  await expect(kit.locator('strong').first()).toHaveText('Drum Machine Selector Kit');
  await expect(page.getByTestId('source-tag-source-midi-1')).toHaveText('Kit · 3');
  await expect(page.getByTestId('source-tag-source-midi-2')).toHaveText('Chains · 3');
  await expect(kit).not.toContainText('source-midi-1');
  await expect(kit).toHaveAttribute('data-kind', 'midi');
  await expect(page.getByTestId('source-bank-source-audio-1')).toHaveAttribute('data-kind', 'audio');
  await expect(page.locator('.asset-lane-card').first()).toHaveAttribute('data-kind', 'asset');
  // The Song Source shows the device name until it has a name of its own.
  await expect(page.getByTestId('source-name-Bass')).toHaveValue('Drum Machine Selector Kit');
  await expect(page.getByTestId('source-assignment-Bass')).toHaveAttribute('data-kind', 'midi');
});

// KR walk (maintainer, 2026-09-15): the track dropdown on a Song Source card had no
// label at all, and it is the one that decides which Rig track — and so which
// instrument — the Source plays and records on.
test('the track a Source plays on is labelled, and says what changing it clears', async ({ page }) => {
  const plan = representativeFixedPoolShow();
  plan.songs[0].sources.find(({ alias }) => alias === 'Guitar').laneIds = ['loop-audio-2'];
  await eventServer.close();
  eventServer = await startFakeEventServer({ plan });
  await page.goto(eventServer.editorBootstrapUrl);
  await expect(page.getByTestId('editor-connection')).toHaveAttribute('data-connected', 'true');

  const card = page.getByTestId('source-assignment-Guitar');
  await expect(card.getByTestId('source-track-row-Guitar')).toContainText('Input');
  await expect(card.getByLabel('Guitar input')).toHaveValue('source-audio-1');
  // The hand-picked lane is the thing changing it throws away, so it says so.
  await expect(card.getByTestId('source-track-note-Guitar'))
    .toHaveText('Changing this clears the hand-picked loop lane · the loops stay');

  await card.getByLabel('Guitar input').selectOption('source-audio-2');
  await expect.poll(() => eventServer.history.snapshot().songs[0].sources
    .find(({ alias }) => alias === 'Guitar').laneIds).toBeUndefined();
  // With nothing hand-picked there is nothing to lose, and nothing to say.
  await expect(card.getByTestId('source-track-note-Guitar')).toHaveCount(0);
});

// KR walk (maintainer, 2026-09-15): a Source named only by its device suggested
// `MIDI Source 2 Loop 2` for a new loop, and its old defaults (`MIDI Source 1
// A`) never followed. The device name is in the model now (`deviceName` on the
// Bank entry), so a new loop and a stale default both take the name the card
// shows.
test('new and stale loop names follow the device name the card shows', async ({ page }) => {
  const plan = representativeFixedPoolShow();
  plan.rig.sourceBank[4].deviceName = 'Selector Kit Warm';
  plan.songs[0].sources[0].alias = 'MIDI Source 1';
  plan.songs[0].sources[0].loops = ['MIDI Source 1 A'];
  for (const action of plan.songs[0].parts.flatMap(({ actions }) => actions)) {
    if (action.source === 'Bass') action.source = 'MIDI Source 1';
    if (action.loop === 'Bass A') action.loop = 'MIDI Source 1 A';
  }
  await eventServer.close();
  eventServer = await startFakeEventServer({ plan });
  await page.goto(eventServer.editorBootstrapUrl);
  await expect(page.getByTestId('editor-connection')).toHaveAttribute('data-connected', 'true');

  await expect(page.getByTestId('source-name-MIDI Source 1')).toHaveValue('Selector Kit Warm');
  // The stale default settled on load, and the actions that name it followed.
  await expect.poll(() => eventServer.history.snapshot().songs[0].sources[0].loops)
    .toEqual(['Selector Kit Warm Loop 1']);
});

test('a Song adds a lane with no Loop from an unused track\'s + in Song Lane Assignments', async ({ page }) => {
  await eventServer.close();
  eventServer = await startFakeEventServer({ plan: representativeFixedPoolShow() });
  await page.goto(eventServer.editorBootstrapUrl);
  await expect(page.getByTestId('editor-connection')).toHaveAttribute('data-connected', 'true');

  await page.getByTestId('add-song-source-source-midi-3').click();
  await expect.poll(() => eventServer.history.snapshot().songs[0].sources
    .find(({ sourceBankId }) => sourceBankId === 'source-midi-3')).toMatchObject({ type: 'midi', loops: [] });
});

// The runtime's song preflight refuses the Song as sound_missing; the panel
// prints the track and the chain from the issue's details.
test('a Song refused for a missing sound names the track and the chain', async ({ page }) => {
  await eventServer.close();
  eventServer = await startFakeEventServer({
    preflightFailure: {
      code: 'preflight.song',
      message: 'prepared song bank failed preflight',
      details: {
        songId: 'twelve-bars',
        issues: [{
          code: 'sound_missing',
          message: 'the Rack on the Source track holds no chain by this name',
          details: {
            source: 'Bass', sourceBankId: 'source-midi-1', track: 'ARR-S1-MIDI',
            sound: 'Organ', chains: ['Keys', 'Pad'],
          },
        }],
      },
    },
  });
  await page.goto(eventServer.editorBootstrapUrl);
  await openAdvanced(page);
  await page.getByTestId('preflight').click();
  const finding = page.getByTestId('preflight-finding-sound_missing');
  await expect(finding).toContainText('Track · ARR-S1-MIDI');
  await expect(finding).toContainText('Sound · Organ');
  await expect(finding).toContainText('Keys');
});

// S2d: a key per Song, overridable per Part. The Song picks `Root Scale` as
// Live's control bar shows it (blank root = no key, the Set is left alone);
// a Part chip shows a smaller picker only once an override is set, and adding
// one starts from the Song's key.
test('a Song key and a Part override round-trip through the editor', async ({ page }) => {
  await eventServer.close();
  eventServer = await startFakeEventServer({ plan: representativeFixedPoolShow() });
  await page.goto(eventServer.editorBootstrapUrl);
  await expect(page.getByTestId('editor-connection')).toHaveAttribute('data-connected', 'true');

  const root = page.getByTestId('song-key-root');
  const scale = page.getByTestId('song-key-scale');
  await expect(root).toHaveValue('');
  await expect(scale).toBeDisabled();
  await expect(root.locator('option')).toHaveCount(13);
  await expect(scale.locator('option')).toHaveCount(37);
  await expect(scale.locator('option').nth(11)).toHaveText('Minor Pentatonic');

  await root.selectOption('A');
  await expect.poll(() => eventServer.history.snapshot().songs[0].key).toEqual({ root: 'A', scale: 'Major' });
  await expect(page.getByTestId('song-key-scale')).toBeEnabled();
  await page.getByTestId('song-key-scale').selectOption('Minor Pentatonic');
  await expect.poll(() => eventServer.history.snapshot().songs[0].key).toEqual({ root: 'A', scale: 'Minor Pentatonic' });
  await expect(page.getByTestId('song-key-root')).toHaveValue('A');
  await expect(page.getByTestId('song-key-scale')).toHaveValue('Minor Pentatonic');

  // The Part chip: nothing until an override is set; then a small picker
  // starting from the Song's key, and a clear that removes it.
  await expect(page.getByTestId('part-key-root-build')).toHaveCount(0);
  await page.getByTestId('part-key-add-build').click();
  await expect.poll(() => eventServer.history.snapshot().songs[0].parts[0].key).toEqual({ root: 'A', scale: 'Minor Pentatonic' });
  await page.getByTestId('part-key-root-build').selectOption('D');
  await expect.poll(() => eventServer.history.snapshot().songs[0].parts[0].key).toEqual({ root: 'D', scale: 'Minor Pentatonic' });
  await page.getByTestId('part-key-scale-build').selectOption('Dorian');
  await expect.poll(() => eventServer.history.snapshot().songs[0].parts[0].key).toEqual({ root: 'D', scale: 'Dorian' });
  await expect(page.getByTestId('part-key-root-build')).toHaveValue('D');
  await expect(page.getByTestId('part-key-scale-build')).toHaveValue('Dorian');
  // The override compiles to a boundary write the full-Song view labels as a key.
  await expect(page.getByTestId('full-action-build:key')).toContainText('Key D Dorian');
  await expect(page.getByTestId('full-action-open-space:key')).toContainText('Key A Minor Pentatonic');
  await page.getByTestId('part-key-clear-build').click();
  await expect.poll(() => eventServer.history.snapshot().songs[0].parts[0].key).toBeUndefined();
  await expect(page.getByTestId('part-key-root-build')).toHaveCount(0);
  await expect(page.getByTestId('part-key-add-build')).toBeVisible();

  // A blank root clears the Song key: the Set's scale is left alone.
  await page.getByTestId('song-key-root').selectOption('');
  await expect.poll(() => eventServer.history.snapshot().songs[0].key).toBeUndefined();
  await expect(page.getByTestId('song-key-scale')).toBeDisabled();
});

// S3d: every block moves, resizes from either edge and Option-copies; a point
// moves and copies. One command per gesture.
test('move, end-resize, start-resize and Option-copy on a block of each kind', async ({ page }) => {
  await addOpenPart(page, 16);
  await dropChip(page, 'chip-recordLoop-2', 'source-Guitar', 1);
  await dropChip(page, 'chip-playLoop', 'source-Guitar', 5);
  await dropChip(page, 'chip-monitorOn', 'monitor-Synth', 1);
  await dropChip(page, 'chip-asset-asset-audio-1:0', 'asset-asset-audio-1', 1);
  await dropChip(page, 'chip-rampParam-down', 'group-master', 1);
  await dropChip(page, 'chip-cue', 'cues', 1);
  await expect.poll(() => partActions('new-part')).toHaveLength(6);
  const byType = (type) => partActions('new-part').find((action) => action.type === type);
  // Monitor lanes are always shown; E2 made Master a group, so it is opened once.
  await openMaster(page);
  const show = async () => {};
  // Each runs to the Part end; its end edge brings it back to 4 bars.
  for (const type of ['playLoop', 'monitorOn', 'launchClip', 'rampParam']) {
    const { id, durationBars } = byType(type);
    await show(id);
    await dragBlock(page, id, 4 - durationBars, { edge: 'end' });
    await expect.poll(() => byType(type).durationBars, type).toBe(4);
  }

  for (const type of ['playLoop', 'monitorOn', 'launchClip', 'rampParam']) {
    const { id, bar, durationBars } = byType(type);
    await show(id);
    await dragBlock(page, id, 2);
    await expect.poll(() => byType(type).bar, type).toBe(bar + 2);
    await show(id);
    await dragBlock(page, id, 1, { edge: 'end' });
    await expect.poll(() => byType(type).durationBars, type).toBe(durationBars + 1);
    await show(id);
    await dragBlock(page, id, 1, { edge: 'start' });
    await expect.poll(() => byType(type), type).toMatchObject({ bar: bar + 3, durationBars });
    await show(id);
    await dragBlock(page, id, 4, { alt: true });
    await expect.poll(() => partActions('new-part').find((action) => action.id === `${id}-copy`)?.bar, type)
      .toBe(bar + 7);
    // The copy stays selected: the release's click does not reselect the original.
    await expect(page.getByTestId(`action-${id}-copy`)).toHaveAttribute('data-selected', 'true');
  }

  // A REC keeps a 1, 2 or 4 bar length from either edge.
  const record = byType('recordLoop');
  await dragBlock(page, record.id, 2);
  await expect.poll(() => byType('recordLoop').bar).toBe(3);
  await dragBlock(page, record.id, 2, { edge: 'end' });
  await expect.poll(() => byType('recordLoop').durationBars).toBe(4);
  await dragBlock(page, record.id, 3, { edge: 'start' });
  await expect.poll(() => byType('recordLoop')).toMatchObject({ bar: 6, durationBars: 1 });

  const cue = byType('cue');
  await dragBlock(page, cue.id, 3);
  await expect.poll(() => byType('cue').bar).toBe(4);
  await dragBlock(page, cue.id, 2, { alt: true });
  await expect.poll(() => partActions('new-part').find(({ id }) => id === `${cue.id}-copy`)?.bar).toBe(6);
});

test('a gesture that ends where it began sends nothing', async ({ page }) => {
  const commands = [];
  page.on('request', (request) => {
    if (request.url().includes('/editor/command')) commands.push(request.postData());
  });
  await page.getByTestId('part-tab-final-chorus').click();
  await dragBlock(page, 'final-guitar-b', 0);
  await dragBlock(page, 'final-guitar-b', 0, { edge: 'end' });
  await dragBlock(page, 'final-guitar-b', 0, { edge: 'start' });
  expect(commands).toEqual([]);
});

// S3d: a PLAY's ▾ default, in order: the loop that played before it here,
// else the one RECorded before it, else the Source's first loop.
test('the PLAY ▾ defaults to the loop played, then recorded, before it', async ({ page }) => {
  await addOpenPart(page, 8);
  const plays = () => partActions('new-part').filter(({ type }) => type === 'playLoop');
  await dropChip(page, 'chip-recordLoop-1', 'source-Guitar', 1);
  await expect.poll(() => partActions('new-part')).toHaveLength(1);
  const recorded = partActions('new-part')[0].loop;

  // Recorded before: the PLAY at bar 3 takes the loop RECorded at bar 1.
  await dropChip(page, 'chip-playLoop', 'source-Guitar', 3);
  await expect.poll(() => plays()[0]?.loop).toBe(recorded);
  const play = plays()[0];
  await dragBlock(page, play.id, -4, { edge: 'end' });
  await expect.poll(() => plays()[0].durationBars).toBe(2);
  await dropChip(page, 'chip-recordLoop-1', 'source-Guitar', 7);
  await expect.poll(() => partActions('new-part')).toHaveLength(3);
  const later = partActions('new-part').filter(({ type }) => type === 'recordLoop')[1].loop;

  await page.getByTestId(`menu-${play.id}`).click();
  const option = (loop) => page.getByTestId(`block-menu-loop-${play.id}-${loop}`);
  await expect(option('Guitar A')).toBeEnabled();
  await expect(option(later)).toBeDisabled();
  await expect(option(later)).toHaveText(`${later} · not yet recorded here`);
  await option('Guitar A').click();
  await expect.poll(() => partActions('new-part').find(({ id }) => id === play.id).loop).toBe('Guitar A');
  await expect(page.getByTestId(`block-menu-${play.id}`)).toHaveCount(0);
  await openAdvanced(page);
  await page.getByTestId('undo').click();
  await expect.poll(() => partActions('new-part').find(({ id }) => id === play.id).loop).toBe(recorded);
  await openAdvanced(page);
  await page.getByTestId('redo').click();
  await expect.poll(() => partActions('new-part').find(({ id }) => id === play.id).loop).toBe('Guitar A');
  await page.getByTestId('advanced-menu').locator('summary').click();

  // Playing before wins over recorded before: at bar 8 both the PLAY at bar 3
  // (Guitar A, ended at 5) and the REC at bar 7 lie behind; the PLAY decides.
  await dropChip(page, 'chip-playLoop', 'source-Guitar', 8);
  await expect.poll(() => plays().at(-1)?.bar).toBe(8);
  expect(plays().at(-1)).toMatchObject({ loop: 'Guitar A', durationBars: 1 });
});

test('with nothing played or recorded before it, a PLAY takes the Source\'s first loop', async ({ page }) => {
  await page.getByTestId('part-tab-intro').click();
  await dropChip(page, 'chip-playLoop', 'source-Guitar Voice 2', 1);
  await expect(page.getByTestId('editor-notice')).toHaveAttribute('data-tone', 'error');
  await expect(page.getByTestId('editor-notice')).toContainText('Guitar B is played before a recording completes');
  expect(partActions('intro')).toHaveLength(1);
});

test('the keyboard picks up a chip, drops it, and moves, resizes, opens, duplicates and deletes the block', async ({ page }) => {
  await addOpenPart(page, 8);
  const first = page.getByTestId('chip-recordLoop-1');
  await first.focus();
  await first.press('ArrowRight');
  await expect(page.getByTestId('chip-recordLoop-2')).toBeFocused();
  await page.getByTestId('chip-recordLoop-2').press('Enter');
  const ghost = page.getByTestId('chip-ghost');
  await expect(ghost).toHaveAttribute('data-accepts', 'true');
  await expect(ghost).toHaveAttribute('data-bar', '1');
  const laneOf = () => ghost.evaluate((node) => node.closest('.action-track')?.dataset.laneId);
  expect(await laneOf()).toBe('source-Guitar');
  await page.keyboard.press('ArrowDown');
  expect(await laneOf()).toBe('source-Guitar Voice 2');
  await page.keyboard.press('ArrowUp');
  await page.keyboard.press('ArrowRight');
  await expect(ghost).toHaveAttribute('data-bar', '2');
  await page.keyboard.press('Enter');
  await expect.poll(() => partActions('new-part')[0]).toMatchObject({
    type: 'recordLoop', source: 'Guitar', bar: 2, durationBars: 2,
  });
  const record = partActions('new-part')[0];
  const block = page.getByTestId(`action-${record.id}`);
  await expect(block).toBeFocused();

  // Each key is judged on what the editor shows, so wait for the answer.
  const shown = (attribute, value) => expect(page.getByTestId(`action-${record.id}`)).toHaveAttribute(attribute, value);
  await block.press('ArrowRight');
  await expect.poll(() => partActions('new-part')[0].bar).toBe(3);
  await shown('data-bar', '3');
  await page.getByTestId(`action-${record.id}`).press('Shift+ArrowRight');
  await expect.poll(() => partActions('new-part')[0].durationBars).toBe(4);
  await shown('data-duration', '4');
  await page.getByTestId(`action-${record.id}`).press('Shift+ArrowLeft');
  await expect.poll(() => partActions('new-part')[0].durationBars).toBe(2);
  await shown('data-duration', '2');
  await page.getByTestId(`action-${record.id}`).press('Shift+ArrowLeft');
  await expect.poll(() => partActions('new-part')[0].durationBars).toBe(1);
  await shown('data-duration', '1');
  // Maintainer, 2026-09-18: a REC has no ▾ menu; Enter opens its inspector, where
  // the take is named.
  await page.getByTestId(`action-${record.id}`).press('Enter');
  await expect(page.getByTestId(`block-menu-${record.id}`)).toHaveCount(0);
  await expect(page.getByTestId('inspector').locator('input[name="loopName"]')).toHaveValue(record.loop);
  await page.getByTestId(`action-${record.id}`).focus();
  await page.getByTestId(`action-${record.id}`).press('Meta+d');
  await expect.poll(() => partActions('new-part')).toHaveLength(2);
  await page.getByTestId(`action-${record.id}-copy`).press('Delete');
  await expect.poll(() => partActions('new-part')).toHaveLength(1);

  // Escape puts a picked-up chip back.
  await page.getByTestId('chip-cue').focus();
  await page.getByTestId('chip-cue').press('Enter');
  await expect(page.getByTestId('chip-ghost')).toHaveCount(1);
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('chip-ghost')).toHaveCount(0);
  await expect(page.getByTestId('chip-cue')).toBeFocused();
  expect(partActions('new-part')).toHaveLength(1);
});

// S3a's guard, extended: a chip in flight and an open ▾ own the Part editor.
test('a state frame mid-chip-drag and mid-menu changes nothing on screen', async ({ page }) => {
  await page.getByTestId('part-tab-final-chorus').click();
  const chip = page.getByTestId('chip-recordLoop-1');
  await chip.scrollIntoViewIfNeeded();
  const chipBox = await chip.boundingBox();
  await page.mouse.move(chipBox.x + chipBox.width / 2, chipBox.y + chipBox.height / 2);
  await page.mouse.down();
  const lane = page.getByTestId('lane-bank-source-audio-3');
  await expect(lane).toBeVisible();
  const track = lane.locator('.action-track');
  await track.scrollIntoViewIfNeeded();
  const box = await track.boundingBox();
  await page.mouse.move(box.x + box.width / 32, box.y + box.height / 2, { steps: 4 });
  await expect(page.getByTestId('chip-ghost')).toHaveAttribute('data-accepts', 'true');
  const laneHandle = await lane.elementHandle();

  const song = eventServer.history.snapshot().songs[0];
  eventServer.history.execute({
    type: 'renamePart', songId: song.id, partId: 'final-chorus', name: 'Final Renamed',
  });
  eventServer.publish({ type: 'plan' });
  await expect(page.getByTestId('part-tab-final-chorus')).toHaveText('Final Renamed');
  expect(await laneHandle.evaluate((node) => node.isConnected)).toBe(true);
  await expect(page.getByTestId('chip-ghost')).toHaveAttribute('data-accepts', 'true');
  await page.mouse.up();
  await expect.poll(() => partActions('final-chorus').some(({ type }) => type === 'recordLoop')).toBe(true);
  await expect(page.getByTestId('selected-part-name')).toContainText('Final Renamed');

  await page.getByTestId('menu-final-guitar-b').click();
  const menu = page.getByTestId('block-menu-final-guitar-b');
  await expect(menu).toBeVisible();
  const menuHandle = await menu.elementHandle();
  eventServer.history.execute({
    type: 'renamePart', songId: song.id, partId: 'final-chorus', name: 'Final Again',
  });
  eventServer.publish({ type: 'plan' });
  await expect(page.getByTestId('part-tab-final-chorus')).toHaveText('Final Again');
  expect(await menuHandle.evaluate((node) => node.isConnected)).toBe(true);
  await expect(menu.locator('[aria-selected="true"]')).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(menu).toHaveCount(0);
  await expect(page.getByTestId('selected-part-name')).toContainText('Final Again');
});

// S3d walk (maintainer, 2026-09-10): the findings, each a spec first.
test('a click selects a block: highlight, inspector and keyboard focus', async ({ page }) => {
  await page.getByTestId('part-tab-bridge').click();
  const monitor = page.getByTestId('action-bridge-monitor');
  await monitor.click();
  await expect(page.getByTestId('action-bridge-monitor')).toHaveAttribute('data-selected', 'true');
  await expect(page.getByTestId('action-bridge-monitor')).toBeFocused();
  await expect(page.getByTestId('inspector')).toContainText('Guitar · Monitor');
  await page.keyboard.press('Delete');
  await expect.poll(() => partActions('bridge').some(({ id }) => id === 'bridge-monitor')).toBe(false);
});

test('a dropped block has keyboard focus', async ({ page }) => {
  await addOpenPart(page);
  await dropChip(page, 'chip-recordLoop-1', 'source-Guitar', 1);
  await expect.poll(() => partActions('new-part')).toHaveLength(1);
  const { id } = partActions('new-part')[0];
  await expect(page.getByTestId(`action-${id}`)).toBeFocused();
  await page.keyboard.press('Delete');
  await expect.poll(() => partActions('new-part')).toHaveLength(0);
});

test('a chip drag always ends: lost capture, Escape, and a second pick-up', async ({ page }) => {
  await page.getByTestId('part-tab-intro').click();
  const chip = page.getByTestId('chip-recordLoop-1');
  const box = await chip.boundingBox();
  const down = { button: 0, buttons: 1, pointerId: 11, pointerType: 'mouse', clientX: box.x + 4, clientY: box.y + 4 };
  const ghosts = page.locator('.chip-ghost');
  await chip.dispatchEvent('pointerdown', down);
  await expect(ghosts).toHaveCount(1);
  await chip.dispatchEvent('lostpointercapture', { pointerId: 11 });
  await expect(ghosts).toHaveCount(0);
  await expect(page.locator('.lane-row[data-dim="true"]')).toHaveCount(0);

  await chip.dispatchEvent('pointerdown', down);
  await expect(ghosts).toHaveCount(1);
  await page.keyboard.press('Escape');
  await expect(ghosts).toHaveCount(0);

  await chip.dispatchEvent('pointerdown', down);
  await chip.dispatchEvent('pointerdown', down);
  await expect(ghosts).toHaveCount(1);
  await chip.dispatchEvent('pointercancel', { pointerId: 11 });
  await expect(ghosts).toHaveCount(0);
  // The Part editor is not held: a state frame repaints it.
  const song = eventServer.history.snapshot().songs[0];
  eventServer.history.execute({ type: 'renamePart', songId: song.id, partId: 'intro', name: 'Intro Again' });
  eventServer.publish({ type: 'plan' });
  await expect(page.getByTestId('selected-part-name')).toContainText('Intro Again');
});

test('only the lanes that take the chip in flight show dim', async ({ page }) => {
  await page.getByTestId('part-tab-intro').click();
  const dimLanes = () => page.locator('.lane-row[data-dim="true"]').evaluateAll((rows) => (
    rows.map(({ dataset }) => dataset.laneId)
  ));
  const hold = async (testId) => {
    const chip = page.getByTestId(testId);
    await centre(chip);
    const box = await chip.boundingBox();
    await page.mouse.move(box.x + 4, box.y + 4);
    await page.mouse.down();
    await page.mouse.move(box.x + 30, box.y + 30, { steps: 2 });
  };
  // AB: Crash One Shot is not in this Song, so it is behind Browse; a pick
  // arms it (the keyboard drop) and the dim lane that takes it appears.
  await page.getByTestId('chip-browse-assets').click();
  await page.getByTestId('asset-browser-item-asset-audio-2:0').click();
  await expect(page.getByTestId('part-editor')).toHaveAttribute('data-chip-in-flight', 'true');
  expect(await dimLanes()).toEqual(['asset-asset-audio-2']);
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('part-editor')).not.toHaveAttribute('data-chip-in-flight', 'true');
  // The panel stays for the next row (its dim lanes with it); Escape closes it.
  await expect(page.getByTestId('asset-browser')).toBeVisible();
  expect(await dimLanes()).toEqual(['asset-asset-audio-2']);
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('asset-browser')).toHaveCount(0);
  expect(await dimLanes()).toEqual([]);
  await hold('chip-recordLoop-1');
  const recLanes = await dimLanes();
  expect(recLanes.length).toBeGreaterThan(0);
  expect(recLanes.every((id) => id.startsWith('bank-'))).toBe(true);
  await page.mouse.up();
});

// Maintainer, 2026-09-18: the HOLD AT END chip is gone; the Part row's checkbox is the control.
test('Hold at end from the Part row lands on the Part\'s last bar', async ({ page }) => {
  await addOpenPart(page);
  await page.getByTestId('hold-new-part').check();
  await expect.poll(() => partActions('new-part')[0]).toMatchObject({ type: 'holdAtEnd', bar: 4 });
  const [{ id }] = partActions('new-part');
  await expect(page.getByTestId(`action-${id}`)).toHaveAttribute('data-bar', '4');
});

test('the ▾ is a flat menu: opening it selects its block, one click chooses', async ({ page }) => {
  await addOpenPart(page, 8);
  await dropChip(page, 'chip-recordLoop-1', 'source-Guitar', 1);
  await expect.poll(() => partActions('new-part')).toHaveLength(1);
  const record = partActions('new-part')[0];
  await dropChip(page, 'chip-playLoop', 'source-Guitar', 2);
  await expect.poll(() => partActions('new-part')).toHaveLength(2);
  const play = partActions('new-part').find(({ type }) => type === 'playLoop');
  await page.getByTestId(`action-${record.id}`).click();
  await page.getByTestId(`menu-${play.id}`).click();
  await expect(page.getByTestId('inspector')).toContainText(`Guitar · ${record.loop}`);
  const menu = page.getByTestId(`block-menu-${play.id}`);
  await expect(menu.locator('select, summary')).toHaveCount(0);
  await expect(menu.getByRole('option', { name: record.loop })).toHaveAttribute('aria-selected', 'true');
  await menu.getByRole('option', { name: 'Guitar A' }).click();
  await expect.poll(() => partActions('new-part').find(({ id }) => id === play.id).loop).toBe('Guitar A');
  await expect(menu).toHaveCount(0);
});

test('the inspector offers the loop and the Asset kind, one command each', async ({ page }) => {
  await addOpenPart(page, 8);
  await dropChip(page, 'chip-recordLoop-1', 'source-Guitar', 1);
  await dropChip(page, 'chip-playLoop', 'source-Guitar', 2);
  await expect.poll(() => partActions('new-part')).toHaveLength(2);
  const play = partActions('new-part').find(({ type }) => type === 'playLoop');
  await page.getByTestId(`action-${play.id}`).click();
  const loop = page.getByTestId('inspector').locator('select[name="loop"]');
  await expect(loop).toHaveValue(play.loop);
  await loop.selectOption('Guitar A');
  await expect.poll(() => partActions('new-part').find(({ id }) => id === play.id).loop).toBe('Guitar A');

  await dropChip(page, 'chip-asset-asset-audio-1:0', 'asset-asset-audio-1', 1);
  await expect.poll(() => partActions('new-part')).toHaveLength(3);
  const kind = page.getByTestId('inspector').locator('select[name="kind"]');
  await expect(kind).toHaveValue('launchClip');
  await kind.selectOption('triggerOneShot');
  await expect.poll(() => partActions('new-part').find(({ type }) => type === 'triggerOneShot')?.bar).toBe(1);
});

test('the palette is three rows: loops with the cue, assets, automation', async ({ page }) => {
  await page.getByTestId('part-tab-intro').click();
  await expect(page.getByTestId('palette').locator('.palette-row')).toHaveCount(3);
  await expect(page.getByTestId('palette-loops').locator('.palette-chip')).toHaveText([
    'REC 1 bar', 'REC 2 bars', 'REC 4 bars', 'PLAY', 'OVERDUB', 'MONITOR', 'Cue', 'CLICK',
  ]);
  // KR walk had the REC chips as wide as their takes; the maintainer (2026-09-18) wants
  // them one size in the rail.
  const widths = await page.getByTestId('palette-loops').locator('.palette-chip[data-kind="recordLoop"]')
    .evaluateAll((chips) => chips.map((chip) => chip.getBoundingClientRect().width));
  expect(Math.max(...widths) - Math.min(...widths)).toBeLessThan(12);
  const clipped = await page.getByTestId('palette-loops').locator('.palette-chip[data-kind="recordLoop"]')
    .evaluateAll((chips) => chips.filter((chip) => chip.scrollWidth > chip.clientWidth).map((chip) => chip.textContent));
  expect(clipped).toEqual([]);
  await expect(page.getByTestId('palette-automation').locator('.palette-chip')).toHaveText([
    'Set', 'Ramp ↓', 'Ramp ↑',
  ]);
});

test('lanes read the Source\'s own name, and a nameless Bank entry its stable name', async ({ page }) => {
  await page.getByTestId('source-label-source-midi-1').fill('Pad');
  await page.getByTestId('source-label-source-midi-1').press('Tab');
  await page.getByTestId('part-tab-intro').click();
  await expect(page.getByTestId('lane-source-Synth').locator('.lane-label strong')).toHaveText('Pad');

  await eventServer.close();
  eventServer = await startFakeEventServer({ plan: templateDemoShow(), catalogueFromPlan: true });
  await page.goto(eventServer.editorBootstrapUrl);
  await expect(page.getByTestId('editor-connection')).toHaveAttribute('data-connected', 'true');
  // The demo's catalogue is the plan's own Assets.
  await expect(page.getByTestId('palette-assets').locator('.palette-chip')).toHaveText(['Demo Groove', 'Browse 1']);
  const chip = page.getByTestId('chip-recordLoop-1');
  await centre(chip);
  const box = await chip.boundingBox();
  await page.mouse.move(box.x + 4, box.y + 4);
  await page.mouse.down();
  await page.mouse.move(box.x + 30, box.y + 30, { steps: 2 });
  // The Demo names its first three MIDI Sources by their loaded sounds
  // (2026-12-11); the fourth has none.
  await expect(page.getByTestId('lane-bank-source-midi-1').locator('.lane-label strong')).toHaveText('Synth Piano');
  await expect(page.getByTestId('lane-bank-source-midi-4').locator('.lane-label strong')).toHaveText('MIDI Source 4');
  await page.mouse.up();
});

// E3 (the maintainer in the editor, 2026-09-15): the dim lane and the Source Bank card
// beside it disagreed about what the track is called, and the drop renamed the
// lane the instant the chip landed.
test('E3: a dim drop lane reads the device name, and the loop it creates agrees', async ({ page }) => {
  const plan = representativeFixedPoolShow();
  // source-midi-3 and source-audio-3 are in the Bank and in no Song, so both
  // appear as dim lanes while a REC is in flight.
  plan.rig.sourceBank.find(({ id }) => id === 'source-midi-3').deviceName = 'Selector Kit Warm';
  await eventServer.close();
  eventServer = await startFakeEventServer({ plan });
  await page.goto(eventServer.editorBootstrapUrl);
  await expect(page.getByTestId('editor-connection')).toHaveAttribute('data-connected', 'true');
  await page.getByTestId('part-tab-build').click();
  // The card takes the middle step of the K7 rule.
  await expect(page.getByTestId('source-bank-source-midi-3').locator('strong').first())
    .toHaveText('Selector Kit Warm');

  const chip = page.getByTestId('chip-recordLoop-1');
  await centre(chip);
  const box = await chip.boundingBox();
  await page.mouse.move(box.x + 4, box.y + 4);
  await page.mouse.down();
  await page.mouse.move(box.x + 30, box.y + 30, { steps: 2 });
  // So does the lane you are about to drop on.
  await expect(page.getByTestId('lane-bank-source-midi-3').locator('.lane-label strong'))
    .toHaveText('Selector Kit Warm');
  // Settled with the maintainer: an entry with no device and no typed name has no third
  // name to offer, and stays generic exactly as it reads today.
  await expect(page.getByTestId('lane-bank-source-audio-3').locator('.lane-label strong'))
    .toHaveText('Audio Source 3');
  await page.mouse.up();

  await dropChip(page, 'chip-recordLoop-1', 'bank-source-midi-3', 1);
  await expect.poll(() => eventServer.history.snapshot().songs[0].sources.at(-1).loops)
    .toEqual(['Take A']);
});

// S3d walk (maintainer, 2026-09-10): a REC whose loop is played elsewhere goes with
// those PLAYs, after a confirm naming them; one command, one undo step.
test('deleting a REC that is played later asks, then takes its PLAYs with it', async ({ page }) => {
  await eventServer.close();
  eventServer = await startFakeEventServer({ plan: templateDemoShow(), catalogueFromPlan: true });
  await page.goto(eventServer.editorBootstrapUrl);
  await expect(page.getByTestId('editor-connection')).toHaveAttribute('data-connected', 'true');
  const takeA = () => eventServer.history.snapshot().songs[0].parts
    .flatMap(({ actions }) => actions).filter(({ loop }) => loop === 'Take A').map(({ id }) => id);
  const before = takeA();
  expect(before.length).toBeGreaterThan(1);

  const block = page.getByTestId('action-take-a');
  await centre(block);
  await block.click();
  page.once('dialog', (dialog) => dialog.dismiss());
  await page.keyboard.press('Backspace');
  await expect(page.getByTestId('action-take-a')).toBeVisible();
  expect(takeA()).toEqual(before);

  let message;
  page.once('dialog', async (dialog) => {
    message = dialog.message();
    await dialog.accept();
  });
  await page.getByTestId('action-take-a').click();
  await page.keyboard.press('Delete');
  await expect.poll(takeA).toEqual([]);
  expect(message).toBe('Delete the recording of Take A? Take A is played in Record (bar 4) and Groove (bar 1); those PLAYs go with it.');
  await openAdvanced(page);
  await page.getByTestId('undo').click();
  await expect.poll(takeA).toEqual(before);
});

// S3e (as walked by maintainer, 2026-09-10): under each Source's loop lane a thin
// Monitor lane, always shown, and the track's automation, collapsed to a
// margin or open on its four rows; Master is its own section, always open.
const group = (page, id) => page.getByTestId(`group-${id}`);
const isOpen = (page, id) => group(page, id).evaluate((node) => node.open);

test('S3e: MONITOR lands on the Monitor lane, which the Source lane is not', async ({ page }) => {
  await page.getByTestId('part-tab-chorus').click();
  await dropChip(page, 'chip-monitorOn', 'source-Guitar', 2);
  expect(partActions('chorus').filter(({ type }) => type === 'monitorOn')).toHaveLength(0);
  await dropChip(page, 'chip-monitorOn', 'monitor-Guitar', 2);
  await expect.poll(() => partActions('chorus').find(({ type }) => type === 'monitorOn'))
    .toMatchObject({ source: 'Guitar', bar: 2, durationBars: 7 });
  const monitor = partActions('chorus').find(({ type }) => type === 'monitorOn');
  await expect(page.getByTestId('lane-monitor-Guitar').getByTestId(`action-${monitor.id}`)).toHaveText(/^Monitor/u);
  // It moves and resizes on the thin lane like any block.
  await dragBlock(page, monitor.id, -2, { edge: 'end' });
  await expect.poll(() => partActions('chorus').find(({ type }) => type === 'monitorOn').durationBars).toBe(5);
  expect(await isOpen(page, 'Guitar')).toBe(false);
});

test('S3e: automation chips land in row 0, a second at the same bar in row 1, each one undo step', async ({ page }) => {
  await page.getByTestId('part-tab-chorus').click();
  const automation = () => partActions('chorus').filter(({ type }) => ['setParam', 'rampParam'].includes(type));
  expect(await isOpen(page, 'Guitar')).toBe(false);
  await dropChip(page, 'chip-setParam', 'group-Guitar', 2);
  await expect.poll(automation).toEqual([expect.objectContaining({
    type: 'setParam', bar: 2, row: 0, target: 'Guitar/volume', value: 0.85,
  })]);
  await expect.poll(() => isOpen(page, 'Guitar')).toBe(true);
  await expect(page.getByTestId('lane-auto-Guitar-0')).toContainText('Set · Volume · 0.85');
  // The group is open now; a drop on its margin still finds the free row.
  await dropChip(page, 'chip-rampParam-down', 'group-Guitar', 2);
  await expect.poll(() => automation()[1]).toMatchObject({
    type: 'rampParam', bar: 2, row: 1, target: 'Guitar/pan', from: 0.85, to: 0, durationBars: 7,
  });
  await dropChip(page, 'chip-rampParam-up', 'auto-Guitar-0', 4);
  await expect.poll(() => automation()[2]).toMatchObject({ row: 0, from: 0, to: 0.85, durationBars: 5 });
  await expect(page.getByTestId('lane-auto-Guitar-0')).toContainText('Ramp ↑ · Volume');
  await openAdvanced(page);
  await page.getByTestId('undo').click();
  await expect.poll(() => automation().length).toBe(2);
  await page.getByTestId('advanced-menu').locator('summary').click();
});

test('S3e: an open track shows all four automation rows; E2: Master is one more collapsed group', async ({ page }) => {
  await page.getByTestId('part-tab-chorus').click();
  await expect(page.locator('[data-testid^="add-automation-"]')).toHaveCount(0);
  // E2 (maintainer, 2026-09-15): four empty rows at the foot of every Part is what
  // "always open" cost, so Master collapses like a track and starts collapsed.
  await expect(page.getByTestId('lane-auto-master-0')).toBeHidden();
  await openMaster(page);
  for (let row = 0; row < 4; row += 1) await expect(page.getByTestId(`lane-auto-master-${row}`)).toBeVisible();
  await expect(page.getByTestId('lane-auto-master-3').locator('.lane-label')).toHaveText('Automation 4');
  await expect(page.getByTestId('lane-auto-Guitar-0')).toBeHidden();
  // Maintainer, 2026-09-18: an automation group with no block is hidden, so give
  // Guitar one first; opening the group then adds nothing.
  await expect(group(page, 'Guitar')).toBeHidden();
  await dropChip(page, 'chip-setParam', 'group-Guitar', 1);
  // The drop selects its block, which opens the group; toggle only if it is closed.
  if (!(await isOpen(page, 'Guitar'))) await group(page, 'Guitar').locator('summary .group-toggle').click();
  for (let row = 0; row < 4; row += 1) await expect(page.getByTestId(`lane-auto-Guitar-${row}`)).toBeVisible();
  expect(partActions('chorus').filter(({ type }) => type === 'setParam')).toHaveLength(1);
});

test('S3e: a collapsed track\'s margin shows each automation block\'s length; the Monitor lane shows its blocks', async ({ page }) => {
  await page.getByTestId('part-tab-bridge').click();
  expect(await isOpen(page, 'Guitar')).toBe(false);
  await expect(page.getByTestId('action-bridge-monitor')).toBeVisible();
  const cells = page.getByTestId('lane-group-Guitar').locator('.margin-cell');
  await expect(cells).toHaveCount(4);
  await dropChip(page, 'chip-setParam', 'group-Guitar', 3);
  await group(page, 'Guitar').locator('summary .group-toggle').click();
  expect(await isOpen(page, 'Guitar')).toBe(false);
  await expect(cells.nth(2)).toHaveAttribute('data-automated', 'true');
  await expect(cells.nth(1)).not.toHaveAttribute('data-automated', 'true');
  // S3e walk: the margin runs the automation's length, as the Monitor band does.
  await dropChip(page, 'chip-rampParam-down', 'group-Guitar', 2);
  await group(page, 'Guitar').locator('summary .group-toggle').click();
  expect(await isOpen(page, 'Guitar')).toBe(false);
  await expect(page.getByTestId('lane-group-Guitar').locator('.margin-cell[data-automated="true"]')).toHaveCount(3);
  await expect(cells.nth(0)).not.toHaveAttribute('data-automated', 'true');
});

// S3e walk: a selected automation block does not hold its group open against
// the AUTOMATION toggle.
test('S3e walk: AUTOMATION closes a group whose block is selected', async ({ page }) => {
  await page.getByTestId('part-tab-chorus').click();
  await dropChip(page, 'chip-rampParam-down', 'group-Guitar', 1);
  await expect.poll(() => isOpen(page, 'Guitar')).toBe(true);
  const ramp = partActions('chorus').find(({ type }) => type === 'rampParam');
  await expect(page.getByTestId(`action-${ramp.id}`)).toHaveAttribute('data-selected', 'true');
  const automation = page.getByTestId('palette-toggle-automation');
  await automation.click();
  await expect(automation).toHaveAttribute('aria-expanded', 'true');
  await automation.click();
  await expect(automation).toHaveAttribute('aria-expanded', 'false');
  expect(await isOpen(page, 'Guitar')).toBe(false);
});

test('S3e: the collapse state survives a reload and AUTOMATION opens and closes every track', async ({ page }) => {
  await page.getByTestId('part-tab-bridge').click();
  // Maintainer, 2026-09-18: an empty automation group is hidden; Synth gets a block first.
  await dropChip(page, 'chip-setParam', 'group-Synth', 1);
  if (!(await isOpen(page, 'Synth'))) await group(page, 'Synth').locator('summary .group-toggle').click();
  expect(await isOpen(page, 'Synth')).toBe(true);
  await page.reload();
  await page.getByTestId('part-tab-bridge').click();
  expect(await isOpen(page, 'Synth')).toBe(true);
  expect(await isOpen(page, 'Guitar')).toBe(false);
  const automation = page.getByTestId('palette-toggle-automation');
  await expect(automation).toHaveAttribute('aria-expanded', 'false');
  await automation.click();
  for (const id of ['Guitar', 'Guitar Voice 2', 'Synth']) expect(await isOpen(page, id)).toBe(true);
  await expect(automation).toHaveAttribute('aria-expanded', 'true');
  await automation.click();
  for (const id of ['Guitar', 'Guitar Voice 2', 'Synth']) expect(await isOpen(page, id)).toBe(false);
  // E2: Master is a group now, so the one toggle reaches it too.
  await expect(page.getByTestId('lane-auto-master-0')).toBeHidden();
  await expect(page.getByTestId('palette-toggle-cues')).toHaveCount(0);
  await page.reload();
  await page.getByTestId('part-tab-bridge').click();
  expect(await isOpen(page, 'Synth')).toBe(false);
  // By keyboard the margin toggles its group and nothing else.
  await group(page, 'Synth').locator('summary').press('Enter');
  expect(await isOpen(page, 'Synth')).toBe(true);
  await expect(page.locator('.block-menu')).toHaveCount(0);
});

test('S3e: a bank-sharing Source\'s Monitor blocks show as ghosts that do not drag', async ({ page }) => {
  await page.getByTestId('part-tab-bridge').click();
  const ghost = page.getByTestId('lane-monitor-Guitar').getByTestId('ghost-bridge-monitor-voice-2');
  await expect(ghost).toHaveAttribute('data-ghost', 'true');
  await expect(ghost.locator('.resize-handle')).toHaveCount(0);
  const commands = [];
  page.on('request', (request) => {
    if (request.url().includes('/editor/command')) commands.push(request.postData());
  });
  await centre(ghost);
  const box = await ghost.boundingBox();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width / 2 - 60, box.y + box.height / 2, { steps: 4 });
  await page.mouse.up();
  expect(commands).toEqual([]);
});

test('S3e: an automation block\'s ▾ lists the published targets and a change is one undo step', async ({ page }) => {
  await page.getByTestId('part-tab-chorus').click();
  await dropChip(page, 'chip-setParam', 'group-Synth', 1);
  const set = () => partActions('chorus').find(({ type }) => type === 'setParam');
  await expect.poll(() => set()?.target).toBe('Synth/volume');
  await page.getByTestId(`menu-${set().id}`).click();
  const options = page.getByTestId(`block-menu-${set().id}`).locator('.block-menu-option');
  await expect(options).toHaveText([
    'Volume', 'Pan', 'Send A · Reverb', 'Send B · Delay', 'Cutoff', 'Drive',
  ]);
  await page.getByTestId(`block-menu-target-${set().id}-Synth/send/Delay`).click();
  await expect.poll(() => set().target).toBe('Synth/send/Delay');
  await expect(page.getByTestId(`action-${set().id}`)).toContainText('Set · Send · Delay · 0.85');
  await page.getByTestId(`menu-${set().id}`).click();
  await page.getByTestId(`block-menu-value-${set().id}`).fill('0.4');
  await page.getByTestId(`block-menu-value-${set().id}`).press('Enter');
  await expect.poll(() => set().value).toBe(0.4);
  await openAdvanced(page);
  await page.getByTestId('undo').click();
  await expect.poll(() => set().value).toBe(0.85);
  await page.getByTestId('undo').click();
  await expect.poll(() => set().target).toBe('Synth/volume');
  await page.getByTestId('advanced-menu').locator('summary').click();
  // The inspector offers the same targets.
  await page.getByTestId(`action-${set().id}`).click();
  await expect(page.getByTestId('inspector').locator('select[name="target"] option')).toHaveText([
    'Volume', 'Pan', 'Send A · Reverb', 'Send B · Delay', 'Cutoff', 'Drive',
  ]);
});

test('S3e: before a prepare the ▾ offers volume and pan only, and Master offers Main and Song Bus volume', async ({ page }) => {
  await eventServer.close();
  eventServer = await startFakeEventServer({ automationTargets: null });
  await page.goto(eventServer.editorBootstrapUrl);
  await expect(page.getByTestId('editor-connection')).toHaveAttribute('data-connected', 'true');
  await page.getByTestId('part-tab-chorus').click();
  await dropChip(page, 'chip-setParam', 'group-Guitar', 1);
  const set = () => partActions('chorus').find(({ type }) => type === 'setParam');
  await expect.poll(() => set()?.target).toBe('Guitar/volume');
  await page.getByTestId(`menu-${set().id}`).click();
  await expect(page.getByTestId(`block-menu-${set().id}`).locator('.block-menu-option')).toHaveText(['Volume', 'Pan']);
  await page.keyboard.press('Escape');

  await dropChip(page, 'chip-rampParam-down', 'group-master', 1);
  const ramp = () => partActions('chorus').find(({ type }) => type === 'rampParam');
  await expect.poll(() => ramp()).toMatchObject({ target: 'Song Bus/volume', row: 0, from: 0.85, to: 0 });
  await openMaster(page);
  await page.getByTestId(`menu-${ramp().id}`).click();
  await expect(page.getByTestId(`block-menu-${ramp().id}`).locator('.block-menu-option')).toHaveText([
    'Song Bus volume', 'Main volume — carries the live input',
  ]);
  await page.getByTestId(`block-menu-target-${ramp().id}-Main/volume`).click();
  await expect.poll(() => ramp().target).toBe('Main/volume');
  await expect(page.getByTestId(`action-${ramp().id}`)).toContainText('Ramp ↓ · Main volume');
});

test('S3e: the Full Song Layout draws the Part editor\'s blocks: its words, no finite stops, a join as one run', async ({ page }) => {
  await eventServer.close();
  eventServer = await startFakeEventServer({ plan: templateDemoShow(), catalogueFromPlan: true });
  await page.goto(eventServer.editorBootstrapUrl);
  await expect(page.getByTestId('editor-connection')).toHaveAttribute('data-connected', 'true');
  await page.getByTestId('part-tab-record').click();
  await expect(page.getByTestId('action-take-a')).toHaveText(/^Take A$/u);
  await expect(page.getByTestId('full-action-take-a')).toHaveText('Take A');
  await expect(page.getByTestId('full-song-layout')).not.toContainText('Finite stop');
  // Take A plays from the Record Part's last bar through the Groove Part: one run.
  const run = page.getByTestId('full-action-take-a-play');
  await expect(run).toHaveText('Take A');
  await expect(run).toHaveAttribute('data-duration', '5');
  await expect(run).toHaveAttribute('data-joined', 'true');
  await expect(page.getByTestId('full-action-take-a-groove')).toHaveCount(0);
  await expect(page.getByTestId('full-lane-source-Loop 1').locator('.full-song-lane-label')).toHaveText('Loop 1');
});

// S3e walk (maintainer, 2026-09-10): the Full Song Layout shows per track a Monitor
// strip and an automation strip, and Master's; the blocks are the Part editor's.
test('S3e walk: the Full Song Layout shows Monitor and automation strips, and a double-click opens the Part', async ({ page }) => {
  await expect(page.locator('[data-testid^="full-lane-monitor-"], [data-testid^="full-lane-auto-"]')).toHaveCount(0);
  await expect(page.getByTestId('full-monitor-Guitar').locator('.margin-cell')).toHaveCount(52);
  await expect(page.getByTestId('full-monitor-Guitar').locator('.margin-cell[data-monitored="true"]')).toHaveCount(4);
  await expect(page.getByTestId('full-monitor-Guitar Voice 2').locator('.margin-cell[data-monitored="true"]')).toHaveCount(4);
  await expect(page.getByTestId('full-automation-Guitar').locator('.margin-cell[data-automated="true"]')).toHaveCount(0);
  // Master's Filter ramp runs 8 bars and the Outro fade 4, plus the Set's bar.
  await expect(page.getByTestId('full-automation-master').locator('.margin-cell[data-automated="true"]')).toHaveCount(13);
  // E1: Full Song is an inner tab, so reaching a strip means selecting it.
  await page.getByTestId('part-tab-full-song').click();
  await page.getByTestId('full-monitor-Guitar').locator('.margin-cell[data-monitored="true"]').first().dblclick();
  await expect(page.getByTestId('selected-part-name')).toContainText('Bridge');
});

test('S3e walk: a Set block is the automation colour, as its chip and a Ramp are', async ({ page }) => {
  await page.getByTestId('part-tab-final-chorus').click();
  const colour = (testId) => page.getByTestId(testId).evaluate((node) => getComputedStyle(node).borderColor);
  expect(await colour('action-final-filter-start')).toBe(await colour('action-final-filter-ramp'));
});

// S3R walk (maintainer, 2026-09-11): the Part editor's lanes, tidied.
test('S3R walk: thin cue lanes, right-aligned sub-rows, one automation band, a tint per track', async ({ page }) => {
  await page.getByTestId('part-tab-bridge').click();
  const height = (testId) => page.getByTestId(testId).locator('.action-track').evaluate((node) => node.getBoundingClientRect().height);
  // Maintainer, 2026-09-18: an empty Monitor row is hidden; Guitar's carries a block.
  const monitorHeight = await height('lane-monitor-Guitar');
  // Maintainer, 2026-09-18: a Monitor row is a thin band, thinner than a cue lane.
  expect(monitorHeight).toBeLessThanOrEqual(await height('lane-cues'));
  expect(await height('lane-capture-click')).toBe(await height('lane-cues'));
  await expect(page.getByTestId('group-Guitar').locator('summary .group-toggle')).toHaveText('Automation');
  await openMaster(page);
  await expect(page.getByTestId('lane-auto-master-0').locator('.lane-label')).toHaveText('Automation 1');
  const alignment = (locator) => locator.evaluate((node) => getComputedStyle(node).justifyItems);
  for (const locator of [
    page.getByTestId('lane-monitor-Guitar').locator('.lane-label'),
    page.getByTestId('lane-group-Guitar').locator('.lane-label'),
    page.getByTestId('lane-auto-master-0').locator('.lane-label'),
  ]) expect(await alignment(locator)).toBe('end');
  const size = (locator) => locator.evaluate((node) => parseFloat(getComputedStyle(node).fontSize));
  expect(await size(page.getByTestId('lane-source-Guitar').locator('.lane-label strong')))
    .toBeGreaterThan(await size(page.getByTestId('lane-monitor-Guitar').locator('.lane-label strong')));
  // Each Source's lanes sit in one block, tinted differently from the next.
  const block = (laneId) => page.getByTestId(`lane-${laneId}`).locator('xpath=ancestor::div[contains(@class,"track-block")]');
  await expect(block('monitor-Guitar')).toHaveCount(1);
  await expect(block('source-Guitar').getByTestId('group-Guitar')).toHaveCount(1);
  const tint = (laneId) => block(laneId).evaluate((node) => getComputedStyle(node).backgroundColor);
  expect(await tint('source-Guitar')).not.toBe(await tint('source-Synth'));
  // The collapsed margin is one band: no separate start tick.
  await dropChip(page, 'chip-setParam', 'group-Synth', 2);
  await page.getByTestId('group-Synth').locator('summary .group-toggle').click();
  await expect(page.getByTestId('lane-group-Synth').locator('.margin-cell[data-automated="true"]')).toHaveCount(1);
  await expect(page.locator('.margin-cell[data-tick]')).toHaveCount(0);
});

test('S3R walk: a chip in flight shows the unused Sources above Master, and scrolls the page at its edge', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 700 });
  await page.getByTestId('part-tab-bridge').click();
  const chip = page.getByTestId('chip-recordLoop-1');
  await centre(chip);
  const box = await chip.boundingBox();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.move(box.x + 40, box.y + 60, { steps: 3 });
  const order = await page.getByTestId('action-grid').evaluate((grid) => {
    const all = [...grid.querySelectorAll('[data-testid]')].map(({ dataset }) => dataset.testid);
    return { bank: all.indexOf('lane-bank-source-midi-2'), master: all.indexOf('group-master') };
  });
  expect(order.bank).toBeGreaterThan(-1);
  expect(order.bank).toBeLessThan(order.master);
  const before = await page.evaluate(() => window.scrollY);
  await page.mouse.move(box.x + 40, 695, { steps: 3 });
  await expect.poll(() => page.evaluate(() => window.scrollY)).toBeGreaterThan(before + 100);
  await page.keyboard.press('Escape');
  await page.mouse.up();
});

// H3 (Series H, the maintainer 2026-09-15): a MIDI Source now opens a 1/32 note before
// its take, so back-to-back MIDI takes no longer share a whole bar and the
// listening-bar note S3R added is gone.
test('H3: back-to-back MIDI takes carry no listening-bar note', async ({ page }) => {
  await addOpenPart(page, 4);
  await dropChip(page, 'chip-recordLoop-1', 'source-Synth', 2);
  await dropChip(page, 'chip-recordLoop-1', 'bank-source-midi-2', 3);
  await expect(page.getByTestId('midi-overlap-note')).toHaveCount(0);
});

// S3R walk (maintainer, 2026-09-11): a Source left with no blocks is not left
// behind as an empty track (it was, and preflight still checked its input).
test('S3R walk: deleting a Source\'s last block removes the Source; an empty Source can be removed', async ({ page }) => {
  await addOpenPart(page, 4);
  await dropChip(page, 'chip-recordLoop-1', 'bank-source-midi-2', 1);
  const sources = () => eventServer.history.snapshot().songs[0].sources.map(({ alias }) => alias);
  await expect.poll(sources).toContain('MIDI Source 2');
  const [take] = partActions('new-part');
  await expect(page.getByTestId(`action-${take.id}`)).toBeFocused();
  await page.keyboard.press('Delete');
  await expect.poll(sources).not.toContain('MIDI Source 2');
  await expect(page.getByTestId('lane-source-MIDI Source 2')).toHaveCount(0);
  // One undo step brings the Source and its block back.
  await openAdvanced(page);
  await page.getByTestId('undo').click();
  await expect.poll(sources).toContain('MIDI Source 2');
  await expect.poll(() => partActions('new-part').map(({ id }) => id)).toEqual([take.id]);
  await page.getByTestId('advanced-menu').locator('summary').click();

  const plan = templateDemoShow();
  plan.songs[0].sources.push({ alias: 'Spare', type: 'audio', sourceBankId: 'source-audio-2', loops: [] });
  await eventServer.close();
  eventServer = await startFakeEventServer({ plan, catalogueFromPlan: true });
  await page.goto(eventServer.editorBootstrapUrl);
  await expect(page.getByTestId('editor-connection')).toHaveAttribute('data-connected', 'true');
  await page.getByTestId('part-tab-record').click();
  await expect(page.getByTestId('remove-source-Loop 1')).toHaveCount(0);
  await page.getByTestId('remove-source-Spare').click();
  await expect.poll(() => eventServer.history.snapshot().songs[0].sources.map(({ alias }) => alias)).toEqual(['Loop 1']);
});

// S3R walk (maintainer, 2026-09-11: "can we make these less cryptic"): a preflight
// refusal names the Source and the fix, not codes, generations and timings.
// A7 (the maintainer's pick, 2026-09-22, option A): a finding is a card - the problem in
// plain words, the Songs it affects once, the file by name, and the ways out as
// buttons that do the job.
test('an Asset finding is one card for all its Songs, with the fixes as buttons', async ({ page }) => {
  await eventServer.close();
  eventServer = await startFakeEventServer({
    preflightFailure: {
      code: 'asset_preflight_stale',
      message: 'Prerecorded Clip references are missing or changed',
      details: {
        generation: 7,
        // Two rows for the Song the fixture has and one for a Song it does
        // not: an unknown id still names itself rather than vanishing.
        issues: ['northern-lights', 'northern-lights', 'song-9'].map((songId) => ({
          code: 'asset.changed',
          message: 'Prerecorded Clip Drums contains different media',
          details: {
            songId,
            asset: 'Drums',
            preparedId: 'asset-audio-1:1',
            track: 'ARR-A1',
            expected: '/Users/performer/Music/Ableton/Loop Loft Loops/HipHopVol2_WAV/Loops/Lupe_RideGrv01_86bpm.wav',
            actual: '/Volumes/Samples B/Samples/FeelTight_Linear06Fill_110bpm.wav',
          },
        })),
      },
    },
  });
  await page.goto(eventServer.editorBootstrapUrl);
  await expect(page.getByTestId('editor-connection')).toHaveAttribute('data-connected', 'true');
  await openAdvanced(page);
  await page.getByTestId('preflight').click();

  const cards = page.locator('[data-testid="preflight-finding-asset.changed"]');
  await expect(cards).toHaveCount(1, 'three Songs, one problem, one card');
  const card = cards.first();
  await expect(card).toContainText('Drums has a different clip in its slot');
  await expect(card).toContainText('The slot now holds Drums Main');
  // The file by name first; the folder follows and wraps.
  await expect(card.locator('.finding-file b')).toHaveText('Lupe_RideGrv01_86bpm.wav');
  await expect(card.locator('.finding-chip')).toHaveText(['Northern Lights', 'song-9']);
  await expect(card.getByTestId('fix-use-slot-clip')).toHaveText('Use Drums Main in 2 Songs');
  await expect(card.getByTestId('fix-pick-clip')).toBeVisible();
  await expect(card.getByTestId('fix-show-in-live')).toHaveText('Select it in Live');
  // The raw record is folded away, not printed over the fix.
  await expect(card).not.toContainText('asset-audio-1:1', { useInnerText: true });
  await card.locator('.finding-fold > summary').click();
  await expect(card).toContainText('asset-audio-1:1', { useInnerText: true });
  // Three rows, two Songs: the identical pair folds into one record.
  await expect(card.locator('.finding-fold > .finding-details')).toHaveCount(2);

  // The popup never scrolls sideways, whatever the path length.
  const overflow = await page.getByTestId('validation-popover').evaluate((node) => (
    node.scrollWidth - node.clientWidth
  ));
  expect(overflow).toBeLessThanOrEqual(1);
});

test('S3R walk: a Source preflight refusal reads in words, with no codes or raw timings', async ({ page }) => {
  await eventServer.close();
  eventServer = await startFakeEventServer({
    preflightFailure: {
      code: 'source_preflight_stale',
      message: 'Prepared Sources are missing required input, instrument, or compatible track state',
      details: {
        generation: 12,
        issues: [{ id: 'source-audio-2', trackAlias: 'ARR-S2-Audio', type: 'audio', status: 'needs_input' }],
        setupMetrics: { activationMs: 46.20520900000702, phases: { sourceRefresh: 43.54099999999744 } },
        recoveryAction: 'openSourceBank',
      },
    },
  });
  await page.goto(eventServer.editorBootstrapUrl);
  await expect(page.getByTestId('editor-connection')).toHaveAttribute('data-connected', 'true');
  await openAdvanced(page);
  await page.getByTestId('preflight').click();
  const banner = page.getByTestId('validation');
  await expect(banner).toHaveAttribute('data-tone', 'failed');
  await expect(banner).toContainText('Audio Source 2 has no input to record from · choose one in Inputs');
  for (const cryptic of ['source_preflight_stale', 'Generation', 'Activation', 'Setup Metrics', 'ARR-S2-Audio', '46.2']) {
    await expect(banner).not.toContainText(cryptic);
  }
  await expect(page.getByTestId('recovery-openSourceBank')).toBeVisible();
  const notice = page.getByTestId('editor-notice');
  await expect(notice).toContainText('Audio Source 2 has no input to record from');
  await expect(notice).not.toContainText('s total');
});

// Series TV (maintainer, 2026-09-19): a PLAY of a MIDI loop may play its take
// transposed. The inspector's row sets it, the chip says it, a degrees PLAY
// with no key in force is a finding on the chip, and an audio PLAY is refused
// in the schema's words.
test('Series TV: the inspector transposes a MIDI PLAY, the chip says so, and an audio PLAY is refused in words', async ({ page }) => {
  await eventServer.close();
  eventServer = await startFakeEventServer({ plan: representativeFixedPoolShow() });
  await page.goto(eventServer.editorBootstrapUrl);
  await expect(page.getByTestId('editor-connection')).toHaveAttribute('data-connected', 'true');
  await page.getByTestId('part-tab-build').click();
  await page.getByTestId('action-bass-a-play').click();
  const inspector = page.getByTestId('inspector');
  const play = () => partActions('build').find(({ id }) => id === 'bass-a-play');
  const unit = inspector.locator('select[name="transposeUnit"]');
  const amount = inspector.locator('select[name="transposeAmount"]');
  await expect(unit).toHaveValue('semitones');
  await expect(amount).toHaveValue('');
  await expect(amount.locator('option')).toHaveCount(25);
  await expect(amount.locator('option[value="0"]')).toHaveCount(0);
  await expect(page.getByTestId('transpose-clear')).toHaveCount(0);

  await amount.selectOption('7');
  await expect.poll(() => play().transpose).toEqual({ unit: 'semitones', amount: 7 });
  await expect(page.getByTestId('action-bass-a-play')).toContainText('Bass A +7');
  await expect(page.getByTestId('validation')).toHaveAttribute('data-valid', 'true');

  await inspector.locator('select[name="transposeUnit"]').selectOption('degrees');
  await expect.poll(() => play().transpose).toEqual({ unit: 'degrees', amount: 7 });
  await expect(page.getByTestId('action-bass-a-play')).toContainText('Bass A +7°');
  // Maintainer, 2026-09-23: the amount is scale steps; the choice names the interval.
  await expect(inspector.locator('select[name="transposeAmount"] option[value="7"]')).toHaveText('+7° · octave up');
  await expect(inspector.locator('select[name="transposeAmount"] option[value="4"]')).toHaveText('+4° · 5th up');
  await expect(inspector.locator('select[name="transposeAmount"] option[value="-2"]')).toHaveText('-2° · 3rd down');
  await expect(inspector.locator('select[name="transposeUnit"] option[value="degrees"]')).toHaveText('Scale steps');
  // No key in force yet: the finding names the chip, in the schema's words.
  await expect(page.getByTestId('validation')).toHaveAttribute('data-valid', 'false');
  await expect(page.getByTestId('validation-finding-transpose.no_key-bass-a-play')).toContainText('degrees need a key in force');

  await page.getByTestId('transpose-clear').click();
  await expect.poll(() => Object.hasOwn(play(), 'transpose')).toBe(false);
  await expect(page.getByTestId('action-bass-a-play').locator('.action-block-label')).toHaveText('Bass A');
  await expect(page.getByTestId('validation')).toHaveAttribute('data-valid', 'true');

  // An audio Source's PLAY: no row, the schema's words.
  await page.getByTestId('action-guitar-a-play').click();
  await expect(inspector.locator('select[name="transposeUnit"], select[name="transposeAmount"]')).toHaveCount(0);
  await expect(page.getByTestId('transpose-refused')).toContainText('a transpose needs a MIDI Source');
});

// Part A (maintainer at the rig, 2026-09-20). He had walked a refusal that covered
// the whole window, and asked for the opposite: "if lane uses an input then
// check it - if wrong SMALL indication (set channel, load instrument) in its
// lane title?". The Source Bank card already carried the wording; the lane,
// where a Song is actually built, carried nothing — so the first warning was a
// modal refusal at Start. The badge reports and never blocks.
test('a lane whose Source is not ready carries a small badge, on the Part and on Full Song', async ({ page }) => {
  await eventServer.close();
  eventServer = await startFakeEventServer({
    sourceStatuses: { 'source-audio-1': 'needs_instrument' },
  });
  await page.goto(eventServer.editorBootstrapUrl);
  await expect(page.getByTestId('editor-connection')).toHaveAttribute('data-connected', 'true');

  const badge = page.getByTestId('lane-readiness-Guitar').first();
  await expect(badge).toHaveText('Load instrument');
  // The long form stays where the fix is made, so the two cannot disagree.
  await expect(badge).toHaveAttribute('title', /needs an instrument · load one on its track in Live/u);
  // It reports; it does not refuse. The Set is still valid and Start is not
  // blocked by the badge itself.
  await expect(page.getByTestId('validation')).not.toHaveAttribute('data-tone', 'failed');

  // The maintainer's ruling: Part lanes AND Full Song, the two surfaces that draw lanes.
  await expect(page.getByTestId('full-lane-source-Guitar')
    .getByTestId('lane-readiness-Guitar')).toHaveText('Load instrument');
});

test('a ready Source carries no badge, and clicking one reaches the control that fixes it', async ({ page }) => {
  await eventServer.close();
  eventServer = await startFakeEventServer({
    sourceStatuses: { 'source-audio-1': 'needs_input', 'source-midi-1': 'ready' },
  });
  await page.goto(eventServer.editorBootstrapUrl);
  await expect(page.getByTestId('editor-connection')).toHaveAttribute('data-connected', 'true');

  await expect(page.getByTestId('lane-readiness-Guitar').first()).toHaveText('Set input');
  // A ready Source is unmarked. A badge on every lane would say nothing at all,
  // which is the failure mode the modal refusal already had.
  await expect(page.getByTestId('lane-readiness-Synth')).toHaveCount(0);

  await page.getByTestId('lane-readiness-Guitar').first().click();
  await expect(page.getByTestId('rig-editor')).toBeInViewport();
});

// The maintainer's ruling, 2026-09-22: no editing while the Set plays. While a Show is
// active the editor locks behind a full-page notice — "Set is playing — Stop
// to edit" — with exactly two buttons, Stop and Reset Song. Everything under
// it stays visible and inert. The lock lifts when the runtime publishes the
// Show as ended. (It replaces the Perform refusal card built earlier the same
// day: PERFORM cannot be pressed while the Set plays, so it cannot be refused.)
const LOCK_TEXT = 'Set is playing — Stop to edit';

// The reads a page makes on its own (the state reload, the bank refresh the
// runtime defers while the transport moves) are not edits.
const READS = ['/editor/state', '/editor/banks/refresh'];
const writes = (posts) => posts.filter((path) => !READS.includes(path));

// Every POST this page makes to the runtime, by path.
function recordPosts(page) {
  const posts = [];
  page.on('request', (request) => {
    if (request.method() === 'POST') posts.push(new URL(request.url()).pathname);
  });
  return posts;
}

// The Show is playing when the editor opens.
async function openLocked(page) {
  eventServer.setPerformanceStatus('active');
  // A fresh load: the bootstrap URL differs from the open page only by its
  // fragment, which would not reload it.
  await page.goto('about:blank');
  await page.goto(eventServer.editorBootstrapUrl);
  await expect(page.getByTestId('editor-connection')).toHaveAttribute('data-connected', 'true');
  const lock = page.getByTestId('show-lock');
  await expect(lock).toBeVisible();
  return lock;
}

// The Show starts while the editor is open: the Show's own event says so.
async function startShowWhileOpen(page) {
  eventServer.setPerformanceStatus('active');
  eventServer.publishSemanticHud({ type: 'showState', state: 'Running', beat: 0 });
  const lock = page.getByTestId('show-lock');
  await expect(lock).toBeVisible();
  return lock;
}

// What the pointer lands on at the centre of an element.
async function hitsTheLock(locator) {
  const box = await locator.boundingBox();
  return locator.page().evaluate(({ x, y }) => Boolean(
    document.elementFromPoint(x, y)?.closest('[data-testid="show-lock"]'),
  ), { x: box.x + box.width / 2, y: box.y + box.height / 2 });
}

test('a Show playing when the editor opens locks it: the notice, Stop and Reset Song, nothing else', async ({ page }) => {
  const posts = recordPosts(page);
  const lock = await openLocked(page);
  await expect(lock).toContainText(LOCK_TEXT);
  await expect(lock.getByRole('button')).toHaveCount(2);
  await expect(page.getByTestId('show-lock-stop')).toHaveText('Stop');
  await expect(page.getByTestId('show-lock-reset-song')).toHaveText('Reset Song');
  await page.screenshot({ path: test.info().outputPath('editor-locked.png') });

  // Visible, and under the lock: the pointer lands on the lock, not on them.
  const underneath = ['perform', 'undo', 'chip-recordLoop-1', 'part-tab-verse-1', 'action-intro-guitar-a'];
  for (const testId of underneath) {
    const control = page.getByTestId(testId);
    await expect(control).toBeVisible();
    expect(await hitsTheLock(control), testId).toBe(true);
    // Forced through Playwright's own check, the click still reaches nothing.
    await control.click({ force: true });
  }
  await expect(page.getByTestId('part-tab-verse-1')).not.toHaveAttribute('data-selected', 'true');
  await expect(page.getByTestId('inspector')).not.toContainText('Guitar');
  // The whole page underneath is inert: nothing in it can take focus.
  expect(await page.evaluate(() => document.querySelector('main').inert
    && document.querySelector('.app-header').inert)).toBe(true);
  expect(writes(posts)).toEqual([]);
  expect(eventServer.controls).toEqual([]);
  expect(eventServer.preflightRuns).toBe(0);
});

test('a playing Show blocks the keyboard: a selected block cannot be moved, resized, duplicated or deleted', async ({ page }) => {
  const posts = recordPosts(page);
  await page.getByTestId('part-tab-intro').click();
  await page.getByTestId('action-intro-guitar-a').click();
  await expect(page.getByTestId('action-intro-guitar-a')).toBeFocused();
  const before = structuredClone(partActions('intro'));
  await startShowWhileOpen(page);
  posts.length = 0;
  for (const key of ['ArrowRight', 'Shift+ArrowRight', 'Meta+d', 'Delete', 'Backspace']) {
    await page.keyboard.press(key);
  }
  // A focused element cannot bypass it: with the page made un-inert by hand,
  // the handlers still refuse on the lock.
  await page.evaluate(() => {
    for (const node of document.querySelectorAll('[inert]')) node.inert = false;
  });
  await page.getByTestId('action-intro-guitar-a').focus();
  for (const key of ['ArrowRight', 'Shift+ArrowRight', 'Meta+d', 'Delete']) {
    await page.keyboard.press(key);
  }
  await page.getByTestId('chip-recordLoop-1').focus();
  await page.keyboard.press('Enter');
  await expect(page.getByTestId('chip-ghost')).toHaveCount(0);
  expect(writes(posts)).toEqual([]);
  expect(partActions('intro')).toEqual(before);
});

test('a playing Show blocks a palette drop onto a lane', async ({ page }) => {
  const posts = recordPosts(page);
  await page.getByTestId('part-tab-intro').click();
  const before = structuredClone(partActions('intro'));
  await startShowWhileOpen(page);
  posts.length = 0;
  await dropChip(page, 'chip-recordLoop-1', 'source-Synth', 1);
  await expect(page.getByTestId('chip-ghost')).toHaveCount(0);
  expect(writes(posts)).toEqual([]);
  // The drop's own guard, not only the lock over it: with the page made
  // un-inert and the lock let through by hand, the same drop still lands
  // nothing.
  await page.evaluate(() => {
    for (const node of document.querySelectorAll('[inert]')) node.inert = false;
    document.querySelector('[data-testid="show-lock"]').style.pointerEvents = 'none';
  });
  await dropChip(page, 'chip-recordLoop-1', 'source-Synth', 1);
  await expect(page.getByTestId('chip-ghost')).toHaveCount(0);
  expect(writes(posts)).toEqual([]);
  expect(partActions('intro')).toEqual(before);
});

test('Stop posts the HUD\'s Stop, and the lock lifts when the Show is published ended', async ({ page }) => {
  const lock = await openLocked(page);
  await page.getByTestId('show-lock-stop').click();
  await expect.poll(() => eventServer.controlBodies).toEqual([{ control: 'panic' }]);
  eventServer.publishSemanticHud({ type: 'showState', state: 'Complete', beat: 0 });
  await expect(lock).toBeHidden();
  await expect(page.getByTestId('perform')).toBeEnabled();
  expect(eventServer.resets).toEqual([]);
});

test('Reset Song stops the Show, resets the Song open in the editor, and the lock lifts', async ({ page }) => {
  const lock = await openLocked(page);
  await page.getByTestId('show-lock-reset-song').click();
  await expect.poll(() => eventServer.resets.map(({ songId }) => songId)).toEqual(['northern-lights']);
  // The runtime refuses Reset Song while a Show plays; the Stop goes first.
  expect(eventServer.controls).toEqual(['panic']);
  await expect(lock).toBeHidden();
  await expect(page.getByTestId('perform')).toBeEnabled();
});

test('the lock lifts on its own when the Show ends somewhere else', async ({ page }) => {
  const lock = await openLocked(page);
  eventServer.setPerformanceStatus('complete');
  eventServer.publishSemanticHud({ type: 'showState', state: 'Complete', beat: 0 });
  await expect(lock).toBeHidden();
  await expect(page.getByTestId('perform')).toBeEnabled();
  expect(eventServer.controls).toEqual([]);
});

// The runtime writes `error` over a Show that plays on when it refuses a
// prepare, until the Show's next event. That is not an ending, and not a
// start: the lock stays as it was.
test('the runtime\'s transient error keeps the lock; idle never locks', async ({ page }) => {
  // Idle (beforeEach) is unlocked, and an error with nothing before it is too.
  await expect(page.getByTestId('show-lock')).toBeHidden();
  eventServer.setPerformanceStatus('error');
  let reloaded = page.waitForResponse((response) => response.url().endsWith('/editor/state'));
  eventServer.publishSemanticHud({ type: 'showState', state: 'Idle', beat: 0 });
  await reloaded;
  await expect(page.getByTestId('show-lock')).toBeHidden();

  const lock = await startShowWhileOpen(page);
  eventServer.setPerformanceStatus('error', { over: 'active' });
  reloaded = page.waitForResponse((response) => response.url().endsWith('/editor/state'));
  eventServer.publishSemanticHud({ type: 'showState', state: 'Running', beat: 4 });
  await reloaded;
  await expect(lock).toBeVisible();
  // Paused is still a Show in progress.
  eventServer.setPerformanceStatus('paused');
  reloaded = page.waitForResponse((response) => response.url().endsWith('/editor/state'));
  eventServer.publishSemanticHud({ type: 'showState', state: 'Paused', beat: 4 });
  await reloaded;
  await expect(lock).toBeVisible();
  // Idle unlocks.
  eventServer.setPerformanceStatus('idle');
  eventServer.publishSemanticHud({ type: 'showState', state: 'Idle', beat: 0 });
  await expect(lock).toBeHidden();
  await expect(page.getByTestId('perform')).toBeEnabled();
});

// A stale page — the Show started and this page has not heard — can still
// press PERFORM. The refusal says the Set is playing, so the page locks, once,
// without a second toast saying the same thing.
test('a stale page\'s PERFORM refused because the Set plays locks the editor', async ({ page }) => {
  eventServer.setPerformanceStatus('active');
  await page.getByTestId('perform').click();
  const lock = page.getByTestId('show-lock');
  await expect(lock).toBeVisible();
  await expect(page.getByTestId('editor-notice')).toBeHidden();
  expect(eventServer.performanceStatus).toBe('error');
  await page.getByTestId('show-lock-stop').click();
  await expect.poll(() => eventServer.controlBodies).toEqual([{ control: 'panic' }]);
  await expect(lock).toBeHidden();
  await expect(page.getByTestId('perform')).toBeEnabled();
});

// Review, 2026-09-22: a lock that missed the Show's ended event clears itself
// through Stop — the runtime answers control.not_running, which is not a
// refusal to show.
test('a Stop pressed after the Show already stopped says Stopped, not a refusal, and lifts the lock', async ({ page }) => {
  const lock = await openLocked(page);
  // Stopped from the HUD; this page has not heard.
  eventServer.setPerformanceStatus('complete');
  await page.getByTestId('show-lock-stop').click();
  await expect(page.getByTestId('editor-notice')).toHaveText('Stopped');
  await expect(page.getByTestId('editor-notice')).toHaveAttribute('data-tone', 'success');
  await expect(lock).toBeHidden();
  await expect(page.getByTestId('perform')).toBeEnabled();
});

// Controller ruling, 2026-09-22: a page opened while the runtime's status is
// a refused prepare's `error` over a Show that plays on starts locked — the
// runtime says the Show is in progress, whatever the status reads.
test('a page opened under a refused prepare\'s error over a playing Show starts locked', async ({ page }) => {
  eventServer.setPerformanceStatus('error', { over: 'active' });
  await page.goto('about:blank');
  await page.goto(eventServer.editorBootstrapUrl);
  await expect(page.getByTestId('editor-connection')).toHaveAttribute('data-connected', 'true');
  await expect(page.getByTestId('show-lock')).toBeVisible();
  await page.getByTestId('show-lock-stop').click();
  await expect.poll(() => eventServer.controlBodies).toEqual([{ control: 'panic' }]);
  await expect(page.getByTestId('show-lock')).toBeHidden();
});

// AB (maintainer, 2026-09-23): the Asset browser. The palette holds this Song's
// Assets and one Browse chip; the browser opens on All with a tab per Asset
// lane by number, searches within the tab, and has two doors: Browse arms
// a chip for the next lane click, an empty Clip Lane cell places at its bar.
test('the palette holds this Song\'s Assets and Browse; the browser opens on All with a tab per lane', async ({ page }) => {
  await expect(page.getByTestId('palette-assets').locator('.palette-chip')).toHaveText(['Drums Intro', 'Browse 3']);
  await page.getByTestId('chip-browse-assets').click();
  const browser = page.getByTestId('asset-browser');
  await expect(browser).toBeVisible();
  await expect(browser.locator('.asset-browser-tab')).toHaveCount(9);
  await expect(page.getByTestId('asset-browser-tab-all')).toHaveAttribute('aria-selected', 'true');
  await expect(browser.locator('.asset-browser-item')).toHaveCount(3);
  await expect(page.getByTestId('asset-browser-item-asset-audio-1:0')).toHaveAttribute('data-used', 'true');
  await expect(page.getByTestId('asset-browser-item-asset-audio-1:0').locator('.asset-browser-lane')).toHaveText('1');
  await expect(page.getByTestId('asset-browser-foot')).toHaveText('All · 3 Assets');
  await expect(page.getByTestId('asset-browser-tab-asset-audio-3')).toHaveAttribute('data-empty', 'true');
  await expect(page.getByTestId('asset-browser-search')).toBeFocused();

  await page.getByTestId('asset-browser-tab-asset-audio-2').click();
  await expect(browser.locator('.asset-browser-name')).toHaveText(['Crash One Shot']);
  await expect(page.getByTestId('asset-browser-item-asset-audio-2:0').locator('.asset-browser-lane')).toHaveCount(0);
  await expect(page.getByTestId('asset-browser-foot')).toHaveText('Lane 2 · 1 Asset');

  await page.getByTestId('asset-browser-tab-all').click();
  await page.getByTestId('asset-browser-search').fill('main');
  await expect(browser.locator('.asset-browser-name')).toHaveText(['Drums Main']);
  await expect(page.getByTestId('asset-browser-foot')).toHaveText('All · 1 match');
  await page.getByTestId('asset-browser-search').fill('zzz');
  await expect(browser.locator('.asset-browser-empty')).toContainText('Nothing in All matches');

  await page.keyboard.press('Escape');
  await expect(browser).toHaveCount(0);
  // Escape closed the browser and nothing else: no block was selected to clear.
  await expect(page.getByTestId('part-editor')).not.toHaveAttribute('data-chip-in-flight', 'true');

  // The list drops down inside the palette's Assets row, under the chips,
  // and the Assets row sits under Automation (maintainer at the rig).
  await page.getByTestId('chip-browse-assets').click();
  await expect(page.getByTestId('palette-assets-drawer').getByTestId('asset-browser')).toBeVisible();
  const rows = await page.getByTestId('palette').locator('.palette-row').evaluateAll((nodes) => nodes.map((node) => node.dataset.testid));
  expect(rows).toEqual(['palette-loops', 'palette-automation', 'palette-assets']);
  await page.getByTestId('asset-browser-close').click();
  await expect(browser).toHaveCount(0);
});

// AB (maintainer at the rig, 2026-09-23): "asset lanes stay open after asset
// removed" — a Song's Asset lives as long as a block uses it.
test('deleting the last block that uses an Asset takes its lane row and its chip away', async ({ page }) => {
  await addOpenPart(page);
  await browseAsset(page, 'asset-audio-2:0', 'asset-asset-audio-2', 1);
  await expect(page.getByTestId('palette-assets').locator('.palette-chip')).toHaveText(['Drums Intro', 'Crash One Shot', 'Browse 3']);
  await expect(page.getByTestId('lane-asset-asset-audio-2')).toBeVisible();
  const launch = partActions('new-part')[0];
  await page.getByTestId(`action-${launch.id}`).click();
  await page.keyboard.press('Delete');
  await expect.poll(() => partActions('new-part')).toHaveLength(0);
  await expect(page.getByTestId('lane-asset-asset-audio-2')).toHaveCount(0);
  await expect(page.getByTestId('palette-assets').locator('.palette-chip')).toHaveText(['Drums Intro', 'Browse 3']);
  await expect.poll(() => eventServer.history.snapshot().songs[0].assets.map(({ alias }) => alias)).toEqual(['Drums']);
});

test('a pick from Browse arms the chip, and a click on a lane cell places it', async ({ page }) => {
  await addOpenPart(page);
  await page.getByTestId('chip-browse-assets').click();
  // The panel opens over the grid and the Clip Lanes with Assets show dim.
  await expect(page.getByTestId('lane-asset-asset-audio-2')).toHaveAttribute('data-dim', 'true');
  await page.getByTestId('asset-browser-item-asset-audio-1:1').click();
  await expect(page.getByTestId('asset-browser')).toBeVisible();
  await expect(page.getByTestId('part-editor')).toHaveAttribute('data-chip-in-flight', 'true');
  await expect(page.getByTestId('chip-ghost')).toBeVisible();
  const track = page.getByTestId('lane-asset-asset-audio-1').locator('.action-track');
  await centre(track);
  const box = await track.boundingBox();
  const bars = Number(await track.evaluate((node) => node.style.getPropertyValue('--bars')));
  await page.mouse.click(box.x + 1.5 * box.width / bars, box.y + box.height / 2);
  await expect(page.getByTestId('part-editor')).not.toHaveAttribute('data-chip-in-flight', 'true');
  await expect.poll(() => partActions('new-part')).toHaveLength(1);
  expect(partActions('new-part')[0]).toMatchObject({ type: 'launchClip', bar: 2, durationBars: 3, asset: 'Drums Main' });
  // The Song now holds it, so it is a chip.
  await expect(page.getByTestId('palette-assets').locator('.palette-chip')).toHaveText(['Drums Intro', 'Drums Main', 'Browse 3']);

  // An armed chip always ends: a press anywhere that does not take it cancels
  // (review of a5363f8); the panel stays; the Browse chip closes it.
  await page.getByTestId('asset-browser-item-asset-audio-2:0').click();
  await expect(page.getByTestId('part-editor')).toHaveAttribute('data-chip-in-flight', 'true');
  await page.getByTestId('selected-part-name').click();
  await expect(page.getByTestId('part-editor')).not.toHaveAttribute('data-chip-in-flight', 'true');
  await expect(page.getByTestId('chip-ghost')).toHaveCount(0);
  expect(partActions('new-part')).toHaveLength(1);
  await expect(page.getByTestId('asset-browser')).toBeVisible();
  await page.getByTestId('chip-browse-assets').click();
  await expect(page.getByTestId('asset-browser')).toHaveCount(0);
  await expect(page.getByTestId('lane-asset-asset-audio-2')).toHaveCount(0);
});

// The maintainer at the rig, 2026-09-23: "i want the assets to be dragable — currently
// if i select an asset it just closes". A row is a chip: drag it to a lane.
test('a row dragged out of the browser lands on its lane; released elsewhere, nothing is placed and the list stays', async ({ page }) => {
  await addOpenPart(page);
  await page.getByTestId('chip-browse-assets').click();
  await dropChip(page, 'asset-browser-item-asset-audio-2:0', 'asset-asset-audio-2', 2);
  // The panel stays for the next row.
  await expect(page.getByTestId('asset-browser')).toBeVisible();
  await expect.poll(() => partActions('new-part')).toHaveLength(1);
  expect(partActions('new-part')[0]).toMatchObject({ type: 'launchClip', bar: 2, durationBars: 3, asset: 'Crash One Shot' });

  const row = page.getByTestId('asset-browser-item-asset-audio-1:1');
  const box = await row.boundingBox();
  await page.mouse.move(box.x + 20, box.y + box.height / 2);
  await page.mouse.down();
  const title = await page.getByTestId('selected-part-name').boundingBox();
  await page.mouse.move(title.x + 10, title.y + 10, { steps: 4 });
  await expect(page.getByTestId('chip-ghost')).toBeVisible();
  await page.mouse.up();
  await expect(page.getByTestId('asset-browser')).toBeVisible();
  await expect(page.getByTestId('part-editor')).not.toHaveAttribute('data-chip-in-flight', 'true');
  expect(partActions('new-part')).toHaveLength(1);
});

test('an empty Clip Lane cell opens the browser on its lane and places at that bar; another lane\'s Asset lands on its own lane', async ({ page }) => {
  await addOpenPart(page);
  const track = page.getByTestId('lane-asset-asset-audio-1').locator('.action-track');
  await centre(track);
  const box = await track.boundingBox();
  await page.mouse.click(box.x + 2.5 * box.width / 4, box.y + box.height / 2);
  await expect(page.getByTestId('asset-browser-tab-asset-audio-1')).toHaveAttribute('aria-selected', 'true');
  await expect(page.getByTestId('asset-browser-where')).toHaveText('Clip Lane 1 · bar 3');
  await expect(page.getByTestId('asset-browser').locator('.asset-browser-name')).toHaveText(['Drums Intro', 'Drums Main']);
  await page.getByTestId('asset-browser-item-asset-audio-1:1').click();
  await expect.poll(() => partActions('new-part')).toHaveLength(1);
  expect(partActions('new-part')[0]).toMatchObject({ type: 'launchClip', bar: 3, durationBars: 2, asset: 'Drums Main' });
  await page.getByTestId('asset-browser-close').click();

  // From lane 1's cell, All shows lane 2's Crash; picked, it lands on lane 2.
  // (The placed block took focus and may have scrolled: measure again.)
  await centre(track);
  const again = await track.boundingBox();
  await page.mouse.click(again.x + 0.5 * again.width / 4, again.y + again.height / 2);
  await page.getByTestId('asset-browser-tab-all').click();
  await page.getByTestId('asset-browser-item-asset-audio-2:0').click();
  await expect.poll(() => partActions('new-part')).toHaveLength(2);
  expect(partActions('new-part')[1]).toMatchObject({ type: 'launchClip', bar: 1, asset: 'Crash One Shot' });
  await expect(page.getByTestId('lane-asset-asset-audio-2')).toBeVisible();
  expect(eventServer.history.snapshot().songs[0].assets.map(({ laneId }) => laneId)).toEqual(['asset-audio-1', 'asset-audio-1', 'asset-audio-2']);
});

test('look-alike names share a dimmed prefix, and the lock closes the browser', async ({ page }) => {
  await eventServer.close();
  const entry = (lane, slot, label) => ({
    id: `asset-audio-${lane}:${slot}`, laneId: `asset-audio-${lane}`, track: `ARR-A${lane}`,
    slot, label, fileIdentitySupported: true, fileIdentity: `fixture:${lane}-${slot}`,
  });
  eventServer = await startFakeEventServer({ assetEntries: [
    entry(1, 0, 'Drums'),
    entry(1, 1, 'Funky Rock 1 Full Viscount Clap Cowbell Break Mid'),
    entry(1, 2, 'Funky Rock 1 Full Viscount SD Break Mid'),
    entry(1, 3, 'Funky Rock 1 Full Viscount SD Clap Perc Break Mid'),
    entry(2, 0, 'Funky Rock 1 Full Viscount Tom Roll'),
  ] });
  await page.goto(eventServer.editorBootstrapUrl);
  await expect(page.getByTestId('editor-connection')).toHaveAttribute('data-connected', 'true');
  await page.getByTestId('chip-browse-assets').click();
  // The four Funky Rock names are a run; Drums beside them stays whole.
  const prefixes = page.getByTestId('asset-browser').locator('.asset-browser-prefix');
  await expect(prefixes).toHaveCount(4);
  await expect(page.getByTestId('asset-browser-item-asset-audio-1:0').locator('.asset-browser-prefix')).toHaveCount(0);
  await page.getByTestId('asset-browser-tab-asset-audio-1').click();
  await expect(prefixes).toHaveCount(3);
  await expect(prefixes.first()).toHaveText('Funky Rock 1 Full Viscount ');
  await expect(page.getByTestId('asset-browser-item-asset-audio-1:2').locator('b')).toHaveText('SD Break Mid');

  await startShowWhileOpen(page);
  await expect(page.getByTestId('asset-browser')).toHaveCount(0);
});

// Series OD (maintainer, 2026-09-30): the OVERDUB chip adds notes into a MIDI
// loop's clip while it plays. It drops as one cycle of the loop recorded
// before it, snaps to whole cycles, refuses an audio Source and a REC overlap.
test('OD2: OVERDUB drops as one cycle of the loop recorded before it and resizes in whole cycles', async ({ page }) => {
  await addOpenPart(page, 16);
  const actions = () => partActions('new-part');
  // Synth A's take in Verse 1 reads back as 4 bars (the schema-1 fixture's
  // 8 is clamped to a REC length on load): one cycle is 4 bars.
  await dropChip(page, 'chip-overdubLoop', 'source-Synth', 1);
  await expect.poll(() => actions().filter(({ type }) => type === 'overdubLoop')).toHaveLength(1);
  const [overdub] = actions().filter(({ type }) => type === 'overdubLoop');
  expect(overdub).toMatchObject({ bar: 1, durationBars: 4, source: 'Synth', loop: 'Synth A' });
  const block = page.locator('.action-block[data-kind="overdubLoop"]');
  await expect(block).toHaveCount(1);
  await expect(block).toHaveText('Synth A');
  await expect(page.getByTestId('inspector')).toContainText('1 cycle · 4 bars');

  // One bar more snaps back to one cycle; four more makes two.
  await dragBlock(page, overdub.id, 1, { edge: 'end' });
  await expect.poll(() => actions().find(({ id }) => id === overdub.id).durationBars).toBe(4);
  await dragBlock(page, overdub.id, 4, { edge: 'end' });
  await expect.poll(() => actions().find(({ id }) => id === overdub.id).durationBars).toBe(8);
  await expect(page.getByTestId('inspector')).toContainText('2 cycles · 8 bars');

  // The Full Song layout (always on the page) draws it in its own kind.
  await expect(page.locator('.full-song-event[data-kind="overdubLoop"]')).toHaveCount(1);
});

test('OD2: OVERDUB refuses an audio Source and a bar under a REC, each with the reason', async ({ page }) => {
  await page.getByTestId('part-tab-verse-2').click();
  // Guitar is audio: no clip to add notes to.
  await dropChip(page, 'chip-overdubLoop', 'source-Guitar', 1);
  await expect(page.getByTestId('editor-notice')).toHaveAttribute('data-tone', 'error');
  await expect(page.getByTestId('editor-notice')).toContainText('Overdub needs a MIDI Source');
  await expect(page.locator('.action-block[data-kind="overdubLoop"]')).toHaveCount(0);
  // Verse 2 records Guitar B over its eight bars: an OVERDUB on Synth there overlaps a REC.
  await dropChip(page, 'chip-overdubLoop', 'source-Synth', 1);
  await expect(page.getByTestId('editor-notice')).toHaveAttribute('data-tone', 'error');
  await expect(page.getByTestId('editor-notice')).toContainText('leave a bar between the OVERDUB and the REC of');
  await expect(page.locator('.action-block[data-kind="overdubLoop"]')).toHaveCount(0);
  expect(partActions('verse-2').map(({ type }) => type)).toEqual(['recordLoop']);
});
