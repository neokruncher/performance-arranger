import { expect, test } from '@playwright/test';
import { templateDemoShow } from '../../core/fixtures/demo-template.js';
import { startFakeEventServer } from './fake-event-server.mjs';

// S3a: what a state frame costs the editor at a real Setlist size. The Demo
// template's two Songs become ten, Song 1 stays selected, and twenty frames
// touch only Song 10. The medians and maxima are for the ledger; the
// assertion is the one S3a makes true: the Part editor is not repainted for a
// frame that did not change it.

let eventServer;

test.afterEach(async () => {
  await eventServer?.close();
  eventServer = undefined;
});

function summary(durations) {
  const sorted = [...durations].sort((a, b) => a - b);
  const median = sorted.length ? sorted[Math.floor(sorted.length / 2)] : 0;
  return `n=${sorted.length} median=${median.toFixed(2)}ms max=${(sorted.at(-1) ?? 0).toFixed(2)}ms`;
}

test('twenty frames for Song 10 do not repaint Song 1\'s Part editor', async ({ page }) => {
  eventServer = await startFakeEventServer({ plan: templateDemoShow() });
  const plan = eventServer.history.snapshot();
  const first = plan.songs[0];
  let previousId = plan.songs.at(-1).id;
  for (let number = plan.songs.length + 1; number <= 10; number += 1) {
    const newSongId = `render-cost-song-${number}`;
    eventServer.history.execute({
      type: 'duplicateSong', songId: previousId, newSongId, name: `Song ${number}`,
    });
    previousId = newSongId;
  }
  const tenth = eventServer.history.snapshot().songs.at(-1);
  expect(eventServer.history.snapshot().songs).toHaveLength(10);

  await page.goto(eventServer.editorBootstrapUrl);
  await expect(page.getByTestId('editor-connection')).toHaveAttribute('data-connected', 'true');
  await expect(page.getByTestId(`set-song-${first.id}`)).toHaveAttribute('data-selected', 'true');
  await expect(page.getByTestId(`set-song-${tenth.id}`)).toBeVisible();
  await expect(page.getByTestId('part-editor')).toBeVisible();

  const counts = () => page.evaluate(() => ({
    render: performance.getEntriesByName('editor:render').map(({ duration }) => duration),
    partEditor: performance.getEntriesByName('editor:part-editor').length,
  }));
  const before = await counts();

  for (let frame = 1; frame <= 20; frame += 1) {
    const name = `Song 10 · frame ${frame}`;
    eventServer.history.execute({ type: 'renameSong', songId: tenth.id, name });
    eventServer.publish({ type: 'plan' });
    await expect(page.getByTestId(`set-song-${tenth.id}`)).toContainText(name);
  }

  const after = await counts();
  const frameRenders = after.render.slice(before.render.length);
  test.info().annotations.push({
    type: 'editor:render per frame, ten Songs',
    description: summary(frameRenders),
  });
  test.info().annotations.push({
    type: 'editor:part-editor paints across twenty frames',
    description: String(after.partEditor - before.partEditor),
  });
  console.log(`editor:render ${summary(frameRenders)}; part-editor paints ${after.partEditor - before.partEditor}`);
  expect(frameRenders.length).toBeGreaterThanOrEqual(20);
  expect(after.partEditor).toBe(before.partEditor);
});
