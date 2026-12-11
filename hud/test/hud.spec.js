import { expect, test } from '@playwright/test';
import { compileSong } from '../../core/compile/compile.js';
import { templateStarterShow } from '../../core/fixtures/starter-template.js';
import { overdubShow } from '../../core/fixtures/representative-12-bars.js';
import { deriveSongMap } from '../event-contract.js';
import { startFakeEventServer } from './fake-event-server.mjs';

let eventServer;

test.beforeEach(async ({ page }) => {
  eventServer = await startFakeEventServer();
  await page.goto(eventServer.bootstrapUrl);
  await expect(page.getByTestId('connection')).toHaveAttribute('data-connected', 'true');
});

test.afterEach(async () => {
  await eventServer?.close();
  eventServer = undefined;
});

// HP2 (maintainer, 2026-09-17): Restart Set clears every recorded take, so once it
// became a glyph it fires only on the same 500 ms hold as Stop and as a
// set-list jump. A tap sends nothing at all.
const holdRestartSet = async (page) => {
  const button = page.locator('[data-performance-action="reset"]');
  await button.hover();
  await page.mouse.down();
  await expect(button).toHaveAttribute('data-holding', 'true');
  await page.waitForTimeout(620);
  await page.mouse.up();
};

test('bootstrap token stays out of requests and browser storage', async ({ page }) => {
  expect(page.url()).not.toContain('#');
  const storage = await page.evaluate(() => ({
    local: { ...localStorage },
    session: { ...sessionStorage },
    hash: window.location.hash,
  }));
  expect(storage).toEqual({ local: {}, session: {}, hash: '' });
  expect(eventServer.logs.join('\n')).not.toContain(eventServer.token);
});

test('golden timeline renders every performance state', async ({ page }) => {
  // T1: a Set open prepares on its own — the setup phases put every HUD in
  // Preparing, and the one terminating event leaves it Ready.
  eventServer.sendFrame(0);
  await expect(page.getByTestId('hud')).toHaveAttribute('data-state', 'Idle');
  eventServer.publishHud({ type: 'setupMetric', beat: 0, operation: 'open', phase: 'total', status: 'started' });
  await expect(page.getByTestId('status-kicker')).toHaveText('Preparing');
  eventServer.publishHud({ type: 'preflight', beat: 0, status: 'prepared' });
  await expect(page.getByTestId('hud')).toHaveAttribute('data-state', 'Ready');
  // Maintainer, 2026-09-20: Ready has nothing to prepare for, so the prepare cell is
  // quiet and the action face is what says the one tap that matters.
  await expect(page.getByTestId('action-face')).toHaveText('START');
  await expect(page.getByTestId('status-primary')).toHaveText('');

  const observed = new Set();
  for (let index = 0; index < eventServer.timeline.frames.length; index += 1) {
    const expectedState = eventServer.sendFrame(index).performanceState;
    observed.add(expectedState);
    await expect(page.getByTestId('hud')).toHaveAttribute('data-state', expectedState);
  }
  expect([...observed].sort()).toEqual([
    'Complete',
    'CountIn',
    'Holding',
    'Idle',
    'Panic',
    'Preflight',
    'Ready',
    'Running',
    'Transitioning',
  ]);
});

// Maintainer, 2026-09-20: a warning still reaches the view — it sets how many bars
// of run-up the prepare cell's fill spans — but it is no longer PRINTED there.
// "Up next · in 2 bars / RECORD GUITAR B" was engine vocabulary in the biggest
// panel; the fill and the track's name say the same thing without words.
test('a warning reaches the view but does not print engine words on the cell', async ({ page }) => {
  eventServer.publishHud({
    type: 'warning',
    text: 'RECORD GUITAR B',
    warningBars: eventServer.timeline.warningBars,
  });
  await expect(page.getByTestId('status')).toHaveAttribute('data-cue', 'RECORD GUITAR B');
  await expect(page.getByTestId('status')).not.toContainText('Up next');
  await expect(page.getByTestId('status')).not.toContainText('RECORD GUITAR B');
  eventServer.publishHud({ type: 'cue', text: 'RECORD GUITAR B', tone: 'recording' });
  await expect(page.getByTestId('status')).toHaveAttribute('data-cue', 'RECORD GUITAR B');
});

// Maintainer, 2026-09-20: "Record and monitor take priority re colour." An authored
// cue rides the cell in its own colour on its own line and never repaints it;
// a fault still does.
test('an authored cue never repaints the cell, and an error turns it red', async ({ page }) => {
  for (const tone of ['recording', 'playing', 'queued', 'monitoring', 'stopped', 'override', 'warning']) {
    eventServer.publishHud({
      type: 'hudState',
      state: { performanceState: 'Running', cue: { kicker: 'Now', text: `Tone ${tone}`, tone } },
    });
    await expect(page.getByTestId('status')).toHaveAttribute('data-cue', `Tone ${tone}`);
    await expect(page.getByTestId('status')).not.toHaveAttribute('data-tone', tone === 'stopped' ? 'zzz' : tone);
  }
  // Only the `queued`-toned "Now" is an authored CUE block, and only that one
  // reaches the cue line.
  await expect(page.getByTestId('status-cue')).toBeHidden();
  eventServer.publishHud({
    type: 'hudState',
    state: { performanceState: 'Running', cue: { kicker: 'Now', text: 'Switch to slide', tone: 'queued' } },
  });
  await expect(page.getByTestId('status-cue')).toHaveText('Switch to slide');
  eventServer.publishHud({
    type: 'error', code: 'voice.exhausted', message: 'No loop voice available',
  });
  await expect(page.getByTestId('status')).toHaveAttribute('data-tone', 'error');
  await expect(page.getByTestId('status-kicker')).toHaveText('Error');
  await expect(page.getByTestId('status-primary')).toHaveText('No loop voice available');
  // F12d: the NOW / NEXT pills, the three strips, and the Up Next card are gone.
  await expect(page.getByTestId('now-list')).toHaveCount(0);
  await expect(page.getByTestId('next-list')).toHaveCount(0);
  await expect(page.locator('.performance-detail')).toHaveCount(0);
  await expect(page.locator('.upnext-cell')).toHaveCount(0);
  await expect(page.locator('.progress-cell')).toHaveCount(0);
});

test('native performance events drive the status line with names, never ids', async ({ page }) => {
  eventServer.publishHud({ type: 'songMap', songMap: firstLoopSongMap(100) });
  eventServer.publishHud({ type: 'state', state: 'CountIn', partId: 'build', countInBars: 1 });
  await expect(page.getByTestId('hud')).toHaveAttribute('data-state', 'CountIn');
  await expect(page.getByTestId('status-kicker')).toHaveText('Count in');
  // The part's NAME from the song map, not its id.
  await expect(page.getByTestId('status-primary')).toHaveText('Prepare Build');

  // The passage click is telemetry: no message, no toast.
  eventServer.publishHud({ type: 'captureMetronomeOn', startBeat: 0, endBeat: 12 });
  await expect(page.getByTestId('runtime-message')).toBeHidden();
  eventServer.publishHud({
    type: 'actionQueued',
    beat: 3.5,
    targetBeat: 4,
    kind: 'recordLoop',
    actionId: 'guitar-b',
    source: 'Guitar',
    loop: 'Guitar B',
    durationBars: 2,
    track: 'ARR-L2-Audio',
    sourceBankLabel: 'Scarlett Input 1',
    laneLabel: 'Guitar · Scarlett Input 1',
    slot: 0,
  });
  await expect(page.getByTestId('hud')).not.toContainText('ARR-L2-Audio');
  eventServer.publishHud({ type: 'showState', state: 'Running' });
  eventServer.publishHud({
    type: 'position',
    beat: 4,
    partId: 'build',
    partName: 'Build',
    partBar: 1,
    partBars: 8,
    nextPartName: 'Chorus',
    nextPartBars: 4,
  });
  // The queued capture went active at beat 4: the cell names the track it is
  // recording, and the secondary line names the next part.
  await expect(page.getByTestId('status-primary')).toHaveText('Guitar');
  await expect(page.getByTestId('status-kicker')).toHaveText('Recording');
  await expect(page.getByTestId('status')).toHaveAttribute('data-tone', 'recording');
  await expect(page.getByTestId('status-secondary')).toHaveText('Next: Chorus · 4 bars');
  await expect(page.getByTestId('hud')).not.toContainText('guitar-b');

  eventServer.publishHud({
    type: 'actionQueued',
    beat: 7.5,
    targetBeat: 8,
    kind: 'launchClip',
    actionId: 'drums-main',
    asset: 'Drums',
    assetLabel: 'Drums Main',
    laneLabel: 'Drums Main',
    durationBars: 4,
    track: 'ARR-A1',
    slot: 1,
  });
  await expect(page.getByTestId('hud')).not.toContainText('ARR-A1');

  // A warning is a toast; it clears on its own.
  eventServer.publishHud({ type: 'assetInventoryChanged' });
  await expect(page.getByTestId('runtime-message')).toHaveText(
    'Prerecorded Clip list changed · run Preflight again',
  );
  await expect(page.getByTestId('runtime-message')).toHaveAttribute('data-tone', 'warning');
  await expect(page.getByTestId('runtime-message')).toBeHidden({ timeout: 6_000 });

  // A transition names the target song from its map; readiness is silent.
  eventServer.publishHud({ type: 'songMap', songMap: { ...firstLoopSongMap(100), songId: 'song-b', songName: 'Second Song' } });
  eventServer.publishHud({ type: 'songTransition', from: 'song-a', to: 'song-b' });
  await expect(page.getByTestId('hud')).toHaveAttribute('data-state', 'Transitioning');
  await expect(page.getByTestId('status-primary')).toHaveText('Preparing Second Song');
  await expect(page.getByTestId('hud')).not.toContainText('song-b');
  eventServer.publishHud({ type: 'transitionPrepared', songId: 'song-b' });
  await expect(page.getByTestId('runtime-message')).toBeHidden();
  eventServer.publishHud({ type: 'captureMetronomeOff' });
  await expect(page.getByTestId('runtime-message')).toBeHidden();
});

// F12b: the secondary row keeps only the capture controls; Start, Stop,
// Reset, Continue live on the action panel and Hold/Skip leave the HUD.
// V2 (maintainer, 2026-09-07): this used to click Cancel rec and Re-record and assert
// they sent their exact commands. Both controls are removed, and Restart Song's
// send is covered by its own route test. What this guards now is what must NOT
// appear in this row — the transport faces belong to the action panel, and
// putting any of them back here is the regression to catch.
// V7 reverses part of this deliberately: Hold and Skip now live here, having
// come off the Max device panel. What must stay out is the removed capture
// pair, and the transport faces — Start, Stop/Panic and Reset belong to the
// big action panel, and putting any of them back in this row is the regression
// to catch. Continue stays out too: it is the action panel's face while Held.
test('the secondary row holds no capture commands and no transport faces', async ({ page }) => {
  eventServer.sendFrame(5);
  await expect(page.locator('[data-control="cancel"]')).toHaveCount(0);
  await expect(page.locator('[data-control="rerecord"]')).toHaveCount(0);
  await expect(page.locator('[data-control="panic"]')).toHaveCount(0);
  await expect(page.locator('[data-control="continue"]')).toHaveCount(0);
  await expect(page.locator('[data-performance-action="start"]')).toHaveCount(0);
  // PF6 (maintainer, 2026-09-08): Restart Song is the panel's terminal face and
  // Restart Set (the reset route) is a row button.
  await expect(page.locator('[data-performance-action="restart-song"]')).toHaveCount(0);
  await expect(page.locator('[data-performance-action="reset"]')).toHaveCount(1);
  // V7: Hold is expected, and its absence would be the bug.
  await expect(page.locator('[data-control="hold"]')).toHaveCount(1);
  // PFR (maintainer, 2026-09-08): Skip Section is hidden for now; it skips the
  // whole Part, recordings included, and read as "it skipped my take".
  await expect(page.locator('[data-control="skip"]')).toHaveCount(0);
});

test('primary controls follow Start, Pause/Resume, Reset, Previous, and Next workflow', async ({ page }) => {
  await eventServer.close();
  const song = (id, name) => ({
    id,
    name,
    bpm: 120,
    timeSig: { num: 4, den: 4 },
    sources: [],
    assets: [],
    parts: [{ id: `${id}-part`, name: 'Part', bars: 4, actions: [] }],
    arrangement: [`${id}-part`],
    transition: { mode: 'wait' },
  });
  eventServer = await startFakeEventServer({
    plan: {
      schemaVersion: 1,
      name: 'Transport Show',
      songs: [song('song-1', 'Song 1'), song('song-2', 'Song 2')],
    },
  });
  await page.goto(eventServer.bootstrapUrl);
  await expect(page.getByTestId('connection')).toHaveAttribute('data-connected', 'true');
  // F12b: Start and Reset are faces of the action panel; Pause and the Song
  // navigation stay as buttons.
  await expect(page.getByTestId('action-face')).toHaveText('START');
  await page.getByTestId('cue').click();
  await expect.poll(() => eventServer.performanceActions).toEqual(['start']);
  await page.locator('[data-performance-action="toggle"]').click();
  await expect(page.locator('[data-performance-action="toggle"]')).toHaveAccessibleName('Resume');
  await page.locator('[data-performance-action="toggle"]').click();
  await page.locator('[data-performance-action="next-song"]').click();
  await expect(page.getByTestId('action-face')).toHaveText('START');
  await page.getByTestId('cue').click();
  await expect.poll(() => eventServer.performanceActions).toEqual([
    'start', 'pause', 'resume', 'next-song', 'start',
  ]);
  await page.locator('[data-performance-action="previous-song"]').click();
  await expect.poll(() => eventServer.performanceActions.length).toBe(6);
  // The HUD re-syncs after a control; wait for Song 1's Ready before the
  // Complete frame so the re-sync cannot overwrite it.
  await expect(page.getByTestId('song-name')).toHaveText('Song 1');
  await expect(page.getByTestId('action-face')).toHaveText('START');
  eventServer.publishHud({ type: 'hudState', state: { performanceState: 'Complete' } });
  // PF6: the terminal face is Restart Song; Restart Set is the row button.
  await expect(page.getByTestId('action-face')).toHaveText('RESTART SONG');
  await page.getByTestId('cue').click();
  await expect.poll(() => eventServer.performanceActions).toEqual([
    'start', 'pause', 'resume', 'next-song', 'start', 'previous-song', 'restart-song',
  ]);
  await holdRestartSet(page);
  await expect.poll(() => eventServer.performanceActions).toEqual([
    'start', 'pause', 'resume', 'next-song', 'start', 'previous-song', 'restart-song', 'reset',
  ]);
});

test('a failed initial Start keeps the error visible and turns the stage face into Reset', async ({ page }) => {
  await eventServer.close();
  eventServer = await startFakeEventServer({
    performanceFailure: {
      code: 'transition.failed',
      message: 'Initial song transition failed',
      details: {
        cause: {
          code: 'transition.readback',
          message: 'Bus mute read-back failed',
          details: { track: 'ARR-Bus' },
        },
        setupMetrics: { activationMs: 1_200, phases: { provision: 800 } },
      },
    },
  });
  await page.goto(eventServer.bootstrapUrl);
  await expect(page.getByTestId('connection')).toHaveAttribute('data-connected', 'true');

  await expect(page.getByTestId('action-face')).toHaveText('START');
  await page.getByTestId('cue').click();
  await expect.poll(() => eventServer.performanceActions).toEqual(['start']);
  await expect(page.getByTestId('status-primary')).toHaveText('Initial song transition failed');
  // PF6: the recovery face is Restart Song, which clears this Song and lands Ready.
  await expect(page.getByTestId('action-face')).toHaveText('RESTART SONG');
  await expect(page.getByTestId('runtime-message')).toContainText('1.2s total setup');

  await page.getByTestId('cue').click();
  await expect.poll(() => eventServer.performanceActions).toEqual(['start', 'restart-song']);
  await expect(page.getByTestId('action-face')).toHaveText('START');
});

// E6 (maintainer at the rig, 2026-09-15): Start refused with "Prepared Sources are
// missing required input, instrument, or compatible track state" and nothing
// else — the performer was told something was wrong, not what or where, while
// the SAME payload let the editor name both.
test('a Start refused by the Source Bank names the Source and what it needs', async ({ page }) => {
  await eventServer.close();
  eventServer = await startFakeEventServer({
    performanceFailure: {
      code: 'source_preflight_stale',
      message: 'Prepared Sources are missing required input, instrument, or compatible track state',
      details: {
        recoveryAction: 'openSourceBank',
        issues: [
          { name: 'Test Label', trackAlias: 'ARR-A2', status: 'needs_input' },
          { name: 'Selector Kit Warm', trackAlias: 'ARR-M1', status: 'needs_instrument' },
        ],
      },
    },
  });
  await page.goto(eventServer.bootstrapUrl);
  await expect(page.getByTestId('connection')).toHaveAttribute('data-connected', 'true');

  await page.getByTestId('cue').click();
  await expect.poll(() => eventServer.performanceActions).toEqual(['start']);
  const message = page.getByTestId('runtime-message');
  await expect(message).toContainText('Test Label has no input to record from');
  await expect(message).toContainText('Selector Kit Warm needs an instrument');
  await expect(message).not.toContainText('compatible track state');
});

test('rejected controls preserve the HUD and show the server instruction instead of an HTTP code', async ({ page }) => {
  eventServer.sendFrame(5);
  await page.locator('[data-performance-action="previous-song"]').evaluate((button) => {
    button.disabled = false;
  });
  await page.locator('[data-performance-action="previous-song"]').click();
  await expect(page.getByTestId('runtime-message')).toContainText('Already at the first Song');
  await expect(page.getByTestId('runtime-message')).not.toContainText('409');
  await expect(page.getByTestId('song-name')).not.toHaveText('Arranger');
});

// Item 1 (maintainer, 2026-09-16): the SONG — OF — eyebrow row is gone and the count
// rides the title. HP5 (maintainer, 2026-09-17): it moved again — out of the title,
// into the column above the flashing beat square, with the current Song's
// follow action stacked beneath it ("1 of 8 over HOLD"), and it reads `1 of 8`
// rather than `1/8` so it cannot be taken for a meter or an eighth note.
test('HP5: the Song count reads in words above the beat square, over the current Song\'s follow action', async ({ page }) => {
  await expect(page.locator('.show-header .eyebrow')).toHaveCount(0);
  const count = page.getByTestId('show-position');
  // Words, never a fraction: `6/12` and `118 · 4/4` are right underneath it.
  await expect(count).toHaveText(/^\d+ of \d+$/u);
  await expect(count).not.toHaveText(/\//u);
  // Out of the title line, inside the stack.
  await expect(page.locator('.title-line').getByTestId('show-position')).toHaveCount(0);
  await expect(page.locator('.song-stack').getByTestId('show-position')).toHaveCount(1);
  // Smaller than the name, and no longer beside it.
  const name = await page.getByTestId('song-name').boundingBox();
  const box = await count.boundingBox();
  expect(box.height).toBeLessThan(name.height);

  eventServer.publishHud({ type: 'hudState', state: { show: { index: 2, total: 7, song: 'Second Song', bpm: 118 } } });
  await expect(count).toHaveText('2 of 7');
});

// HP5 (maintainer, 2026-09-17): "at transport align with the left of yellow status
// box", and "put live indicator above montior area so room for longer
// warnings as they appear". Both are done by making the header and the top row
// rows of ONE grid, each subgridding its columns — so these are not matched by
// eye, they are the same column, and the test asserts equality rather than a
// tolerance. The connection label is the reason for the second half: it also
// carries `Authorization required` and `Connection error` (hud.js), and
// between the title and the transport a long one shoved the transport sideways.
for (const viewport of [{ width: 1920, height: 1080 }, { width: 1512, height: 982 }]) {
  test(`HP5: the header shares the top row's columns at ${viewport.width}x${viewport.height}`, async ({ page }) => {
    await page.setViewportSize(viewport);
    eventServer.sendFrame(5);
    eventServer.publishHud({ type: 'songMap', songMap: firstLoopSongMap(118) });
    await expect(page.getByTestId('song-layout')).toBeVisible();

    const columns = await page.evaluate(() => {
      const left = (sel) => document.querySelector(sel).getBoundingClientRect().left;
      return {
        title: left('.title-line'),
        panel: left('[data-testid="cue"]'),
        stack: left('.song-stack'),
        beat: left('[data-testid="beat-cell"]'),
        transport: left('.header-transport'),
        status: left('[data-testid="status"]'),
        live: left('.connection'),
        rail: left('[data-testid="monitor-rail"]'),
      };
    });
    expect(columns.title).toBe(columns.panel);
    expect(columns.stack).toBe(columns.beat);
    expect(columns.transport).toBe(columns.status);
    expect(columns.live).toBe(columns.rail);

    // The connection is out of the transport cluster, so a long warning can
    // never move a transport button.
    await expect(page.locator('.header-transport .connection')).toHaveCount(0);
    await expect(page.locator('.show-header > .connection')).toHaveCount(1);
    const before = await page.locator('[data-performance-action="reset"]').boundingBox();
    await page.locator('.connection strong').evaluate((element) => {
      element.textContent = 'Authorization required';
    });
    const after = await page.locator('[data-performance-action="reset"]').boundingBox();
    expect(after.x).toBe(before.x);
    // And it stays inside the rail's column rather than spilling left.
    const warned = await page.locator('.connection').boundingBox();
    const rail = await page.getByTestId('monitor-rail').boundingBox();
    expect(warned.x).toBeGreaterThanOrEqual(rail.x - 1);
    expect(warned.x + warned.width).toBeLessThanOrEqual(rail.x + rail.width + 1);
  });
}

// Item 1 (maintainer, 2026-09-16): "its really just for performaer orientation" —
// the controls row is a thin strip and the height it gives up goes to the song
// map. 255px before; the maintainer chose the ~116px option of three rendered.
for (const viewport of [{ width: 1920, height: 1080 }, { width: 1512, height: 982 }]) {
  test(`item 1: the controls row is a thin orientation strip at ${viewport.width}x${viewport.height}`, async ({ page }) => {
    await page.setViewportSize(viewport);
    eventServer.sendFrame(5);
    eventServer.publishHud({ type: 'songMap', songMap: firstLoopSongMap(118) });
    await expect(page.getByTestId('song-layout')).toBeVisible();
    const row = await page.locator('.top-row').boundingBox();
    expect(row.height).toBeLessThanOrEqual(140);

    // The rail was the floor, not the cue panel: seven MIDI cells stacked in
    // one column pinned the row at 255px. Two across, and every cell must
    // still sit inside the rail.
    const rail = await page.getByTestId('monitor-rail').boundingBox();
    const cells = await page.locator('.monitor-cell').evaluateAll((nodes) => nodes
      .map((node) => node.getBoundingClientRect().bottom));
    expect(Math.max(...cells)).toBeLessThanOrEqual(rail.y + rail.height + 1);
    expect(cells.length).toBeGreaterThan(6);

    // Two CSS rules were dead because an equally specific rule came later and
    // won. Both were harmless at the old sizes and wrong at these, so they are
    // asserted rather than trusted: the beat square keeps a real width, and
    // the rail's column label is smaller than an ordinary cell label.
    const beat = await page.getByTestId('beat-cell').boundingBox();
    expect(beat.width).toBeGreaterThanOrEqual(100);
    const fonts = await page.evaluate(() => {
      const size = (sel) => parseFloat(getComputedStyle(document.querySelector(sel)).fontSize);
      return { rail: size('.monitor-column-label'), setList: size('.set-list .cell-label') };
    });
    expect(fonts.rail).toBeLessThan(fonts.setList);
  });
}

// Item 1 (maintainer, 2026-09-16): ONE line, always — it shrinks to fit rather than
// wrapping to a second row. 1512 is the laptop built-in and 1920 the external;
// The maintainer performs on both, and the narrow one sets the button size.
for (const viewport of [{ width: 1920, height: 1080 }, { width: 1512, height: 982 }]) {
  test(`item 1: the transport is one line at ${viewport.width}x${viewport.height}`, async ({ page }) => {
    await page.setViewportSize(viewport);
    eventServer.sendFrame(5);
    const tops = await page.locator('.header-transport .controls button').evaluateAll((buttons) => [
      ...new Set(buttons
        .filter((button) => button.getBoundingClientRect().height > 0)
        .map((button) => Math.round(button.getBoundingClientRect().top))),
    ]);
    expect(tops).toHaveLength(1);
    // HP2 (maintainer, 2026-09-17): the tempo box that used to sit at the far end is
    // gone and its width went to this line, so what the line must now stay
    // inside is the header itself.
    const controls = await page.locator('.header-transport .controls').boundingBox();
    const header = await page.locator('.show-header').boundingBox();
    expect(controls.x + controls.width).toBeLessThanOrEqual(header.x + header.width + 1);
  });
}

// Item 1 (maintainer, 2026-09-16): HEAR TAKE is the only control that comes and goes
// with state. On one line its collapse would shove every other button sideways
// mid-show, so it reserves its slot instead — "nothing moves".
test('item 1: HEAR TAKE reserves its slot, so no other control moves between Running and Complete', async ({ page }) => {
  const listen = page.getByTestId('listen-take');
  const reset = page.locator('[data-performance-action="reset"]');
  const pause = page.locator('[data-performance-action="toggle"]');

  eventServer.publishHud({ type: 'hudState', state: { performanceState: 'Running' } });
  await expect(listen).toBeHidden();
  const resetRunning = await reset.boundingBox();
  const pauseRunning = await pause.boundingBox();
  // Hidden, but still holding its geometry: it has a box, unlike a collapsed
  // element, and it is out of the tab order and the accessibility tree.
  const reservedBox = await listen.evaluate((node) => node.getBoundingClientRect().width);
  expect(reservedBox).toBeGreaterThan(0);
  await expect(listen).toHaveAttribute('aria-hidden', 'true');
  await expect(listen).toBeDisabled();

  eventServer.publishHud({
    type: 'hudState',
    state: { performanceState: 'Complete', take: { name: 'Northern Lights take 1', listening: false } },
  });
  await expect(listen).toBeVisible();
  const resetComplete = await reset.boundingBox();
  const pauseComplete = await pause.boundingBox();
  expect(Math.abs(resetComplete.x - resetRunning.x)).toBeLessThan(1);
  expect(Math.abs(pauseComplete.x - pauseRunning.x)).toBeLessThan(1);
});

// F12e put the controls in the top row by the BPM; item 1 (maintainer, 2026-09-16)
// lifts them into the header line itself. What F12e was protecting still
// holds: they are above the song strip, and nothing sits under it.
test('item 1: the secondary controls live in the header line, not the top row, and there is no footer', async ({ page }) => {
  await expect(page.locator('.show-header .controls')).toHaveCount(1);
  await expect(page.locator('.show-header').getByTestId('connection')).toHaveCount(1);
  await expect(page.locator('.top-row .controls')).toHaveCount(0);
  await expect(page.locator('footer')).toHaveCount(0);
});

for (const viewport of [{ width: 1280, height: 800 }, { width: 1024, height: 768 }]) {
  test(`the song strip reaches the bottom of a ${viewport.width}x${viewport.height} viewport`, async ({ page }) => {
    await page.setViewportSize(viewport);
    eventServer.sendFrame(5);
    eventServer.publishHud({ type: 'songMap', songMap: firstLoopSongMap(118) });
    const layout = page.getByTestId('song-layout');
    await expect(layout).toBeVisible();
    const box = await layout.boundingBox();
    const padding = await page.evaluate(() => parseFloat(getComputedStyle(document.body).paddingBottom));
    expect(box.y + box.height).toBeGreaterThanOrEqual(viewport.height - padding - 1);
    const controls = await page.locator('.header-transport .controls').boundingBox();
    expect(controls.y + controls.height).toBeLessThanOrEqual(box.y);
  });
}

for (const viewport of [
  { name: 'hud-1080p.png', width: 1920, height: 1080 },
  { name: 'hud-13-inch.png', width: 1280, height: 800 },
]) {
  test(`matches the ${viewport.width}x${viewport.height} screenshot baseline`, async ({ page }) => {
    await page.setViewportSize({ width: viewport.width, height: viewport.height });
    eventServer.sendFrame(5);
    // A beat-less songMap renders the full-song layout statically (no clock
    // anchor, so no playhead motion) — the baseline captures the F8a strip,
    // and (maintainer, 2026-09-25) the lane naming its track.
    eventServer.publishHud({
      type: 'songMap',
      songMap: { ...firstLoopSongMap(118), sourceTracks: { Guitar: 'ARR-S1-Audio' } },
    });
    // Maintainer, 2026-09-20: put a take in flight so the baseline carries the
    // prepare cell doing its job — the track's name on solid red — rather
    // than the quiet cell a paused frame leaves.
    eventServer.publishHud({
      type: 'hudState',
      state: {
        performanceState: 'Running',
        now: [{
          label: 'Guitar B', source: 'Guitar', status: 'Recording',
          tone: 'recording', actionKey: 'guitar-b', kind: 'recordLoop',
        }],
      },
    });
    await expect(page.getByTestId('status-primary')).toHaveText('Guitar');
    await expect(page.getByTestId('song-layout')).toBeVisible();
    await expect(page).toHaveScreenshot(viewport.name, {
      animations: 'disabled',
      fullPage: true,
    });
  });
}

// Maintainer, 2026-09-25/30: a Source lane names the track it plays on, the way the
// rail does, and its label is its mute — offered only while a Song plays,
// pressed only when the runtime reports it.
test('a Source lane names its track and its label mutes the lane', async ({ page }) => {
  eventServer.publishHud({
    type: 'songMap',
    songMap: { ...firstLoopSongMap(118), sourceTracks: { Guitar: 'ARR-S5-MIDI' } },
  });
  const label = page.locator('[data-lane-mute="Guitar"]');
  await expect(label.locator('.lane-meta')).toHaveText('M5');
  await expect(label.locator('.lane-name')).toHaveText('Guitar');
  await expect(label).toBeDisabled();
  await expect(page.locator('[data-lane-mute="Hit"]')).toHaveCount(0);

  eventServer.sendFrame(5);
  await expect(label).toBeEnabled();
  await label.click();
  await expect.poll(() => eventServer.controlBodies.at(-1)).toEqual(
    { control: 'laneMute', source: 'Guitar', muted: true },
  );
  await expect(label).toHaveAttribute('aria-pressed', 'true');
  await expect(label.locator('.lane-meta')).toHaveText('M5 \u00b7 Muted');
  await expect(page.locator('.layout-track[data-lane="Guitar"]')).toHaveClass(/lane-muted/u);

  await label.click();
  await expect.poll(() => eventServer.controlBodies.at(-1)).toEqual(
    { control: 'laneMute', source: 'Guitar', muted: false },
  );
  await expect(label).toHaveAttribute('aria-pressed', 'false');
  await expect(page.locator('.layout-track[data-lane="Guitar"]')).not.toHaveClass(/lane-muted/u);
});

// S3R walk (maintainer, 2026-09-11): the song map's rows are sized, not stretched:
// Parts and Click thin, each Source lane twice that, the ruler hugging its
// numbers with no label and no gap, and no second song title (the HUD's
// header already names the Song). Many Sources shrink to fit, all visible.
test('S3R walk: the song map sizes its rows, drops its title and Bars label, and fits every lane', async ({ page }) => {
  await page.setViewportSize({ width: 1920, height: 1080 });
  eventServer.sendFrame(5);
  eventServer.publishHud({ type: 'songMap', songMap: firstLoopSongMap(118) });
  await expect(page.getByTestId('song-layout')).toBeVisible();
  const box = (locator) => locator.evaluate((node) => {
    const rect = node.getBoundingClientRect();
    return { top: rect.top, bottom: rect.bottom, height: rect.height };
  });
  await expect(page.getByTestId('layout-title')).toHaveCount(0);
  await expect(page.locator('.layout-row-label', { hasText: /^Bars$/u })).toHaveCount(0);
  const ruler = await box(page.getByTestId('layout-ruler'));
  const parts = await box(page.getByTestId('layout-parts'));
  const click = await box(page.getByTestId('layout-click'));
  const lane = await box(page.locator('.layout-track[data-lane]').first());
  expect(parts.top - ruler.bottom).toBeLessThan(10);
  expect(Math.abs(parts.height - click.height)).toBeLessThan(1);
  // S3R sized a lane at exactly twice a thin row. Item 1 (maintainer, 2026-09-16)
  // separates their ceilings: the block is now large enough that holding the
  // 2:1 ratio would give PARTS and CLICK 75px each to draw one flat bar. A
  // thin row therefore caps low and a lane caps high — about 5:1 when both are
  // at their maximum — and what S3R was protecting still holds: the thin rows
  // stay thin, and a lane is never smaller than two of them.
  expect(parts.height).toBeLessThanOrEqual(32);
  expect(lane.height).toBeGreaterThanOrEqual(2 * parts.height);
  // Capped, not filling: unconditional filling gave a one-Source Song a single
  // 459px slab, so a lane stops at --layout-lane-max (about 146px at this
  // height) and a sparse Song leaves the remainder unspent beneath it. That
  // trade is the maintainer's, made after seeing the slab.
  expect(lane.height).toBeGreaterThan(48);
  expect(lane.height).toBeLessThanOrEqual(152);

  // Twenty Sources: every lane stays inside the panel, each shrunk alike.
  // HP3 (2026-09-17): 22, not 21 — the Song's one Asset has a lane of its own
  // now, and it shrinks with the rest.
  const many = firstLoopSongMap(118);
  many.markers = [...many.markers, ...Array.from({ length: 20 }, (_, index) => ({
    partIndex: 1, partId: 'capture', kind: 'playLoop', bar: 1, songBar: 3, durationBars: 2,
    source: `Source ${index + 1}`, loop: `Source ${index + 1} A`,
  }))];
  eventServer.publishHud({ type: 'songMap', songMap: { ...many, songId: 'many' } });
  await expect(page.locator('.layout-track[data-lane]')).toHaveCount(22);
  const panel = await box(page.getByTestId('song-layout'));
  const lanes = await page.locator('.layout-track[data-lane]').evaluateAll((nodes) => nodes.map((node) => {
    const rect = node.getBoundingClientRect();
    return { bottom: rect.bottom, height: rect.height };
  }));
  expect(lanes.at(-1).bottom).toBeLessThanOrEqual(panel.bottom);
  expect(Math.max(...lanes.map(({ height }) => height)) - Math.min(...lanes.map(({ height }) => height))).toBeLessThan(1);
  expect(lanes[0].height).toBeLessThan(lane.height);
  expect(lanes[0].height).toBeGreaterThanOrEqual(10);
});

// HP4 (proved 2026-09-17 in `device/src/hud-state.test.js`, then fixed): the
// lane is IDENTIFIED by the Source's alias and LABELLED by the one name it
// shows (T6). Renaming the Bank card changes what the editor shows and not the
// alias, so the editor said `Guitar` while the lane still said `Loop 1`. The
// map now carries `sourceName` when the two differ; this is the HUD half.
test('HP4: a lane is labelled by the name its Source shows and still identified by the alias', async ({ page }) => {
  const map = firstLoopSongMap(118);
  map.markers = map.markers.map((marker) => (
    marker.source === 'Guitar' ? { ...marker, sourceName: 'Telecaster' } : marker
  ));
  eventServer.publishHud({ type: 'songMap', songMap: map });
  await expect(page.getByTestId('song-layout')).toBeVisible();

  // Labelled by what the Source shows.
  await expect(page.locator('.layout-row-label', { hasText: /^Telecaster$/u })).toHaveCount(1);
  await expect(page.locator('.layout-row-label', { hasText: /^Guitar$/u })).toHaveCount(0);
  // Identified by the alias, which is what everything else refers to.
  await expect(page.locator('[data-lane="Guitar"]')).toHaveCount(1);
  await expect(page.locator('[data-lane="Telecaster"]')).toHaveCount(0);
  // The blocks read the shown name too, where they fall back to it.
  // Maintainer, 2026-09-20: printed as the take alone; the verb is spoken only.
  await expect(page.locator('.layout-block.record')).toHaveText('Guitar A');
  await expect(page.locator('.layout-block.record')).toHaveAttribute('aria-label', 'Record Guitar A');

  // With no `sourceName` the alias is the label, which is every Song whose
  // Bank card was never renamed.
  eventServer.publishHud({ type: 'songMap', songMap: { ...firstLoopSongMap(118), songId: 'plain' } });
  await expect(page.locator('.layout-row-label', { hasText: /^Guitar$/u })).toHaveCount(1);
  await expect(page.locator('[data-lane="Guitar"]')).toHaveCount(1);
});

// HP3 (found 2026-09-17 answering the maintainer's "do we always onnly have 1 asset
// lane?", proved the same day, fixed here): one shared `Assets` row drew every
// Asset at absolute positions inside it, so two Assets sounding at the same
// bar occupied the same pixels and only the last one painted was visible.
// Nothing warned. This is the exact fixture that proved it — `Hit 1` and
// `Pad Swell` both launching at bar 3 for two bars, plus a `Crash` one-shot at
// bar 4, which drew all three at `top: 429` with the first two at identical
// `left: 592, right: 1004`.
const collidingAssetsSongMap = () => ({
  songId: 'assets', songName: 'Assets', bpm: 120,
  timeSig: { num: 4, den: 4 }, barBeats: 4, totalBars: 8,
  parts: [{ id: 'p1', name: 'Part 1', occurrence: 1, bars: 8, startBar: 1 }],
  markers: [
    { partIndex: 0, partId: 'p1', kind: 'launchClip', bar: 3, songBar: 3, asset: 'hit', label: 'Hit 1', durationBars: 2 },
    { partIndex: 0, partId: 'p1', kind: 'launchClip', bar: 3, songBar: 3, asset: 'pad', label: 'Pad Swell', durationBars: 2 },
    { partIndex: 0, partId: 'p1', kind: 'triggerOneShot', bar: 4, songBar: 4, asset: 'crash', label: 'Crash' },
  ],
});

test('HP3: two Assets sounding at the same bar each get a lane, and no two Asset blocks share pixels', async ({ page }) => {
  eventServer.publishHud({ type: 'songMap', songMap: collidingAssetsSongMap() });
  await expect(page.getByTestId('song-layout')).toBeVisible();

  // A lane each, named for the Asset, in the order the Song mentions them.
  await expect(page.locator('[data-lane-kind="asset"]')).toHaveCount(3);
  await expect(page.locator('[data-lane-kind="asset"] .layout-block.asset')).toHaveCount(3);
  await expect(page.locator('.layout-row-label', { hasText: /^Assets$/u })).toHaveCount(0);
  const labels = await page.locator('[data-lane-kind="asset"]')
    .evaluateAll((nodes) => nodes.map((node) => node.dataset.lane));
  expect(labels).toEqual(['hit', 'pad', 'crash']);

  // The bug itself: `Pad Swell` covered `Hit 1` completely. No pair of Asset
  // blocks may overlap in both axes now.
  const boxes = await page.locator('.layout-block.asset').evaluateAll((nodes) => nodes
    .map((node) => {
      const rect = node.getBoundingClientRect();
      return { label: node.textContent.trim(), left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom };
    }));
  expect(boxes).toHaveLength(3);
  for (const [a, b] of [[0, 1], [0, 2], [1, 2]]) {
    const overlaps = boxes[a].left < boxes[b].right && boxes[b].left < boxes[a].right
      && boxes[a].top < boxes[b].bottom && boxes[b].top < boxes[a].bottom;
    expect(overlaps, `${boxes[a].label} overlaps ${boxes[b].label}`).toBe(false);
  }
  // Hit 1 and Pad Swell still start and end together — the fix is that they
  // are on different rows, not that their bars were moved.
  expect(Math.round(boxes[0].left)).toBe(Math.round(boxes[1].left));
  expect(Math.round(boxes[0].right)).toBe(Math.round(boxes[1].right));
  expect(boxes[0].top).not.toBe(boxes[1].top);
});

// HP3: rows cost height, and height is what the maintainer's "always see all tracks"
// invariant spends. The worst case the HUD can be handed is the whole rig
// plus several Assets, so it is measured rather than argued about.
for (const viewport of [{ width: 1920, height: 1080 }, { width: 1512, height: 982 }]) {
  test(`HP3: the full rig plus three Assets shows all thirteen lanes at ${viewport.width}x${viewport.height}`, async ({ page }) => {
    await page.setViewportSize(viewport);
    const sources = [
      'ARR-S1-Audio', 'ARR-S2-Audio', 'ARR-S3-Audio', 'ARR-S4-Audio',
      'ARR-S1-MIDI', 'ARR-S2-MIDI', 'ARR-S3-MIDI', 'ARR-S4-MIDI', 'ARR-S5-MIDI', 'ARR-S6-MIDI',
    ];
    const map = collidingAssetsSongMap();
    map.totalBars = 16;
    map.parts = [{ id: 'p1', name: 'Verse', occurrence: 1, bars: 16, startBar: 1 }];
    map.markers = [
      ...sources.flatMap((source, index) => [
        { partIndex: 0, partId: 'p1', kind: 'recordLoop', bar: 1 + index, songBar: 1 + index, source, loop: `${source} Loop 1`, durationBars: 2 },
        { partIndex: 0, partId: 'p1', kind: 'playLoop', bar: 3 + index, songBar: 3 + index, source, loop: `${source} Loop 1` },
      ]),
      ...map.markers,
    ];
    eventServer.sendFrame(5);
    eventServer.publishHud({ type: 'songMap', songMap: map });
    await expect(page.getByTestId('song-layout')).toBeVisible();
    await expect(page.locator('[data-lane-kind="source"]')).toHaveCount(10);
    await expect(page.locator('[data-lane-kind="asset"]')).toHaveCount(3);

    const lanes = await page.evaluate(() => {
      const grid = document.querySelector('.layout-grid').getBoundingClientRect();
      const tracks = [...document.querySelectorAll('.layout-track')];
      return {
        escaped: tracks.filter((track) => track.getBoundingClientRect().bottom > grid.bottom + 1).length,
        heights: [...document.querySelectorAll('[data-lane-kind]')]
          .map((track) => track.getBoundingClientRect().height),
      };
    });
    // `.layout-grid` is `overflow: hidden`, so a row past the bottom is a
    // track the performer cannot see.
    expect(lanes.escaped).toBe(0);
    expect(lanes.heights).toHaveLength(13);
    // Shrunk alike, and off the 10px floor: an Asset lane is as readable as a
    // Source lane or the change bought nothing.
    expect(Math.max(...lanes.heights) - Math.min(...lanes.heights)).toBeLessThan(1);
    expect(Math.min(...lanes.heights)).toBeGreaterThan(10);
  });
}

// Item 1 (maintainer, 2026-09-17): "show me a full song wiht all lanes present".
// Every row the HUD can draw at once — ruler, Parts, Click, one lane per
// Source for the whole rig profile (four audio, six MIDI) and Assets — must
// all be visible at both of the maintainer's widths. This is the case his invariant
// ("i want to always see all tracks") is really about, and the one where the
// lane cap never binds because there is no spare height to cap.
for (const viewport of [{ width: 1920, height: 1080 }, { width: 1512, height: 982 }]) {
  test(`item 1: a full-rig Song shows every lane at ${viewport.width}x${viewport.height}`, async ({ page }) => {
    await page.setViewportSize(viewport);
    const sources = [
      'ARR-S1-Audio', 'ARR-S2-Audio', 'ARR-S3-Audio', 'ARR-S4-Audio',
      'ARR-S1-MIDI', 'ARR-S2-MIDI', 'ARR-S3-MIDI', 'ARR-S4-MIDI', 'ARR-S5-MIDI', 'ARR-S6-MIDI',
    ];
    const markers = sources.flatMap((source, index) => [
      { partIndex: 0, partId: 'p1', kind: 'recordLoop', bar: 1 + index, songBar: 1 + index, source, loop: `${source} Loop 1`, durationBars: 2 },
      { partIndex: 0, partId: 'p1', kind: 'playLoop', bar: 3 + index, songBar: 3 + index, source, loop: `${source} Loop 1` },
    ]);
    markers.push({ partIndex: 1, partId: 'p2', kind: 'launchClip', bar: 1, songBar: 13, asset: 'Hit', label: 'Hit 1', durationBars: 1 });
    eventServer.sendFrame(5);
    eventServer.publishHud({
      type: 'songMap',
      songMap: {
        songId: 'full', songName: 'Full', bpm: 120, timeSig: { num: 4, den: 4 }, barBeats: 4, totalBars: 16,
        parts: [
          { id: 'p1', name: 'Verse', occurrence: 1, bars: 12, startBar: 1 },
          { id: 'p2', name: 'Chorus', occurrence: 1, bars: 4, startBar: 13 },
        ],
        markers,
      },
    });
    await expect(page.getByTestId('song-layout')).toBeVisible();
    await expect(page.locator('[data-lane-kind="source"]')).toHaveCount(sources.length);
    // HP3: the shared `Assets` row is gone; the Asset has a lane under its own
    // name, so there is nothing called "Assets" to find.
    await expect(page.locator('[data-lane-kind="asset"]')).toHaveCount(1);
    await expect(page.locator('.layout-row-label', { hasText: /^Assets$/u })).toHaveCount(0);
    await expect(page.locator('.layout-row-label', { hasText: /^Hit 1$/u })).toHaveCount(1);

    // Nothing may fall out of the grid: it is `overflow: hidden`, so a row
    // past the bottom is a track the performer cannot see.
    const escaped = await page.evaluate(() => {
      const grid = document.querySelector('.layout-grid').getBoundingClientRect();
      return [...document.querySelectorAll('.layout-track')]
        .filter((track) => track.getBoundingClientRect().bottom > grid.bottom + 1).length;
    });
    expect(escaped).toBe(0);
    // Every lane the same height, and none collapsed to the 10px floor.
    const heights = await page.locator('.layout-track[data-lane]').evaluateAll((nodes) => nodes
      .map((node) => Math.round(node.getBoundingClientRect().height)));
    expect(Math.max(...heights) - Math.min(...heights)).toBeLessThanOrEqual(1);
    expect(Math.min(...heights)).toBeGreaterThan(20);
    // The page itself never scrolls; the strip fits the viewport.
    const scrolls = await page.evaluate(() => document.documentElement.scrollHeight > window.innerHeight);
    expect(scrolls).toBe(false);
  });
}

// F8a fixture: the mock's First Loop song — a capture song with one record
// window, its lead-in click, playback to the end, and one Outro asset hit.
// Song bar 1 begins at beat 4 (one 4/4 count-in bar).
const firstLoopSongMap = (bpm = 100) => ({
  songId: 'first-loop',
  songName: 'First Loop',
  bpm,
  timeSig: { num: 4, den: 4 },
  barBeats: 4,
  totalBars: 10,
  parts: [
    { id: 'intro', name: 'Intro', occurrence: 1, bars: 2, startBar: 1 },
    { id: 'capture', name: 'Capture', occurrence: 1, bars: 4, startBar: 3 },
    { id: 'build', name: 'Build', occurrence: 1, bars: 2, startBar: 7 },
    { id: 'outro', name: 'Outro', occurrence: 1, bars: 2, startBar: 9 },
  ],
  markers: [
    {
      partIndex: 1, partId: 'capture', kind: 'recordLoop', bar: 1, songBar: 3,
      source: 'Guitar', loop: 'Guitar A', durationBars: 2,
    },
    {
      partIndex: 1, partId: 'capture', kind: 'playLoop', bar: 3, songBar: 5,
      source: 'Guitar', loop: 'Guitar A',
    },
    {
      partIndex: 3, partId: 'outro', kind: 'launchClip', bar: 1, songBar: 9,
      asset: 'Hit', label: 'Hit 1', durationBars: 1,
    },
  ],
  // The lead-in bar and the take (Lead-in + first record).
  clickWindows: [{ startBar: 2, bars: 3 }],
});

const firstLoopFrame = (bpm, beat, state) => ({
  type: 'hudState',
  beat,
  state: {
    show: { index: 1, total: 1, song: 'First Loop', bpm },
    songMap: firstLoopSongMap(bpm),
    ...state,
  },
});

test('songMap renders the mini full-song layout with parts, click, lane, and asset rows', async ({ page }) => {
  await expect(page.getByTestId('song-layout')).toBeHidden();
  eventServer.publishHud(firstLoopFrame(100, 16, {
    performanceState: 'Paused',
    part: { name: 'Capture', bar: 2, bars: 4, index: 1, startBeat: 12 },
  }));
  const layout = page.getByTestId('song-layout');
  await expect(layout).toBeVisible();
  const parts = layout.locator('.layout-block.part');
  await expect(parts).toHaveCount(4);
  await expect(parts.nth(0)).toHaveText('Intro');
  await expect(parts.nth(1)).toHaveAttribute('data-start-bar', '3');
  await expect(parts.nth(1)).toHaveAttribute('data-bars', '4');
  const record = layout.locator('.layout-block.record');
  await expect(record).toHaveText('Guitar A');
  await expect(record).toHaveAttribute('aria-label', 'Record Guitar A');
  await expect(record).toHaveAttribute('data-start-bar', '3');
  await expect(record).toHaveAttribute('data-bars', '2');
  const play = layout.locator('.layout-block.play');
  await expect(play).toContainText('Guitar A');
  await expect(play).toHaveAttribute('aria-label', 'Play Guitar A');
  await expect(play).toHaveAttribute('data-start-bar', '5');
  await expect(play).toHaveAttribute('data-bars', '6');
  // Maintainer, 2026-09-18: the Click row draws the runtime's windows from the song
  // map — here the lead-in bar and the two-bar take (Lead-in + first record).
  const click = layout.locator('.layout-block.click');
  await expect(click).toHaveAttribute('data-start-bar', '2');
  await expect(click).toHaveAttribute('data-bars', '3');
  const asset = layout.locator('.layout-block.asset');
  await expect(asset).toHaveText('Hit 1');
  await expect(asset).toHaveAttribute('data-start-bar', '9');
  await expect(layout.locator('[data-lane="Guitar"]')).toHaveCount(1);
  await expect(page.getByTestId('layout-caption')).toContainText('bar 4 of 10');
  await expect(page.getByTestId('playhead')).toBeVisible();
});

test('the playhead and part fill advance beat-smooth between frames without new events', async ({ page }) => {
  eventServer.publishHud(firstLoopFrame(240, 12, {
    performanceState: 'Running',
    part: { name: 'Capture', bar: 1, bars: 4, index: 1, startBeat: 12 },
  }));
  await expect(page.getByTestId('playhead')).toBeVisible();
  const playheadX = async () => (await page.getByTestId('playhead').boundingBox()).x;
  const first = await playheadX();
  await expect.poll(playheadX, { timeout: 5_000 }).toBeGreaterThan(first + 5);
});

test('timestamped transport samples converge through delay and jitter without snap-back', async ({ page }) => {
  eventServer.publishSemanticHud(firstLoopFrame(120, 8, {
    performanceState: 'Running',
    part: { name: 'Intro', bar: 2, bars: 2, index: 0, startBeat: 0 },
  }));
  eventServer.publishTransportClock({ beat: 8, observedAtUnixMs: Date.now() - 120 });
  const beat = async () => Number(await page.getByTestId('hud').getAttribute('data-clock-beat'));
  await expect.poll(beat).toBeGreaterThanOrEqual(8.2);
  const first = await beat();

  eventServer.publishSemanticHud({ type: 'cue', beat: 0, cue: {
    kicker: 'Semantic timestamp', text: 'must not reset transport', tone: 'queued',
  } });
  await new Promise((resolve) => setTimeout(resolve, 40));
  const afterSemanticEvent = await beat();
  expect(afterSemanticEvent).toBeGreaterThanOrEqual(first);

  eventServer.publishTransportClock({ beat: 100, observedAtUnixMs: Date.now() - 500 });
  eventServer.publishTransportClock({ beat: 8.2, observedAtUnixMs: Date.now() });
  await new Promise((resolve) => setTimeout(resolve, 80));
  const afterJitter = await beat();
  expect(afterJitter).toBeGreaterThanOrEqual(afterSemanticEvent);
  expect(afterJitter).toBeLessThan(20);

  eventServer.publishHud({ type: 'showState', state: 'Holding', beat: 8.4 });
  await expect(page.getByTestId('hud')).toHaveAttribute('data-state', 'Holding');
  await expect.poll(beat).toBeCloseTo(8.4, 2);
  const frozen = await beat();
  await new Promise((resolve) => setTimeout(resolve, 150));
  expect(await beat()).toBeCloseTo(frozen, 6);

  eventServer.publishTransportClock({
    beat: 0,
    observedAtUnixMs: Date.now(),
    discontinuity: 'reset',
  });
  await expect.poll(beat).toBeLessThan(0.05);
});

// PF6 (maintainer, 2026-09-08): the beat square carries only the bar fraction; the
// count-in numeral lives on the status line, and the amber lamp has no words.
test('show count-in drives the beat-locked countdown on the status line and an amber lamp with no words', async ({ page }) => {
  eventServer.publishHud(firstLoopFrame(6, 0, {
    performanceState: 'CountIn',
    part: { name: 'Intro', bar: 0, bars: 2, index: 0, startBeat: 4 },
    cue: { kicker: 'Count in', text: 'First Loop begins', tone: 'imminent' },
  }));
  await expect(page.getByTestId('status-kicker')).toHaveText('Count in');
  await expect(page.getByTestId('status-primary')).toHaveText('4 · First Loop begins');
  await expect(page.getByTestId('beat-cell')).toHaveAttribute('data-mode', 'ready');
  await expect(page.getByTestId('beat-countdown')).toHaveCount(0);
  await expect(page.getByTestId('beat-mode')).toHaveCount(0);
  await expect(page.getByTestId('beat-cell')).not.toContainText(/GET READY|REC|PLAYING|BEAT/u);
});

test('a capture lead-in bar shows the countdown in record tone and names the up-next capture', async ({ page }) => {
  eventServer.publishHud(firstLoopFrame(6, 8, {
    performanceState: 'Running',
    part: { name: 'Intro', bar: 2, bars: 2, index: 0, startBeat: 4 },
  }));
  await expect(page.getByTestId('beat-cell')).toHaveAttribute('data-mode', 'ready');
  // Maintainer, 2026-09-20: the cell counts the lead-in down on its detail line and
  // the big line is the track, and nothing else.
  await expect(page.getByTestId('status-kicker')).toHaveText('Recording in 4');
  await expect(page.getByTestId('status-primary')).toHaveText('Guitar');
  await expect(page.getByTestId('status')).toHaveAttribute('data-tone', 'imminent');
  await expect(page.getByTestId('layout-caption')).toContainText('record next bar');
});

// F12c: the whole beat square flashes — bright red on every beat, hard
// attack (class flip), fast decay (transition out), the downbeat brighter —
// and the count-in numeral renders inside the square.
test('the beat square flashes on the beat, marks the downbeat, and clears before the next beat', async ({ page }) => {
  // 12 BPM: one beat is 5 s, the flash window is the first 45 % of it.
  eventServer.publishHud(firstLoopFrame(12, 12, {
    performanceState: 'Running',
    part: { name: 'Capture', bar: 1, bars: 4, index: 1, startBeat: 12 },
  }));
  const cell = page.getByTestId('beat-cell');
  await expect(cell).toHaveClass(/\bon\b/u);
  await expect(cell).toHaveClass(/\bdownbeat\b/u);
  await expect(page.locator('[data-testid="beat-lamp"]')).toHaveCount(0);
  // S4d (maintainer, 2026-09-14): the downbeat changes colour — blue with the white
  // inset ring, where every other beat flashes red — and the numeral is 1.
  const background = await cell.evaluate((node) => getComputedStyle(node).backgroundColor);
  expect(background).toBe('rgb(74, 168, 255)');
  await expect(page.getByTestId('beat-count')).toHaveText('1');
  await expect(cell).not.toHaveClass(/\bon\b/u, { timeout: 4_000 });
  await expect(cell).not.toHaveClass(/\bdownbeat\b/u);
  // Between flashes beat 1 keeps its colour for the rest of the beat.
  await expect(cell).toHaveClass(/\bbeat-one\b/u);
});

test('the second beat flashes without the downbeat mark', async ({ page }) => {
  eventServer.publishHud(firstLoopFrame(12, 13, {
    performanceState: 'Running',
    part: { name: 'Capture', bar: 1, bars: 4, index: 1, startBeat: 12 },
  }));
  const cell = page.getByTestId('beat-cell');
  await expect(cell).toHaveClass(/\bon\b/u);
  await expect(cell).not.toHaveClass(/\bdownbeat\b/u);
  expect(await cell.evaluate((node) => getComputedStyle(node).backgroundColor)).toBe('rgb(255, 45, 45)');
  await expect(cell).not.toHaveClass(/\bbeat-one\b/u);
  // S4d: the beat big, the Part's bar fraction small beneath it.
  await expect(page.getByTestId('beat-count')).toHaveText('2');
  await expect(page.getByTestId('bar-count')).toHaveText('1/4');
});

test('the beat square counts the bar\'s beats 1–4 over the bar fraction, and the count-in numeral is not in it', async ({ page }) => {
  eventServer.publishHud(firstLoopFrame(6, 0, {
    performanceState: 'CountIn',
    part: { name: 'Intro', bar: 0, bars: 2, index: 0, startBeat: 4 },
    cue: { kicker: 'Count in', text: 'First Loop begins', tone: 'imminent' },
  }));
  await expect(page.getByTestId('beat-cell').getByTestId('beat-countdown')).toHaveCount(0);
  await expect(page.getByTestId('bar-count')).toHaveText('—/2');
  // A tempo change snaps the HUD clock to the sample (hud/transport-clock.js),
  // so each frame nudges a near-frozen tempo instead of waiting out the slew.
  for (const [index, [beat, numeral]] of [[28, '1'], [29.2, '2'], [30.5, '3'], [31.1, '4']].entries()) {
    eventServer.publishHud(firstLoopFrame(0.5 + index / 100, beat, {
      performanceState: 'Running',
      part: { name: 'Capture', bar: 3, bars: 16, index: 1, startBeat: 12 },
    }));
    await expect(page.getByTestId('beat-count')).toHaveText(numeral);
    await expect(page.getByTestId('bar-count')).toHaveText(/^\d+\/16$/u);
    if (numeral === '1') await expect(page.getByTestId('beat-cell')).toHaveClass(/\bbeat-one\b/u);
    else await expect(page.getByTestId('beat-cell')).not.toHaveClass(/\bbeat-one\b/u);
  }
});

test('a 6/8 Part counts six beats to the bar', async ({ page }) => {
  const sixEight = (beat, index) => ({
    ...firstLoopFrame(0.5 + index / 100, beat, {
      performanceState: 'Running',
      part: { name: 'Capture', bar: 1, bars: 4, index: 1, startBeat: 6 },
    }),
  });
  for (const [index, [beat, numeral]] of [[6.1, '1'], [7.1, '3'], [8.6, '6'], [9.1, '1']].entries()) {
    const frame = sixEight(beat, index);
    frame.state.songMap = { ...frame.state.songMap, timeSig: { num: 6, den: 8 }, barBeats: 3 };
    eventServer.publishHud(frame);
    await expect(page.getByTestId('beat-count')).toHaveText(numeral);
  }
});

test('the beat square shows a dash for the beat when nothing is positioned', async ({ page }) => {
  eventServer.publishHud({ type: 'hudState', state: { performanceState: 'Ready', part: { bars: 4 } } });
  await expect(page.getByTestId('beat-count')).toHaveText('—');
  await expect(page.getByTestId('bar-count')).toHaveText('—/4');
  await expect(page.getByTestId('beat-cell')).not.toHaveClass(/\bbeat-one\b/u);
});

test('recording turns the beat square red while playing shows green, with no words', async ({ page }) => {
  eventServer.publishHud(firstLoopFrame(6, 12, {
    performanceState: 'Running',
    part: { name: 'Capture', bar: 1, bars: 4, index: 1, startBeat: 12 },
    now: [{ label: 'Guitar A', status: 'Recording', tone: 'recording' }],
  }));
  await expect(page.getByTestId('beat-cell')).toHaveAttribute('data-mode', 'rec');
  await expect(page.getByTestId('beat-cell')).not.toContainText(/REC|PLAYING/u);
  await expect(page.getByTestId('layout-caption')).toContainText('recording');
  eventServer.publishHud(firstLoopFrame(6, 22, {
    performanceState: 'Running',
    part: { name: 'Capture', bar: 3, bars: 4, index: 1, startBeat: 12 },
    now: [{ label: 'Guitar A', status: 'Playing', tone: 'playing' }],
  }));
  await expect(page.getByTestId('beat-cell')).toHaveAttribute('data-mode', 'play');
  await expect(page.getByTestId('beat-cell')).not.toContainText(/REC|PLAYING/u);
});

test('a page reload keeps the session alive without the one-time link', async ({ page }) => {
  await page.reload();
  await expect(page.getByTestId('connection')).toHaveAttribute('data-connected', 'true');
  await expect(page.getByTestId('status-primary')).not.toHaveText(/one-time/iu);
  expect(page.url()).not.toContain('#');
  const storage = await page.evaluate(() => ({
    local: { ...localStorage },
    session: { ...sessionStorage },
  }));
  expect(storage).toEqual({ local: {}, session: {} });
});

test('a reload within the succession window survives a runtime restart on the old cookie', async ({ page }) => {
  const { port, token } = eventServer;
  await eventServer.close();
  eventServer = await startFakeEventServer({ port, predecessorToken: token });
  await page.reload();
  await expect(page.getByTestId('connection')).toHaveAttribute('data-connected', 'true');
  await expect(page.getByTestId('stale-overlay')).toBeHidden();
});

test('a replaced session tells the performer to open the new link instead of reconnecting', async ({ page }) => {
  const { port } = eventServer;
  await eventServer.close();
  // A successor with no predecessor: the browser's cookie is dead, so the
  // reload's /state bootstrap returns 401 — the HUD must say the session was
  // replaced rather than pretend a reconnect is coming.
  eventServer = await startFakeEventServer({ port });
  await page.reload();
  await expect(page.getByTestId('stale-overlay')).toBeVisible();
  await expect(page.getByTestId('stale-text')).toHaveText('session replaced — open the new link');
  await expect(page.getByTestId('connection')).toHaveAttribute('data-connected', 'false');
});

test('a dropped event stream shows a stale overlay, reconnects, and re-syncs missed state', async ({ page }) => {
  const runningIndex = eventServer.timeline.frames.findIndex(
    ({ state }) => state.performanceState === 'Running',
  );
  eventServer.sendFrame(runningIndex);
  await expect(page.getByTestId('hud')).toHaveAttribute('data-state', 'Running');

  eventServer.dropEventSockets();
  await expect(page.getByTestId('stale-overlay')).toBeVisible({ timeout: 15_000 });
  await expect(page.getByTestId('connection')).toHaveAttribute('data-connected', 'false');

  // State moves on while the page is deaf; reconnect must re-sync it.
  const holdingIndex = eventServer.timeline.frames.findIndex(
    ({ state }) => state.performanceState === 'Holding',
  );
  eventServer.sendFrame(holdingIndex);

  await expect(page.getByTestId('connection')).toHaveAttribute('data-connected', 'true', { timeout: 15_000 });
  await expect(page.getByTestId('stale-overlay')).toBeHidden();
  await expect(page.getByTestId('hud')).toHaveAttribute('data-state', 'Holding');
});

test('Start shows elapsed progress under a headline that holds still', async ({ page }) => {
  await eventServer.close();
  eventServer = await startFakeEventServer({ performanceDelayMs: 4_000 });
  await page.goto(eventServer.bootstrapUrl);
  await expect(page.getByTestId('connection')).toHaveAttribute('data-connected', 'true');
  await expect(page.getByTestId('action-face')).toHaveText('START');
  await page.getByTestId('cue').click();
  await expect(page.getByTestId('status-primary')).toHaveText(/checking/iu);
  // P4: the elapsed counter moves on the secondary line; the headline does not
  // move at all, so the largest text on screen is never the most volatile.
  await expect(page.getByTestId('status-secondary')).toHaveText(/\d+ ?s/u, { timeout: 6_000 });
  await expect(page.getByTestId('status-primary')).not.toHaveText(/\d+ ?s/u);
  await expect(page.getByTestId('hud')).toHaveAttribute('data-state', 'Running', { timeout: 10_000 });
});

test('Start and Reset hold one headline per operation without a dead face', async ({ page }) => {
  await eventServer.close();
  // The reset half asserts what is on screen WHILE the operation runs, so it
  // needs a window wide enough to observe: with P4 the setup headline clears
  // the moment the operation settles, where the old phase-label text lingered
  // in the view afterwards.
  eventServer = await startFakeEventServer({ performanceDelayMs: 500, performanceResetDelayMs: 2_500 });
  await page.goto(eventServer.bootstrapUrl);
  await expect(page.getByTestId('connection')).toHaveAttribute('data-connected', 'true');

  await page.getByTestId('cue').click();
  eventServer.publishHud({
    type: 'setupMetric', phase: 'provision', status: 'started', beat: 0,
  });
  // P4: a fast phase never takes the headline. Twelve phases, one headline.
  await expect(page.getByTestId('status-primary')).toContainText('Checking the Rig and Songs');
  await expect(page.getByTestId('status-primary')).not.toContainText('Provisioning');
  await expect(page.getByTestId('hud')).toHaveAttribute('data-state', 'Running');

  eventServer.publishHud({ type: 'showState', state: 'Complete', beat: 4 });
  await expect(page.getByTestId('action-face')).toHaveText('RESTART SONG');
  // PF6: Restart Set is the row button; while it runs the panel reads the verb.
  await holdRestartSet(page);
  await expect(page.getByTestId('status-kicker')).toContainText('Restarting set');
  await expect(page.getByTestId('status-primary')).toContainText('Clearing takes and preparing');
  await expect(page.getByTestId('cue')).toHaveAttribute('aria-disabled', 'true');
  await expect(page.getByTestId('action-face')).toHaveText('RESTARTING…');
  eventServer.publishHud({
    type: 'setupMetric', phase: 'assetRefresh', status: 'started', beat: 4,
  });
  await expect(page.getByTestId('status-primary')).toContainText('Clearing takes and preparing');
  await expect(page.getByTestId('status-primary')).not.toContainText('Refreshing prerecorded Clips');
  await expect(page.getByTestId('action-face')).toHaveText('START');
});

// V1. The maintainer captured four consecutive frames on 2026-09-06: RESET at full
// brightness while its own operation ran, a green START offered beside
// "RESETTING · step 9 · 14s", and a COMPLETE chip over "CLEARING TAKES AND
// PREPARING". The busy state was already computed and published as
// aria-disabled; it was simply never drawn, and the face never consulted it.
test('the action face is visibly disabled and keeps its own verb while its operation runs', async ({ page }) => {
  eventServer = await startFakeEventServer({ performanceDelayMs: 200, performanceResetDelayMs: 4_000 });
  await page.goto(eventServer.bootstrapUrl);
  await expect(page.getByTestId('connection')).toHaveAttribute('data-connected', 'true');

  const idleOpacity = await page.getByTestId('cue')
    .evaluate((element) => Number(getComputedStyle(element).opacity));
  expect(idleOpacity).toBe(1);

  await page.getByTestId('cue').click();
  await expect(page.getByTestId('hud')).toHaveAttribute('data-state', 'Running');
  eventServer.publishHud({ type: 'showState', state: 'Complete', beat: 4 });
  await expect(page.getByTestId('action-face')).toHaveText('RESTART SONG');

  await holdRestartSet(page);
  await expect(page.getByTestId('cue')).toHaveAttribute('aria-disabled', 'true');
  // Announced AND drawn: a performer who cannot see the press cannot tell a
  // registered tap from a dead one.
  const busyOpacity = await page.getByTestId('cue')
    .evaluate((element) => Number(getComputedStyle(element).opacity));
  expect(busyOpacity).toBeLessThan(1);

  // The defect: the runtime publishes lifecycle state THROUGHOUT a reset, so
  // the moment the state stops being terminal the face used to flip to a green
  // START — offered beside "RESETTING · step 9 · 14s", and refused if tapped.
  eventServer.publishHud({ type: 'showState', state: 'Ready', beat: 4 });
  await expect(page.getByTestId('status-kicker')).toContainText('Restarting set');
  // PF6: while the operation runs the panel reads its verb, not the next face.
  await expect(page.getByTestId('action-face')).toHaveText('RESTARTING…');

  // A tap while busy must not reach the runtime.
  await page.getByTestId('cue').click({ force: true });
  await expect.poll(() => eventServer.performanceActions).toEqual(['start', 'reset']);

  // And once the operation settles, the face is free again.
  await expect(page.getByTestId('action-face')).toHaveText('START', { timeout: 10_000 });
  await expect(page.getByTestId('cue')).toHaveAttribute('aria-disabled', 'false');
});

// V1. This pins what the event stream alone does: an operation adopted from a
// runtime setupMetric names its own kicker, because event-contract.js:422
// rewrites view.cue as the metric arrives. It is NOT the defect the maintainer captured
// on 2026-09-06 — a COMPLETE chip over "CLEARING TAKES AND PREPARING" — which
// needs a /state snapshot to land after the event and overwrite it with older
// news. That race is V1a's; this test exists so V1a cannot "fix" it by
// breaking the path that already works.
test('an operation adopted from the runtime names its own kicker', async ({ page }) => {
  eventServer.sendFrame(5);
  eventServer.publishHud({ type: 'cue', beat: 4, text: 'RECORD GUITAR B', tone: 'recording' });
  await expect(page.getByTestId('status')).toHaveAttribute('data-cue', 'RECORD GUITAR B');

  eventServer.publishHud({
    type: 'setupMetric', operation: 'reset', phase: 'clearRig', status: 'started', beat: 4,
  });
  await expect(page.getByTestId('status-primary')).toContainText('Clearing takes and preparing');
  await expect(page.getByTestId('status-kicker')).toContainText('Restarting set');
  await expect(page.getByTestId('status')).not.toHaveAttribute('data-cue', 'RECORD GUITAR B');
});

// F12a: Reset is the fresh start (the runtime clears the rig itself), so the
// HUD carries no Clear rig control and never asks for one.
test('the HUD has no Clear rig control', async ({ page }) => {
  await expect(page.locator('[data-clear-rig]')).toHaveCount(0);
  await expect(page.getByTestId('clear-rig')).toHaveCount(0);
});

// F8b: the whole stage area is ONE lifecycle control. Tap-to-Continue at
// holds (F5) keeps precedence over the Stop arm while Holding.
test('tapping the big cue panel sends Continue while holding', async ({ page }) => {
  eventServer.publishHud({ type: 'showState', state: 'Holding' });
  await expect(page.getByTestId('hud')).toHaveAttribute('data-state', 'Holding');
  await expect(page.getByTestId('action-face')).toHaveText('CONTINUE');
  await page.getByTestId('cue').click();
  await expect.poll(() => eventServer.controls).toEqual(['continue']);
});

// F12b: the panel wears one of four faces by state.
test('the action panel shows START, STOP, CONTINUE, RESTART SONG by state', async ({ page }) => {
  const cue = page.getByTestId('cue');
  const face = page.getByTestId('action-face');
  eventServer.sendFrame(2);
  await expect(page.getByTestId('hud')).toHaveAttribute('data-state', 'Ready');
  await expect(face).toHaveText('START');
  await expect(cue).toHaveAttribute('data-face', 'start');
  eventServer.sendFrame(5);
  await expect(page.getByTestId('hud')).toHaveAttribute('data-state', 'Running');
  await expect(face).toHaveText('STOP');
  await expect(cue).toHaveAttribute('data-face', 'stop');
  eventServer.publishHud({ type: 'showState', state: 'Paused' });
  await expect(face).toHaveText('STOP');
  eventServer.publishHud({ type: 'showState', state: 'Holding' });
  await expect(face).toHaveText('CONTINUE');
  await expect(cue).toHaveAttribute('data-face', 'continue');
  eventServer.publishHud({ type: 'hudState', state: { performanceState: 'Complete' } });
  await expect(face).toHaveText('RESTART SONG');
  await expect(cue).toHaveAttribute('data-face', 'restart-song');
  eventServer.publishHud({ type: 'panic' });
  await expect(face).toHaveText('RESTART SONG');
});

// V2 (maintainer, 2026-09-07): Cancel rec is gone and Re-record's slot is now
// Restart Song. Re-record never rewound anything — measured at the rig, it is a
// slot swap (`oldSlot 0 -> slot 1`, `phase "recording"`) — and the only way out
// of the `slot.capture_occupied` that followed was a whole-Setlist Reset. One
// control that returns this Song to a clean bar 1 replaces both.
// PF6 (maintainer, 2026-09-08): the top row, left to right after the panel and the
// beat square. Restart Song is the panel's terminal face, not a row button.
// PFR (maintainer, 2026-09-08): Skip Section is hidden for now.
// S2e (maintainer, 2026-09-09): Sound Check leaves the row for the monitor rail,
// the fourth cell along the row's right edge.
test('HP2: the top row is Restart Set · Next Song · Last Song · Pause · Hold Section · Edit set, then the monitor rail', async ({ page }) => {
  // E4 added one more button to this row, hidden everywhere but Complete.
  // Item 1: HEAR TAKE reserves its slot rather than collapsing it, so it is
  // excluded here by its class, not by the hidden attribute.
  const names = await page.locator('.controls button:not(.reserved)').evaluateAll((buttons) => buttons
    .map((button) => button.getAttribute('aria-label') ?? button.textContent.trim()));
  // HP2 (maintainer, 2026-09-17): "Redo transport to start, fwd, back, pause, hold,
  // edit" — Restart first ("I meant restart button"), then the two song moves,
  // then Pause, then Hear take in its reserved slot, Hold and Edit set.
  expect(names).toEqual(['Restart Set', 'Next Song', 'Last Song', 'Pause', 'Hold Section', 'Edit set']);
  await expect(page.locator('.top-row > .cell')).toHaveCount(4);
  await expect(page.locator('.top-row > .cell').last()).toHaveAttribute('data-testid', 'monitor-rail');
  // The rail still hugs the right edge, now past the status cell that took the
  // transport's slot.
  const status = await page.getByTestId('status').boundingBox();
  const rail = await page.getByTestId('monitor-rail').boundingBox();
  expect(rail.x).toBeGreaterThanOrEqual(status.x + status.width - 1);
});

// E4 (maintainer at the rig, 2026-09-15): "after stop i want it to stop. but IF i
// want to listen again restart the loop from top." At Complete the only face
// was RESTART SONG, which deletes this Song's takes.
test('at Complete one control plays the take back, and it is offered nowhere else', async ({ page }) => {
  const listen = page.getByTestId('listen-take');
  await expect(listen).toBeHidden();

  // Complete, but nothing recorded: nothing to offer.
  eventServer.publishHud({ type: 'hudState', state: { performanceState: 'Complete', take: null } });
  await expect(listen).toBeHidden();

  eventServer.publishHud({
    type: 'hudState',
    state: {
      performanceState: 'Complete',
      take: { name: 'Northern Lights take 1 2026-09-16T08:00:00.000Z', listening: false },
    },
  });
  await expect(listen).toBeVisible();
  // HP2: a glyph, so the word is the accessible name and the take's own name
  // rides the tooltip behind it.
  await expect(listen).toHaveAccessibleName('Hear take');
  await expect(listen).toHaveAttribute('title', /^Hear take · Northern Lights take 1/u);
  await expect(listen.locator('svg')).toHaveCount(1);
  // The destructive control is still the face; this one sits beside it.
  await expect(page.getByTestId('action-face')).toHaveText('RESTART SONG');

  await listen.click();
  await expect(listen).toHaveAccessibleName('Stop take');
  expect(eventServer.performanceActions).toContain('listen');
  await listen.click();
  await expect(listen).toHaveAccessibleName('Hear take');

  // A run is not the place for it.
  eventServer.publishHud({ type: 'hudState', state: { performanceState: 'Running' } });
  await expect(listen).toBeHidden();
});

// PF6 put the status lines in their own row below the panel. Item 1 (the maintainer,
// 2026-09-16) moves them into the EXACT slot the transport left, which is why
// that row is gone. The panel, beat square and monitor rail keep their places
// around it — that was the point of taking the slot rather than widening.
test('item 1: the status lines take the transport slot, third of the four top-row cells', async ({ page }) => {
  await expect(page.locator('.status-row')).toHaveCount(0);
  const cells = page.locator('.top-row > .cell');
  await expect(cells).toHaveCount(4);
  await expect(cells.nth(0)).toHaveAttribute('data-testid', 'cue');
  await expect(cells.nth(1)).toHaveAttribute('data-testid', 'beat-cell');
  await expect(cells.nth(2)).toHaveAttribute('data-testid', 'status');
  await expect(cells.nth(3)).toHaveAttribute('data-testid', 'monitor-rail');
  // The status cell shares the row's top edge now, rather than sitting under it.
  const panel = await page.getByTestId('cue').boundingBox();
  const status = await page.getByTestId('status').boundingBox();
  expect(Math.abs(status.y - panel.y)).toBeLessThan(2);
});

test('the panel reads STARTING… while a Start runs', async ({ page }) => {
  await eventServer.close();
  eventServer = await startFakeEventServer({ performanceDelayMs: 1_500 });
  await page.goto(eventServer.bootstrapUrl);
  await expect(page.getByTestId('action-face')).toHaveText('START');
  await page.getByTestId('cue').click();
  await expect(page.getByTestId('action-face')).toHaveText('STARTING…');
  await expect(page.getByTestId('hud')).toHaveAttribute('data-state', 'Running', { timeout: 6_000 });
  await expect(page.getByTestId('action-face')).toHaveText('STOP');
});

// S4e (the maintainer at the TR walk, 2026-09-10; ruled 2026-09-14): nothing on the top
// row may clip. The face read `TARTING` (a centred word wider than its
// overflow-hidden tile loses both edges) and HOLD SECTION ran past its button.
// Two-word faces set on two lines and every face shrinks to fit, by
// measurement; the row's buttons wrap. Measured at the two baselines and the
// narrowest HUD a laptop leaves beside Live.
const FIT_VIEWPORTS = [
  { width: 1920, height: 1080 },
  { width: 1280, height: 800 },
  { width: 1024, height: 700 },
];

async function faceOverflow(page) {
  return page.getByTestId('cue').evaluate((panel) => {
    const face = panel.querySelector('[data-testid="action-face"]');
    const style = getComputedStyle(panel);
    const box = panel.getBoundingClientRect();
    const inner = {
      left: box.left + parseFloat(style.paddingLeft) + parseFloat(style.borderLeftWidth),
      right: box.right - parseFloat(style.paddingRight) - parseFloat(style.borderRightWidth),
      top: box.top + parseFloat(style.borderTopWidth),
      bottom: box.bottom - parseFloat(style.borderBottomWidth),
    };
    const range = document.createRange();
    range.selectNodeContents(face);
    const text = range.getBoundingClientRect();
    const own = face.getBoundingClientRect();
    const left = Math.min(text.left, own.left);
    const right = Math.max(text.right, own.left + face.scrollWidth);
    return {
      text: face.textContent,
      over: Math.max(inner.left - left, right - inner.right, inner.top - own.top, own.bottom - inner.bottom),
    };
  });
}

// A button overflows its own label, or the row's grid overflows the cell
// (at 1024 wide the fixed column minimum pushed Pause over the monitor rail).
async function buttonOverflow(page) {
  return page.locator('.controls button').evaluateAll((buttons) => buttons.map((button) => {
    const cell = button.closest('.header-transport');
    const style = getComputedStyle(cell);
    const inner = cell.getBoundingClientRect().right - parseFloat(style.paddingRight);
    return {
      name: button.getAttribute('aria-label') ?? button.textContent.trim(),
      over: Math.max(
        button.scrollWidth - button.clientWidth,
        button.scrollHeight - button.clientHeight,
        button.getBoundingClientRect().right - inner,
      ),
    };
  }).filter(({ over }) => over > 0.5));
}

for (const viewport of FIT_VIEWPORTS) {
  test(`S4e: every face and every row button fits its box at ${viewport.width}x${viewport.height}`, async ({ page }) => {
    await page.setViewportSize(viewport);
    const face = page.getByTestId('action-face');
    const fits = async (expected) => {
      await expect(face).toHaveText(expected);
      await expect.poll(async () => (await faceOverflow(page)).over, { message: expected }).toBeLessThanOrEqual(0.5);
    };
    eventServer.sendFrame(2);
    await fits('START');
    eventServer.sendFrame(5);
    await fits('STOP');
    expect(await buttonOverflow(page)).toEqual([]);
    eventServer.publishHud({ type: 'showState', state: 'Holding' });
    await fits('CONTINUE');
    eventServer.publishHud({ type: 'hudState', state: { performanceState: 'Complete' } });
    await fits('RESTART SONG');

    await eventServer.close();
    eventServer = await startFakeEventServer({ performanceDelayMs: 2_500, performanceResetDelayMs: 2_500 });
    await page.goto(eventServer.bootstrapUrl);
    await expect(page.getByTestId('connection')).toHaveAttribute('data-connected', 'true');
    await page.getByTestId('cue').click();
    await fits('STARTING…');
    await expect(page.getByTestId('hud')).toHaveAttribute('data-state', 'Running', { timeout: 6_000 });
    eventServer.publishHud({ type: 'showState', state: 'Complete', beat: 4 });
    await fits('RESTART SONG');
    await holdRestartSet(page);
    await fits('RESTARTING…');
    expect(await buttonOverflow(page)).toEqual([]);
  });
}

// HP2 (maintainer, 2026-09-17): every transport action is an icon now, chosen from
// rendered candidates in real button chrome at 3x
// (`~/Desktop/hud-mockups/hp2-icon-*.png`). S4e's rule covers all of them:
// nothing is named only by a shape.
test('HP2: Restart Set, Hear take and Hold are glyphs whose words are their accessible name and tooltip', async ({ page }) => {
  for (const [selector, name] of [
    ['[data-performance-action="reset"]', 'Restart Set'],
    ['[data-control="hold"]', 'Hold Section'],
    ['[data-testid="listen-take"]', 'Hear take'],
  ]) {
    const button = page.locator(selector);
    await expect(button).toHaveAttribute('aria-label', name);
    await expect(button).toHaveAttribute('title', new RegExp(`^${name}`, 'u'));
    await expect(button.locator('svg')).toHaveCount(1);
    await expect(button).toHaveText('');
  }
  // Edit set keeps its words: it is the one control that leaves the show, and
  // it is the only word left on the line.
  await expect(page.locator('[data-navigation="editor"]')).toHaveText('Edit set');
  const words = await page.locator('.controls button:not(.reserved)')
    .evaluateAll((buttons) => buttons.map((button) => button.textContent.trim()).filter(Boolean));
  expect(words).toEqual(['Edit set']);
});

// HP2 (maintainer, 2026-09-17): "Move bpm to transport" became one small line in the
// beat square instead — "Just need small indicator as not monitored much."
test('HP2: the tempo and meter are one small line in the beat square, and the header box is gone', async ({ page }) => {
  await expect(page.locator('.tempo')).toHaveCount(0);
  const tempo = page.getByTestId('tempo');
  await expect(page.getByTestId('beat-cell').getByTestId('tempo')).toHaveCount(1);

  eventServer.publishHud({
    type: 'hudState',
    state: { show: { index: 1, total: 1, song: 'First Loop', songId: 'first-loop', bpm: 118 } },
  });
  // The meter lives only on the Song map, so until one arrives the line is the
  // tempo alone rather than a made-up 4/4.
  await expect(tempo).toHaveText('118');
  eventServer.publishHud({ type: 'songMap', songMap: firstLoopSongMap(118) });
  await expect(tempo).toHaveText('118 · 4/4');

  // An indicator, not a readout: smaller than the bar count above it, which is
  // itself smaller than the beat numeral.
  const fonts = await page.evaluate(() => {
    const size = (sel) => parseFloat(getComputedStyle(document.querySelector(sel)).fontSize);
    return { tempo: size('.beat-tempo'), bar: size('.bar-count'), beat: size('.beat-count') };
  });
  expect(fonts.tempo).toBeLessThanOrEqual(fonts.bar);
  expect(fonts.tempo).toBeLessThan(fonts.beat);
});

// HP2 (maintainer, 2026-09-17): Restart Set stops the show, returns to Song 1 bar 1
// and clears every recorded loop. As the words "Restart Set" it argued for
// itself; as a glyph it cannot, so the maintainer took the 500 ms hold over a confirming
// toast — the hold asks before, where a toast would only speak after.
test('HP2: a tap on Restart Set sends nothing, an early release sends nothing, and the full hold fires it once', async ({ page }) => {
  const button = page.locator('[data-performance-action="reset"]');
  await expect(button).toBeEnabled();

  await button.click();
  await page.waitForTimeout(250);
  expect(eventServer.performanceActions).toEqual([]);

  await button.hover();
  await page.mouse.down();
  await expect(button).toHaveAttribute('data-holding', 'true');
  await page.waitForTimeout(140);
  await page.mouse.up();
  await expect(button).not.toHaveAttribute('data-holding', 'true');
  await page.waitForTimeout(250);
  expect(eventServer.performanceActions).toEqual([]);

  await holdRestartSet(page);
  await expect.poll(() => eventServer.performanceActions).toEqual(['reset']);
});

// HP2: the press has to be visible while it is being counted, or a performer
// cannot tell a registered hold from a dead button. Same fill as the action
// panel's Stop and a set-list jump.
test('HP2: the Restart Set hold fills the button as it counts and drains on release', async ({ page }) => {
  const button = page.locator('[data-performance-action="reset"]');
  const progress = () => button.evaluate((element) => Number(
    getComputedStyle(element).getPropertyValue('--hold-progress') || 0,
  ));
  expect(await progress()).toBe(0);

  await button.hover();
  await page.mouse.down();
  await expect(button).toHaveAttribute('data-holding', 'true');
  await page.waitForTimeout(240);
  const mid = await progress();
  expect(mid).toBeGreaterThan(0.2);
  expect(mid).toBeLessThan(1);
  await page.mouse.up();
  await expect(button).not.toHaveAttribute('data-holding', 'true');
  expect(await progress()).toBe(0);
});

// S4e (maintainer at the rig, 2026-09-10): Next Song, Last Song and Pause are glyphs;
// their words are the accessible name and the tooltip.
test('S4e: Next Song, Last Song and Pause are glyph buttons named for what they do', async ({ page }) => {
  for (const [action, name] of [['next-song', 'Next Song'], ['previous-song', 'Last Song'], ['toggle', 'Pause']]) {
    const button = page.locator(`[data-performance-action="${action}"]`);
    await expect(button).toHaveAccessibleName(name);
    await expect(button).toHaveAttribute('title', name);
    await expect(button.locator('svg')).toHaveCount(1);
    await expect(button).toHaveText('');
  }
});

// S2e (maintainer, 2026-09-09): PF4's Sound Check becomes a Source selection — a
// rail along the top row's right edge: AUDIO toggles and MIDI radio buttons
// plus OFF, each cell showing Live's track name and the Song's sound beneath.
// Offered at Idle and Ready, never while the set moves; its pressed state is
// the runtime's, not the tap's; one request in flight.
const railSources = (sounds = {}) => [
  ['source-audio-1', 'ARR-S1-Audio', 'audio'], ['source-audio-2', 'ARR-S2-Audio', 'audio'],
  ['source-audio-3', 'ARR-S3-Audio', 'audio'], ['source-audio-4', 'ARR-S4-Audio', 'audio'],
  ['source-midi-1', 'ARR-S1-MIDI', 'midi'], ['source-midi-2', 'ARR-S2-MIDI', 'midi'],
  ['source-midi-3', 'ARR-S3-MIDI', 'midi'], ['source-midi-4', 'ARR-S4-MIDI', 'midi'],
  ['source-midi-5', 'ARR-S5-MIDI', 'midi'], ['source-midi-6', 'ARR-S6-MIDI', 'midi'],
].map(([id, track, type]) => ({
  id, track, type, sound: sounds[id] ?? null, open: false, routed: true,
}));

// T1: a Ready frame carries a bound Rig unless the test says otherwise.
const readyWithMonitor = (monitor) => ({
  type: 'hudState',
  state: {
    performanceState: 'Ready',
    show: { index: 1, total: 2, song: 'First Loop', songId: 'first-loop', bpm: 100 },
    monitor: { bound: true, ...monitor },
  },
});

const railCell = (page, id) => page.locator(`[data-monitor-source="${id}"]`);

// HP1 (maintainer, 2026-09-17, from `~/Desktop/hud-mockups/rail2-1-side-3across.png`
// — "this one is actually fine"): the rail is two 3x2 groups side by side with
// MIDI first, cells labelled `M1`/`A1` by the rig's own ARR-S<n>-<Audio|MIDI>
// shape, and `OFF` replaced by one wide two-state toggle spanning the cells
// after the last audio Source. At ~36px a cell cannot hold the track name, so
// the full name and the Song's sound (S2c) are its accessible name and title.
test('the monitor rail shows the Source Bank as short labels with the track name and Song sound as the accessible name, and the runtime selection', async ({ page }) => {
  const sources = railSources({ 'source-midi-1': 'Grand Piano' });
  sources.find(({ id }) => id === 'source-midi-1').open = true;
  sources.find(({ id }) => id === 'source-audio-2').open = true;
  eventServer.publishHud(readyWithMonitor({ midi: 'source-midi-1', audio: ['source-audio-2'], sources }));

  const rail = page.locator('.top-row').getByTestId('monitor-rail');
  await expect(rail).toBeVisible();
  await expect(rail.locator('[data-monitor-type="audio"]')).toHaveCount(4);
  await expect(rail.locator('[data-monitor-type="midi"]')).toHaveCount(6);
  await expect(rail.locator('[role="radio"]')).toHaveCount(6);
  await expect(rail.getByTestId('monitor-off')).toHaveCount(0);
  // MIDI first, then AUDIO.
  await expect(rail.locator('.monitor-column-label')).toHaveText(['MIDI', 'AUDIO']);

  // Option A labels: display only, and never the raw alias.
  await expect(rail.locator('[data-monitor-type="midi"] .monitor-track'))
    .toHaveText(['M1', 'M2', 'M3', 'M4', 'M5', 'M6']);
  await expect(rail.locator('[data-monitor-type="audio"] .monitor-track'))
    .toHaveText(['A1', 'A2', 'A3', 'A4']);
  await expect(rail).not.toContainText('ARR-');

  // Maintainer, 2026-09-17: "Just need the instrument for hover. Not arr stuff."
  // The tooltip is the Song's sound alone; a cell without one has no tooltip,
  // and no cell ever hovers the Live track name.
  await expect(railCell(page, 'source-midi-1')).toHaveAttribute('title', 'Grand Piano');
  await expect(railCell(page, 'source-midi-1')).toHaveAccessibleName('M1 · Grand Piano');
  await expect(railCell(page, 'source-midi-3')).not.toHaveAttribute('title', /.+/u);
  await expect(railCell(page, 'source-midi-3')).toHaveAccessibleName('M3');
  await expect(railCell(page, 'source-audio-1')).toHaveAccessibleName('A1');

  await expect(railCell(page, 'source-midi-1')).toHaveAttribute('aria-checked', 'true');
  await expect(railCell(page, 'source-midi-2')).toHaveAttribute('aria-checked', 'false');
  await expect(railCell(page, 'source-audio-2')).toHaveAttribute('aria-pressed', 'true');
  await expect(railCell(page, 'source-audio-1')).toHaveAttribute('aria-pressed', 'false');

  eventServer.publishHud(readyWithMonitor({ midi: null, audio: [], sources: railSources() }));
  await expect(railCell(page, 'source-midi-1')).toHaveAttribute('aria-checked', 'false');
  await expect(railCell(page, 'source-audio-2')).toHaveAttribute('aria-pressed', 'false');
});

// HP1: a track name that is not the rig's shape is shown as it is, rather than
// abbreviated to something wrong. `monitorSourceBank` feeds the rail the Live
// track name (K11), so this is what a hand-renamed track looks like.
test('HP1: a track name outside the ARR-S<n>-<type> shape is shown unabbreviated', async ({ page }) => {
  const sources = railSources();
  sources.find(({ id }) => id === 'source-audio-1').track = 'Guitar DI';
  eventServer.publishHud(readyWithMonitor({ midi: null, audio: [], sources }));
  await expect(railCell(page, 'source-audio-1').locator('.monitor-track')).toHaveText('Guitar DI');
  await expect(railCell(page, 'source-audio-2').locator('.monitor-track')).toHaveText('A2');
});

test('MIDI cells are a radio and audio cells toggle: every tap sends the whole selection', async ({ page }) => {
  eventServer.publishHud(readyWithMonitor({ midi: null, audio: [], sources: railSources() }));
  await expect(railCell(page, 'source-midi-3')).toBeEnabled();

  await railCell(page, 'source-midi-3').click();
  await expect.poll(() => eventServer.controlBodies).toEqual([
    { control: 'monitor', midi: 'source-midi-3', audio: [] },
  ]);
  await expect(railCell(page, 'source-midi-3')).toHaveAttribute('aria-checked', 'true');

  await railCell(page, 'source-audio-1').click();
  await expect.poll(() => eventServer.controlBodies.at(-1)).toEqual(
    { control: 'monitor', midi: 'source-midi-3', audio: ['source-audio-1'] },
  );
  await expect(railCell(page, 'source-audio-1')).toHaveAttribute('aria-pressed', 'true');
  await expect(railCell(page, 'source-midi-3')).toHaveAttribute('aria-checked', 'true');

  await railCell(page, 'source-midi-5').click();
  await expect.poll(() => eventServer.controlBodies.at(-1)).toEqual(
    { control: 'monitor', midi: 'source-midi-5', audio: ['source-audio-1'] },
  );
  await expect(railCell(page, 'source-midi-3')).toHaveAttribute('aria-checked', 'false');
  await expect(railCell(page, 'source-midi-5')).toHaveAttribute('aria-checked', 'true');

  await railCell(page, 'source-audio-1').click();
  await expect.poll(() => eventServer.controlBodies.at(-1)).toEqual(
    { control: 'monitor', midi: 'source-midi-5', audio: [] },
  );
  await expect(railCell(page, 'source-audio-1')).toHaveAttribute('aria-pressed', 'false');

  // HP1 (maintainer, 2026-09-17): `OFF` was the MIDI group's `none` option. With it
  // gone, tapping the lit cell is how MIDI clears without closing an audio
  // Source — the one behaviour change the removal costs.
  await railCell(page, 'source-midi-5').click();
  await expect.poll(() => eventServer.controlBodies.at(-1)).toEqual(
    { control: 'monitor', midi: null, audio: [] },
  );
  await expect(railCell(page, 'source-midi-5')).toHaveAttribute('aria-checked', 'false');
  expect(eventServer.controls.every((control) => control === 'monitor')).toBe(true);
});

// HP1 (maintainer, 2026-09-17): "a long multistate toggle for all on / all off. so
// user can quickly audition everything, and quickly turn off selected toggles,
// or just toggle one at a time." The maintainer settled two states that read the rail:
// anything open and it closes everything; nothing open and it opens every
// audio Source. MIDI stays a radio — one at a time — so ALL ON never opens a
// MIDI Source, but ALL OFF clears the MIDI selection, which is the job `OFF`
// used to do.
test('HP1: ALL reads the rail — it opens every audio Source, and closes everything including MIDI', async ({ page }) => {
  const all = page.getByTestId('monitor-all');
  eventServer.publishHud(readyWithMonitor({ midi: null, audio: [], sources: railSources() }));
  await expect(all).toHaveText('ALL ON');

  await all.click();
  await expect.poll(() => eventServer.controlBodies.at(-1)).toEqual({
    control: 'monitor',
    midi: null,
    audio: ['source-audio-1', 'source-audio-2', 'source-audio-3', 'source-audio-4'],
  });
  // The label is the runtime's answer, never the tap's: the fake echoes the
  // selection back as a frame, and only then does ALL flip.
  await expect(all).toHaveText('ALL OFF');
  await expect(railCell(page, 'source-audio-3')).toHaveAttribute('aria-pressed', 'true');

  await all.click();
  await expect.poll(() => eventServer.controlBodies.at(-1)).toEqual(
    { control: 'monitor', midi: null, audio: [] },
  );
  await expect(all).toHaveText('ALL ON');
  await expect(railCell(page, 'source-audio-3')).toHaveAttribute('aria-pressed', 'false');

  // Mixed counts as open, so the escape hatch is always one tap — and a lone
  // MIDI selection is enough to make it ALL OFF.
  await railCell(page, 'source-audio-2').click();
  await expect(all).toHaveText('ALL OFF');
  await all.click();
  await expect(all).toHaveText('ALL ON');

  eventServer.publishHud(readyWithMonitor({ midi: 'source-midi-4', audio: [], sources: railSources() }));
  await expect(all).toHaveText('ALL OFF');
  await all.click();
  await expect.poll(() => eventServer.controlBodies.at(-1)).toEqual(
    { control: 'monitor', midi: null, audio: [] },
  );
  await expect(all).toHaveText('ALL ON');
  await expect(railCell(page, 'source-midi-4')).toHaveAttribute('aria-checked', 'false');

  // ALL ON leaves the MIDI radio where it is (a radio group cannot open six
  // at once), so it is never sent with a MIDI id it did not already hold.
  eventServer.publishHud(readyWithMonitor({ midi: null, audio: [], sources: railSources() }));
  await all.click();
  await expect.poll(() => eventServer.controlBodies.at(-1).midi).toBe(null);
});

// HPR walk (maintainer at the rig, 2026-09-17): "all on/off throws error if no
// source - remove as not all will have". ALL ON sent EVERY audio Source and
// the runtime refused the whole selection — `control.monitor_unrouted`,
// "ARR-S1-Audio has no capture input — set one in the editor" — because a
// Source without a capture input cannot be opened. The rail was published the
// Source Bank and nothing about routing, so it could not know. It now carries
// `routed` from the same list the capture path uses.
test('HPR: ALL opens only the Sources with a capture input, and an unrouted cell cannot be tapped', async ({ page }) => {
  const sources = railSources();
  for (const id of ['source-audio-2', 'source-audio-4', 'source-midi-2']) {
    sources.find((source) => source.id === id).routed = false;
  }
  eventServer.publishHud(readyWithMonitor({ midi: null, audio: [], sources }));
  const all = page.getByTestId('monitor-all');
  await expect(all).toHaveText('ALL ON');

  // The unroutable cells refuse the tap and say why, rather than answering it
  // with an error from the runtime.
  for (const id of ['source-audio-2', 'source-audio-4', 'source-midi-2']) {
    await expect(railCell(page, id)).toBeDisabled();
    await expect(railCell(page, id)).toHaveAttribute('title', /capture input/u);
  }
  await expect(railCell(page, 'source-audio-1')).toBeEnabled();
  await expect(railCell(page, 'source-midi-1')).toBeEnabled();

  // ALL ON sends only the two audio Sources that have a capture input.
  await all.click();
  await expect.poll(() => eventServer.controlBodies.at(-1)).toEqual({
    control: 'monitor', midi: null, audio: ['source-audio-1', 'source-audio-3'],
  });
  await expect(all).toHaveText('ALL OFF');

  // ALL OFF still clears everything, routed or not.
  await all.click();
  await expect.poll(() => eventServer.controlBodies.at(-1)).toEqual(
    { control: 'monitor', midi: null, audio: [] },
  );
});

test('HPR: with no Source routed, ALL offers nothing to turn on and says why', async ({ page }) => {
  const sources = railSources().map((source) => ({ ...source, routed: false }));
  eventServer.publishHud(readyWithMonitor({ midi: null, audio: [], sources }));
  const all = page.getByTestId('monitor-all');
  await expect(all).toHaveText('ALL ON');
  await expect(all).toBeDisabled();
  await expect(all).toHaveAttribute('title', /capture input/u);
  await all.click({ force: true });
  await page.waitForTimeout(250);
  expect(eventServer.controlBodies).toEqual([]);

  // But it is still the way out when the show itself opened something: the
  // plan can hold a Source open that the performer never routed.
  eventServer.publishHud(readyWithMonitor({ midi: 'source-midi-1', audio: [], sources }));
  await expect(all).toHaveText('ALL OFF');
  await expect(all).toBeEnabled();
  await all.click();
  await expect.poll(() => eventServer.controlBodies.at(-1)).toEqual(
    { control: 'monitor', midi: null, audio: [] },
  );
});

// A frame from anything that does not publish `routed` must behave as before,
// so the flag's absence is never read as "unroutable".
test('HPR: a source list with no routing information is treated as routable', async ({ page }) => {
  const sources = railSources().map(({ routed, ...source }) => source);
  eventServer.publishHud(readyWithMonitor({ midi: null, audio: [], sources }));
  await expect(railCell(page, 'source-audio-1')).toBeEnabled();
  await expect(page.getByTestId('monitor-all')).toBeEnabled();
  await page.getByTestId('monitor-all').click();
  await expect.poll(() => eventServer.controlBodies.at(-1)).toEqual({
    control: 'monitor',
    midi: null,
    audio: ['source-audio-1', 'source-audio-2', 'source-audio-3', 'source-audio-4'],
  });
});

// HP1: the rail shrank from 444px to 264px by going three across in two
// side-by-side groups, and the status cell gained the difference. The numbers
// are asserted because the whole point of the change was width.
for (const viewport of [{ width: 1920, height: 1080 }, { width: 1512, height: 982 }]) {
  test(`HP1: the rail is two 3x2 groups inside 280px at ${viewport.width}x${viewport.height}`, async ({ page }) => {
    await page.setViewportSize(viewport);
    eventServer.publishHud(readyWithMonitor({ midi: null, audio: [], sources: railSources() }));
    await expect(page.getByTestId('monitor-all')).toBeVisible();

    const rail = await page.getByTestId('monitor-rail').boundingBox();
    expect(rail.width).toBeLessThanOrEqual(280);

    const geometry = await page.evaluate(() => {
      const columns = [...document.querySelectorAll('[data-monitor-column]')];
      const cells = [...document.querySelectorAll('.monitor-cell')].map((cell) => cell.getBoundingClientRect());
      const railBox = document.querySelector('[data-testid="monitor-rail"]').getBoundingClientRect();
      const all = document.querySelector('[data-testid="monitor-all"]').getBoundingClientRect();
      const audioCell = document.querySelector('[data-monitor-source="source-audio-1"]').getBoundingClientRect();
      return {
        order: columns.map((column) => column.dataset.monitorColumn),
        rows: columns.map((column) => new Set([...column.querySelectorAll('.monitor-cell')]
          .map((cell) => Math.round(cell.getBoundingClientRect().top))).size),
        perRow: columns.map((column) => new Set([...column.querySelectorAll('.monitor-cell')]
          .map((cell) => Math.round(cell.getBoundingClientRect().left))).size),
        escapes: cells.filter((box) => box.right > railBox.right + 1
          || box.bottom > railBox.bottom + 1
          || box.left < railBox.left - 1).length,
        allSpan: Math.round(all.width / audioCell.width),
      };
    });
    expect(geometry.order).toEqual(['midi', 'audio']);
    expect(geometry.rows).toEqual([2, 2]);
    expect(geometry.perRow).toEqual([3, 3]);
    expect(geometry.escapes).toBe(0);
    // ALL takes the two cells after A4, so both groups read as a clean 3x2.
    expect(geometry.allSpan).toBe(2);
  });
}

// S2f (maintainer, 2026-09-09: "policy yes"): the rail serves the show too — an
// additive overlay while a Song is Running, Paused or Holding. A Song change
// (Transitioning) and the terminal states withdraw it.
test('the monitor rail is offered at Idle, Ready, Running, Paused and Holding and withdrawn for a Song change', async ({ page }) => {
  eventServer.publishHud(readyWithMonitor({ midi: null, audio: [], sources: railSources() }));
  await expect(railCell(page, 'source-midi-1')).toBeEnabled();
  await expect(railCell(page, 'source-audio-1')).toBeEnabled();
  await expect(page.getByTestId('monitor-all')).toBeEnabled();

  const inState = (performanceState) => eventServer.publishHud({
    type: 'hudState',
    state: {
      performanceState,
      show: { index: 1, total: 2, song: 'First Loop', songId: 'first-loop', bpm: 100 },
    },
  });
  for (const performanceState of ['Running', 'Paused', 'Holding', 'CountIn']) {
    inState(performanceState);
    await expect(page.getByTestId('hud')).toHaveAttribute('data-state', performanceState);
    await expect(railCell(page, 'source-midi-1')).toBeEnabled();
    await expect(railCell(page, 'source-audio-1')).toBeEnabled();
    await expect(page.getByTestId('monitor-all')).toBeEnabled();
  }
  // Panic latches until Complete (event-contract.js), so Complete comes last.
  for (const performanceState of ['Transitioning', 'Preflight', 'Panic', 'Complete']) {
    inState(performanceState);
    await expect(page.getByTestId('hud')).toHaveAttribute('data-state', performanceState);
    await expect(page.getByTestId('monitor-rail').locator('button:enabled')).toHaveCount(0);
  }

  inState('Idle');
  await expect(railCell(page, 'source-midi-1')).toBeEnabled();
  await expect(page.getByTestId('monitor-all')).toBeEnabled();
});

// T1 (2026-09-09 walk): the rail greyed itself out only by state, so a
// fresh Set offered it and answered the tap with "Monitor needs a prepared
// Set". It now waits for the runtime's `bound` and says why while it waits.
test('T1: the rail is disabled with a reason until the Rig is bound', async ({ page }) => {
  eventServer.publishHud(readyWithMonitor({ midi: null, audio: [], bound: false, sources: railSources() }));
  await expect(page.getByTestId('hud')).toHaveAttribute('data-state', 'Ready');
  await expect(page.getByTestId('monitor-rail').locator('button:enabled')).toHaveCount(0);
  await expect(railCell(page, 'source-midi-1')).toHaveAttribute('title', /Rig/u);
  await expect(railCell(page, 'source-audio-1')).toHaveAttribute('title', /Rig/u);
  await expect(page.getByTestId('monitor-all')).toHaveAttribute('title', /Rig/u);

  eventServer.publishHud(readyWithMonitor({ midi: null, audio: [], sources: railSources() }));
  await expect(railCell(page, 'source-midi-1')).toBeEnabled();
  await expect(railCell(page, 'source-audio-1')).toBeEnabled();
  await expect(page.getByTestId('monitor-all')).toBeEnabled();
  await expect(railCell(page, 'source-midi-1')).not.toHaveAttribute('title', /.+/u);
});

test('mid-show a planned-open Source is lit but locked while the overlay\'s own selection is pressed and sendable', async ({ page }) => {
  const sources = railSources({ 'source-midi-1': 'Grand Piano' }).map((source) => ({
    ...source,
    planned: ['source-midi-1', 'source-audio-2'].includes(source.id),
    open: source.id === 'source-midi-3',
  }));
  eventServer.publishHud({
    type: 'hudState',
    state: {
      performanceState: 'Running',
      show: { index: 1, total: 2, song: 'First Loop', songId: 'first-loop', bpm: 100 },
      monitor: { midi: 'source-midi-3', audio: [], bound: true, sources },
    },
  });
  // The plan's Monitor On: lit (the same tone as pressed), locked, and not
  // the radio's checked cell — that is the performer's own.
  const planned = railCell(page, 'source-midi-1');
  await expect(planned).toHaveAttribute('data-locked', 'true');
  await expect(planned).toBeDisabled();
  await expect(planned).toHaveAttribute('aria-checked', 'false');
  await expect(planned).toHaveAttribute('title', /plan/iu);
  const plannedAudio = railCell(page, 'source-audio-2');
  await expect(plannedAudio).toHaveAttribute('data-locked', 'true');
  await expect(plannedAudio).toBeDisabled();
  await expect(plannedAudio).toHaveAttribute('aria-pressed', 'false');
  const litBackground = await planned.evaluate((cell) => getComputedStyle(cell).backgroundColor);
  const pressedBackground = await railCell(page, 'source-midi-3').evaluate((cell) => getComputedStyle(cell).backgroundColor);
  const idleBackground = await railCell(page, 'source-midi-4').evaluate((cell) => getComputedStyle(cell).backgroundColor);
  expect(litBackground).toBe(pressedBackground);
  expect(litBackground).not.toBe(idleBackground);
  await expect(planned).toHaveCSS('opacity', '1');

  // The overlay's own selection is pressed and the rest of the rail is live.
  await expect(railCell(page, 'source-midi-3')).toHaveAttribute('aria-checked', 'true');
  await expect(railCell(page, 'source-midi-3')).toBeEnabled();
  await expect(railCell(page, 'source-midi-2')).toBeEnabled();
  await expect(railCell(page, 'source-audio-1')).toBeEnabled();
  await expect(page.getByTestId('monitor-all')).toBeEnabled();
  await railCell(page, 'source-audio-1').click();
  await expect.poll(() => eventServer.controlBodies.at(-1)).toEqual(
    { control: 'monitor', midi: 'source-midi-3', audio: ['source-audio-1'] },
  );
  await railCell(page, 'source-midi-3').click();
  await expect.poll(() => eventServer.controlBodies.at(-1)).toEqual(
    { control: 'monitor', midi: null, audio: ['source-audio-1'] },
  );

  // The plan lets go: the cell unlocks and, unselected, goes dark.
  eventServer.publishHud({
    type: 'hudState',
    state: {
      performanceState: 'Running',
      show: { index: 1, total: 2, song: 'First Loop', songId: 'first-loop', bpm: 100 },
      monitor: { midi: null, audio: ['source-audio-1'], bound: true, sources: sources.map((source) => ({ ...source, planned: false, open: source.id === 'source-audio-1' })) },
    },
  });
  await expect(planned).not.toHaveAttribute('data-locked', 'true');
  await expect(planned).toBeEnabled();
  // Polled, not read once: straight after the state change the cell can be
  // mid-render and read "" (failed twice in full runs on 2026-09-22).
  await expect.poll(() => planned.evaluate((cell) => getComputedStyle(cell).backgroundColor))
    .toBe(idleBackground);
});

test('the rail state survives a HUD reload because it comes from the runtime, not browser storage', async ({ page }) => {
  eventServer.publishHud(readyWithMonitor({ midi: null, audio: [], sources: railSources() }));
  await railCell(page, 'source-midi-2').click();
  await expect(railCell(page, 'source-midi-2')).toHaveAttribute('aria-checked', 'true');
  await railCell(page, 'source-audio-3').click();
  await expect(railCell(page, 'source-audio-3')).toHaveAttribute('aria-pressed', 'true');

  await page.reload();
  await expect(page.getByTestId('connection')).toHaveAttribute('data-connected', 'true');
  await expect(railCell(page, 'source-midi-2')).toHaveAttribute('aria-checked', 'true');
  await expect(railCell(page, 'source-audio-3')).toHaveAttribute('aria-pressed', 'true');
  await expect(railCell(page, 'source-midi-2').locator('.monitor-track')).toHaveText('M2');
  const storage = await page.evaluate(() => ({ local: { ...localStorage }, session: { ...sessionStorage } }));
  expect(storage).toEqual({ local: {}, session: {} });
});

test('a second rail tap while the first is in flight sends nothing', async ({ page }) => {
  await eventServer.close();
  eventServer = await startFakeEventServer({ controlDelayMs: 400 });
  await page.goto(eventServer.bootstrapUrl);
  eventServer.publishHud(readyWithMonitor({ midi: null, audio: [], sources: railSources() }));
  const cell = railCell(page, 'source-midi-1');
  await expect(cell).toBeEnabled();
  await cell.click();
  await expect(cell).toHaveAttribute('data-pending', 'true');
  await railCell(page, 'source-midi-2').click({ force: true });
  await expect.poll(() => eventServer.controls, { timeout: 2_000 }).toEqual(['monitor']);
  await expect(cell).not.toHaveAttribute('data-pending', 'true');
  await expect.poll(() => eventServer.controls).toEqual(['monitor']);
  await expect(cell).toHaveAttribute('aria-checked', 'true');
});

// V7 (maintainer, 2026-09-07): the Max device panel keeps only Open Editor, because
// the browser page and Push do everything else. That is only true once Hold and
// Skip exist in the HUD: until now they lived on the device panel alone, which
// is precisely where a performer cannot reach them mid-song.
// PFR (maintainer, 2026-09-08): Skip Section is hidden for now; Hold stays.
test('Hold Section reaches the runtime from the HUD while the set is moving', async ({ page }) => {
  eventServer.sendFrame(5);
  await expect(page.getByTestId('hud')).toHaveAttribute('data-state', 'Running');
  await page.getByRole('button', { name: 'Hold Section', exact: true }).click();
  await expect.poll(() => eventServer.controls).toEqual(['hold']);
});

test('Hold is unavailable when the set is not moving', async ({ page }) => {
  eventServer.publishHud({
    type: 'hudState',
    state: {
      performanceState: 'Idle',
      show: { index: 1, total: 2, song: 'First Loop', songId: 'first-loop', bpm: 100 },
    },
  });
  await expect(page.getByRole('button', { name: 'Hold Section', exact: true })).toBeDisabled();
});

test('Restart Song posts to its own route, never the whole-Setlist Restart', async ({ page }) => {
  // PF6: Restart Song is the panel's face once the show has stopped.
  eventServer.publishHud({
    type: 'hudState',
    state: {
      performanceState: 'Complete',
      show: { index: 1, total: 2, song: 'First Loop', songId: 'first-loop', bpm: 100 },
      part: { name: 'Record', bar: 2, bars: 4 },
    },
  });
  await expect(page.getByTestId('action-face')).toHaveText('RESTART SONG');
  await page.getByTestId('cue').click();
  await expect
    .poll(() => eventServer.performanceActions.filter((entry) => entry.includes('restart')))
    .toEqual(['restart-song']);
});

// Found at the rig, 2026-09-08. The maintainer stopped mid-Song-2 to redo the take and
// the control for redoing a take was greyed out: STOP leaves the show
// `Complete`, and Restart Song was offered only while the Song was moving or
// paused. The runtime has always accepted it from there - `restartCurrentSong`
// handles the Idle/Complete case explicitly and stops Live itself - so this was
// the HUD forbidding a press the engine would have honoured.
//
// The cost was not a missing button. With Restart Song unreachable, the next
// Start refused with `slot.capture_occupied`, whose message reads "Reset, then
// Start", and Reset returns to the top of the Setlist. The one control V2 added
// to avoid a whole-Setlist reset disappeared at exactly the moment it was
// needed, and the error text then routed him into the reset.
test('Restart Song survives the stop that a performer makes in order to use it', async ({ page }) => {
  eventServer.publishHud({
    type: 'hudState',
    state: {
      performanceState: 'Complete',
      show: { index: 2, total: 2, song: 'Add Keys', songId: 'add-keys', bpm: 110 },
    },
  });
  const restart = page.getByRole('button', { name: 'Restart Song' });
  await expect(restart).toBeEnabled();
  await restart.click();
  await expect
    .poll(() => eventServer.performanceActions.filter((entry) => entry.includes('restart')))
    .toEqual(['restart-song']);
});

// PF6: Restart Song is the panel's face once the show has stopped; Restart Set
// is offered in the row throughout. V2's rule survives on the face: it needs a
// Song to restart, and no operation in flight.
test('Restart Song is the panel face on a stopped Song, and Restart Set is in the row', async ({ page }) => {
  eventServer.publishHud({
    type: 'hudState',
    state: {
      performanceState: 'Complete',
      show: { index: 1, total: 2, song: 'First Loop', songId: 'first-loop', bpm: 100 },
    },
  });
  await expect(page.getByTestId('action-face')).toHaveText('RESTART SONG');
  await expect(page.getByTestId('cue')).toHaveAttribute('aria-disabled', 'false');
  await expect(page.getByRole('button', { name: 'Restart Set', exact: true })).toBeEnabled();
  await expect(page.locator('[data-performance-action="restart-song"]')).toHaveCount(0);
});

test('Restart Song is withheld when no Song is loaded to restart', async ({ page }) => {
  eventServer.publishHud({
    type: 'hudState',
    state: { performanceState: 'Complete', show: { index: 0, total: 0 } },
  });
  await expect(page.getByTestId('action-face')).toHaveText('RESTART SONG');
  await expect(page.getByTestId('cue')).toHaveAttribute('aria-disabled', 'true');
  await page.getByTestId('cue').click({ force: true });
  await page.waitForTimeout(300);
  expect(eventServer.performanceActions).toEqual([]);
});

// F12h: the set list — names, follow badges, the current row, tap-to-jump
// when idle, hold-to-jump while the set moves.
const SET_LIST = {
  activeSetId: 'set-1',
  sets: [{
    id: 'set-1',
    name: 'Friday',
    songs: [
      { id: 'first-loop', name: 'First Loop', bpm: 100, follow: 'wait' },
      { id: 'second', name: 'Second Song', bpm: 124, follow: 'auto' },
      { id: 'third', name: 'Closer', bpm: 90, follow: 'autoAfterPart' },
    ],
  }],
};

// HP5 (maintainer, 2026-09-17): "single line of text ... remove bpm and auto etc",
// and the CURRENT Song's follow action moves to the header instead. The card
// keeps only its number and its name, and the current and next rows are still
// marked, because that is how a performer knows where they are (F12h).
test('the set list shows every song as one line of number and name, and marks the current and next rows', async ({ page }) => {
  eventServer.publishHud({
    type: 'hudState',
    state: {
      performanceState: 'Ready',
      show: { index: 2, total: 3, song: 'Second Song', songId: 'second', bpm: 124 },
      setList: SET_LIST,
    },
  });
  const rows = page.getByTestId('set-list-rows').locator('.set-row');
  await expect(page.getByTestId('set-list-name')).toHaveText('Friday');
  await expect(rows).toHaveCount(3);
  await expect(rows.nth(0)).toContainText('First Loop');
  // Gone from the card: the BPM (the beat square has it) and the follow badge.
  await expect(rows.nth(0)).not.toContainText('BPM');
  await expect(rows.nth(0)).not.toContainText('Wait');
  await expect(rows.nth(2)).not.toContainText('Auto after part');
  await expect(page.getByTestId('set-list-rows')).not.toContainText('BPM');
  // The current Song's follow action is in the header now, not on a card.
  await expect(page.getByTestId('show-follow')).toHaveText('Auto');
  // One line of text per card, and the full name on hover because a card at
  // eight-to-a-row truncates.
  await expect(rows.nth(0)).toHaveAttribute('title', 'First Loop');
  await expect(rows.nth(2)).toHaveAttribute('title', 'Closer');
  const lines = await rows.evaluateAll((nodes) => nodes.map((node) => node
    .querySelectorAll('span').length));
  expect(lines).toEqual([2, 2, 2]);
  await expect(rows.nth(1)).toHaveAttribute('data-current', 'true');
  await expect(rows.nth(2)).toHaveAttribute('data-next', 'true');
  await expect(rows.nth(0)).toHaveAttribute('data-current', 'false');
  await expect(page.getByTestId('hud')).not.toContainText('first-loop');
});

// HP5 (maintainer, 2026-09-17): "add to right until 8 then create second row, then
// start reducing to fit on two rows." Never a third row, because a card the
// performer cannot see is the thing this whole layout exists to avoid.
for (const viewport of [{ width: 1920, height: 1080 }, { width: 1512, height: 982 }]) {
  test(`HP5: the set list fills eight to a row, then two rows, then narrows at ${viewport.width}x${viewport.height}`, async ({ page }) => {
    await page.setViewportSize(viewport);
    const setOf = (n) => ({
      activeSetId: 'set-1',
      sets: [{
        id: 'set-1',
        name: 'Friday',
        songs: Array.from({ length: n }, (_, index) => ({
          id: `song-${index}`,
          name: `A Reasonably Long Song Title ${index + 1}`,
          bpm: 100 + index,
          follow: 'wait',
        })),
      }],
    });
    const geometry = async (n) => {
      eventServer.publishHud({
        type: 'hudState',
        state: {
          performanceState: 'Ready',
          show: { index: 1, total: n, song: 'A Reasonably Long Song Title 1', songId: 'song-0', bpm: 100 },
          setList: setOf(n),
        },
      });
      await expect(page.getByTestId('set-list-rows').locator('.set-row')).toHaveCount(n);
      return page.evaluate(() => {
        const rows = [...document.querySelectorAll('.set-row')];
        const list = document.querySelector('.set-list').getBoundingClientRect();
        return {
          rows: new Set(rows.map((row) => Math.round(row.getBoundingClientRect().top))).size,
          perRow: new Set(rows.slice(0, 8).map((row) => Math.round(row.getBoundingClientRect().left))).size,
          width: Math.round(rows[0].getBoundingClientRect().width),
          escaped: rows.filter((row) => row.getBoundingClientRect().bottom > list.bottom + 1).length,
          titled: rows.every((row) => (row.getAttribute('title') ?? '').length > 0),
        };
      });
    };

    // Eight fit on one row.
    const eight = await geometry(8);
    expect(eight.rows).toBe(1);
    expect(eight.perRow).toBe(8);
    expect(eight.escaped).toBe(0);

    // A ninth starts a second row and does NOT narrow the cards.
    const nine = await geometry(9);
    expect(nine.rows).toBe(2);
    expect(nine.width).toBe(eight.width);
    expect(nine.escaped).toBe(0);

    // Sixteen still two rows of eight, at the same width.
    const sixteen = await geometry(16);
    expect(sixteen.rows).toBe(2);
    expect(sixteen.width).toBe(eight.width);

    // Past sixteen the cards narrow rather than taking a third row.
    const twenty = await geometry(20);
    expect(twenty.rows).toBe(2);
    expect(twenty.width).toBeLessThan(eight.width);
    expect(twenty.escaped).toBe(0);
    // A narrowed card truncates, so every card carries its full name.
    expect(twenty.titled).toBe(true);

    // Thirty, the outer edge of anything plausible: still two rows.
    const thirty = await geometry(30);
    expect(thirty.rows).toBe(2);
    expect(thirty.escaped).toBe(0);
  });
}

// The fake server's default plan holds one song; a jump needs the set.
async function threeSongServer(page) {
  await eventServer.close();
  const song = (id, name, bpm, mode) => ({
    id, name, bpm, timeSig: { num: 4, den: 4 }, sources: [], assets: [],
    parts: [{ id: `${id}-part`, name: 'Part', bars: 4, actions: [] }],
    arrangement: [`${id}-part`], transition: { mode },
  });
  eventServer = await startFakeEventServer({
    plan: {
      schemaVersion: 1,
      name: 'Friday',
      songs: [
        song('first-loop', 'First Loop', 100, 'wait'),
        song('second', 'Second Song', 124, 'auto'),
        song('third', 'Closer', 90, 'wait'),
      ],
    },
  });
  await page.goto(eventServer.bootstrapUrl);
  await expect(page.getByTestId('connection')).toHaveAttribute('data-connected', 'true');
}

test('tapping a set-list row while Ready jumps to that song at once', async ({ page }) => {
  await threeSongServer(page);
  eventServer.publishHud({
    type: 'hudState',
    state: {
      performanceState: 'Ready',
      show: { index: 1, total: 3, song: 'First Loop', songId: 'first-loop', bpm: 100 },
      setList: SET_LIST,
    },
  });
  await page.getByTestId('set-row-2').click();
  await expect.poll(() => eventServer.performanceActions).toEqual(['select-song:2']);
});

test('while running, a tap on a set-list row does nothing and a 600 ms hold jumps', async ({ page }) => {
  await threeSongServer(page);
  eventServer.sendFrame(5);
  eventServer.publishHud({
    type: 'hudState',
    state: {
      performanceState: 'Running',
      show: { index: 1, total: 3, song: 'First Loop', songId: 'first-loop', bpm: 100 },
      part: { nextName: null, nextBars: null },
      setList: SET_LIST,
    },
  });
  const row = page.getByTestId('set-row-1');
  await expect(page.getByTestId('status-secondary')).toHaveText('Next: Second Song · Wait for Continue');
  await row.click();
  await page.waitForTimeout(300);
  expect(eventServer.performanceActions).toEqual([]);
  const box = await row.boundingBox();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  await expect(row).toHaveAttribute('data-holding', 'true');
  await page.waitForTimeout(600);
  await page.mouse.up();
  await expect.poll(() => eventServer.performanceActions).toEqual(['select-song:1']);
  await expect(row).not.toHaveAttribute('data-holding', 'true');
});

test('a Stop lands as Stopped copy in the cue, never the internal panic name', async ({ page }) => {
  eventServer.sendFrame(5);
  eventServer.publishHud({ type: 'panic' });
  await expect(page.getByTestId('hud')).toHaveAttribute('data-state', 'Panic');
  // Maintainer, 2026-09-20: nothing to prepare for once it has stopped, so the cell
  // is quiet — and above all it does not read "Error" for a Stop the
  // performer asked for.
  await expect(page.getByTestId('status-primary')).toHaveText('');
  await expect(page.getByTestId('status')).not.toContainText(/panic|error/iu);
  await expect(page.getByTestId('action-face')).toHaveText('RESTART SONG');
});

test('tapping the stage area starts the show when Ready', async ({ page }) => {
  eventServer.sendFrame(2);
  await expect(page.getByTestId('hud')).toHaveAttribute('data-state', 'Ready');
  await expect(page.getByTestId('action-face')).toHaveText('START');
  await page.getByTestId('cue').click();
  await expect.poll(() => eventServer.performanceActions).toEqual(['start']);
});

// F12b: Stop is hold-to-confirm. A brush (tap or short press) must never
// stop a running set; a half-second hold fills the panel and stops dead.
async function pressStage(page, holdMs) {
  const cue = page.getByTestId('cue');
  const box = await cue.boundingBox();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  await page.waitForTimeout(holdMs);
  await page.mouse.up();
}

test('while running a tap or a 200 ms press sends nothing and clears the hold fill', async ({ page }) => {
  eventServer.sendFrame(5);
  await expect(page.getByTestId('hud')).toHaveAttribute('data-state', 'Running');
  const cue = page.getByTestId('cue');
  await expect(page.getByTestId('action-face')).toHaveText('STOP');
  await cue.click();
  await page.getByTestId('beat-cell').click();
  await pressStage(page, 200);
  await expect(cue).not.toHaveAttribute('data-holding', 'true');
  expect(await cue.evaluate((node) => node.style.getPropertyValue('--hold-progress'))).toMatch(/^(0|)$/u);
  await page.waitForTimeout(400);
  expect(eventServer.controls).toEqual([]);
});

test('while running a 600 ms hold fills the panel and stops', async ({ page }) => {
  eventServer.sendFrame(5);
  await expect(page.getByTestId('hud')).toHaveAttribute('data-state', 'Running');
  const cue = page.getByTestId('cue');
  const box = await cue.boundingBox();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  await expect(cue).toHaveAttribute('data-holding', 'true');
  await expect.poll(() => cue.evaluate((node) => Number(node.style.getPropertyValue('--hold-progress')))).toBeGreaterThan(0.2);
  await page.waitForTimeout(600);
  await page.mouse.up();
  await expect.poll(() => eventServer.controls).toEqual(['panic']);
  await expect(cue).not.toHaveAttribute('data-holding', 'true');
});

test('holding Space on the focused panel for 600 ms stops; a short Space does not', async ({ page }) => {
  eventServer.sendFrame(5);
  await expect(page.getByTestId('hud')).toHaveAttribute('data-state', 'Running');
  const cue = page.getByTestId('cue');
  await cue.focus();
  await page.keyboard.down(' ');
  await page.waitForTimeout(150);
  await page.keyboard.up(' ');
  await page.waitForTimeout(400);
  expect(eventServer.controls).toEqual([]);
  await page.keyboard.down(' ');
  await page.waitForTimeout(600);
  await page.keyboard.up(' ');
  await expect.poll(() => eventServer.controls).toEqual(['panic']);
});

test('while holding, a hold on the panel still stops', async ({ page }) => {
  eventServer.publishHud({ type: 'showState', state: 'Holding' });
  await expect(page.getByTestId('action-face')).toHaveText('CONTINUE');
  await pressStage(page, 600);
  await expect.poll(() => eventServer.controls).toEqual(['panic']);
});

// F12a: the stage tap cycles Complete → Reset → Start. Takes reported in
// state (kept for the editor) never divert the Ready tap into a Clear rig.
test('the stage tap cycles Complete → Restart Song → Start, even with takes reported', async ({ page }) => {
  eventServer.publishHud({ type: 'hudState', state: { performanceState: 'Complete' } });
  await expect(page.getByTestId('hud')).toHaveAttribute('data-state', 'Complete');
  await page.getByTestId('cue').click();
  await expect.poll(() => eventServer.performanceActions).toEqual(['restart-song']);
  eventServer.publishHud({ type: 'hudState', state: { performanceState: 'Ready', takesPresent: true } });
  await expect(page.getByTestId('hud')).toHaveAttribute('data-state', 'Ready');
  await expect(page.getByTestId('status-primary')).not.toContainText(/Recorded takes/u);
  await page.getByTestId('cue').click();
  await expect.poll(() => eventServer.performanceActions).toEqual(['restart-song', 'start']);
  expect(eventServer.resets).toEqual([]);
});

test('Complete keeps the reset recipe visible in the song layout caption', async ({ page }) => {
  eventServer.publishHud(firstLoopFrame(100, 44, {
    performanceState: 'Complete',
    part: { name: 'Outro', bar: 2, bars: 2, index: 3, startBeat: 40 },
  }));
  await expect(page.getByTestId('song-layout')).toBeVisible();
  await expect(page.getByTestId('layout-caption')).toHaveText(
    'One control cycles: Stop → Reset → Start',
  );
});

// Maintainer, 2026-09-20: the prepare cell's priorities. "Tap to continue" and
// "Tap to reset" left it — both were a second copy of the action face — so
// what is left is: a fault always speaks; a terminal state is quiet; the
// secondary line still says what is next.
test('the prepare cell: a fault always speaks, a terminal state is quiet', async ({ page }) => {
  const primary = page.getByTestId('status-primary');
  eventServer.publishHud({ type: 'showState', state: 'Holding' });
  await expect(page.getByTestId('action-face')).toHaveText('CONTINUE');
  await expect(primary).toHaveText('');
  await expect(page.getByTestId('status-secondary')).toHaveText(/^Next: /u);
  eventServer.publishHud({ type: 'error', code: 'voice.exhausted', message: 'No loop voice available' });
  await expect(primary).toHaveText('No loop voice available');
  await expect(page.getByTestId('status')).toHaveAttribute('data-tone', 'error');
  eventServer.publishHud({ type: 'hudState', state: { performanceState: 'Complete', cue: { kicker: 'Complete', text: 'Tap to reset', tone: 'stopped' } } });
  await expect(primary).toHaveText('');
  eventServer.publishHud({ type: 'panic' });
  await expect(primary).toHaveText('');
  await expect(page.getByTestId('status')).not.toContainText(/error/iu);
});

test('the prepare cell during a capture: the track, and the bar on the detail line', async ({ page }) => {
  eventServer.publishHud(firstLoopFrame(6, 16, {
    performanceState: 'Running',
    part: { name: 'Capture', bar: 2, bars: 4, index: 1, startBeat: 12, nextName: null, nextBars: null },
    cue: { kicker: 'Now', text: 'Record Guitar A', tone: 'recording' },
    now: [{ label: 'Guitar A', source: 'Guitar', status: 'Recording', tone: 'recording' }],
  }));
  await expect(page.getByTestId('status-primary')).toHaveText('Guitar');
  await expect(page.getByTestId('status-kicker')).toHaveText('Recording · bar 2 of 2');
  await expect(page.getByTestId('status')).toHaveAttribute('data-tone', 'recording');
  await expect(page.getByTestId('status')).toHaveAttribute('data-flash', 'true');
  await expect(page.getByTestId('status-secondary')).toHaveText('Next: End of set');
});

test('a cue with nothing to prepare for leaves the cell quiet, and the next line still carries', async ({ page }) => {
  const songMap = { ...firstLoopSongMap(6), follow: 'wait' };
  eventServer.publishHud({
    type: 'hudState',
    beat: 20,
    state: {
      show: { index: 1, total: 2, song: 'First Loop', bpm: 6 },
      songMap,
      performanceState: 'Running',
      part: { name: 'Capture', bar: 3, bars: 4, index: 1, startBeat: 12, nextName: 'Build', nextBars: 2 },
      cue: { kicker: 'Up next', text: 'Play Guitar A', tone: 'warning', barsUntil: 1 },
    },
  });
  await expect(page.getByTestId('status')).toHaveAttribute('data-cue', 'Play Guitar A');
  await expect(page.getByTestId('status-primary')).toHaveText('');
  await expect(page.getByTestId('status-secondary')).toHaveText('Next: Build · 2 bars');
  // A stale non-performer cue yields to where we are.
  eventServer.publishSemanticHud({
    type: 'hudState',
    beat: 36,
    state: {
      show: { index: 1, total: 2, song: 'First Loop', bpm: 6 },
      songMap,
      performanceState: 'Running',
      part: { name: 'Outro', bar: 1, bars: 2, index: 3, startBeat: 36, nextName: null, nextBars: null },
      cue: { kicker: 'Ready', text: 'Rig and song preflight passed', tone: 'playing' },
    },
  });
  // This unit-scale fixture teleports sixteen beats without elapsed wall
  // time. Production reaches the same Part continuously; declare the
  // synthetic jump so the separate transport clock deliberately snaps.
  eventServer.publishTransportClock({
    beat: 36,
    observedAtUnixMs: Date.now(),
    discontinuity: 'jump',
  });
  // "Playing · Outro · bar 1 of 2" left the cell: the timeline and the beat
  // square already carry where we are.
  await expect(page.getByTestId('status-primary')).toHaveText('');
  await expect(page.getByTestId('status-secondary')).toHaveText('Next: Song 2 of 2 · Wait for Continue');
});

test('the secondary line names the follow action: wait, auto, auto after part', async ({ page }) => {
  const frame = (follow) => ({
    type: 'hudState',
    beat: 36,
    state: {
      show: { index: 2, total: 2, song: 'Last Song', bpm: 6 },
      songMap: { ...firstLoopSongMap(6), follow },
      performanceState: 'Running',
      part: { name: 'Outro', bar: 1, bars: 2, index: 3, startBeat: 36, nextName: null, nextBars: null },
      cue: { kicker: 'Ready', text: '', tone: 'playing' },
    },
  });
  const secondary = page.getByTestId('status-secondary');
  eventServer.publishHud(frame('wait'));
  await expect(secondary).toHaveText('Next: End of set · Wait for Continue');
  eventServer.publishHud(frame('auto'));
  await expect(secondary).toHaveText('Next: End of set · Auto-next');
  eventServer.publishHud(frame('autoAfterPart'));
  await expect(secondary).toHaveText('Next: End of set · Auto-next after part');
  eventServer.publishHud({ type: 'hudState', state: { performanceState: 'Ready' } });
  await expect(secondary).toHaveText(/^[\s ]*$/u);
});

test('a warning toast appears and clears on its own; a control rejection is a toast', async ({ page }) => {
  const toast = page.getByTestId('runtime-message');
  eventServer.publishHud({ type: 'assetInventoryChanged' });
  await expect(toast).toBeVisible();
  await expect(toast).toHaveAttribute('data-tone', 'warning');
  await expect(toast).toBeHidden({ timeout: 6_000 });
  // Non-error messages never surface.
  eventServer.publishHud({ type: 'manualOverride', target: 'Filter' });
  await expect(toast).toBeHidden();
});

// PFR (2026-09-08): the runtime's snapshot never carries a toast (message
// null). A snapshot arriving a moment after the event must not cut the toast
// short, and a snapshot must not be able to bring one back either.
test('a snapshot without a toast neither cuts a fresh toast short nor revives it', async ({ page }) => {
  const toast = page.getByTestId('runtime-message');
  eventServer.publishHud({ type: 'assetInventoryChanged' });
  await expect(toast).toBeVisible();
  const shown = await toast.textContent();
  eventServer.publishHud({ type: 'hudState', state: { performanceState: 'Ready', message: null } });
  await page.waitForTimeout(500);
  await expect(toast).toBeVisible();
  await expect(toast).toHaveText(shown);
  await expect(toast).toBeHidden({ timeout: 6_000 });
  eventServer.publishHud({ type: 'hudState', state: { performanceState: 'Ready', message: null } });
  await page.waitForTimeout(300);
  await expect(toast).toBeHidden();
});

// V2 (maintainer, 2026-09-07): this used to assert that Cancel rec and Re-record
// disabled while Paused. Both controls are gone, and their replacement makes
// the opposite claim on purpose — Paused is precisely when a performer has
// decided the take was bad, so Restart Song has to be reachable from there.
test('Stop stays available while Paused — terminal from every state — and so does Restart Set', async ({ page }) => {
  eventServer.sendFrame(5);
  await expect(page.getByTestId('hud')).toHaveAttribute('data-state', 'Running');
  eventServer.publishHud({ type: 'showState', state: 'Paused' });
  await expect(page.getByTestId('hud')).toHaveAttribute('data-state', 'Paused');
  await expect(page.getByRole('button', { name: 'Restart Set', exact: true })).toBeEnabled();
  await expect(page.getByTestId('action-face')).toHaveText('STOP');
  await pressStage(page, 600);
  await expect.poll(() => eventServer.controls).toEqual(['panic']);
});

// Live-smoke Finding A: the starter show's recorded loop keeps playing to
// the song end with no further scheduled event — the lane must still show
// the sustained playback, as a dimmed continuation of the capture.
function starterSongMap() {
  const plan = templateStarterShow();
  const compiled = compileSong(plan.songs[0], { schemaVersion: 2, rig: plan.rig });
  expect(compiled.errors).toEqual([]);
  return deriveSongMap(compiled, plan.songs[0]);
}

// S3b: a take sounds where a PLAY block is placed, so the Starter's take is
// two PLAY blocks (the rest of Record, then Listen) and the lane draws both;
// nothing is synthesized after the capture any more.
test('the PLAY blocks of a take draw as play spans after the record block', async ({ page }) => {
  eventServer.publishHud({ type: 'songMap', beat: 0, songMap: starterSongMap() });
  const layout = page.getByTestId('song-layout');
  await expect(layout).toBeVisible();
  const record = layout.locator('.layout-block.record');
  await expect(record).toHaveText('Take A');
  await expect(record).toHaveAttribute('aria-label', 'Record Take A');
  await expect(record).toHaveAttribute('data-start-bar', '2');
  // 1-bar starter capture (2026-09-01): record bar 2, play from bar 3.
  await expect(record).toHaveAttribute('data-bars', '1');
  const play = layout.locator('.layout-block.play');
  await expect(play).toHaveCount(2);
  await expect(play.first()).toContainText('Take A');
  await expect(play.first()).toHaveAttribute('aria-label', 'Play Take A');
  await expect(play.first()).toHaveAttribute('data-start-bar', '3');
  await expect(play.first()).toHaveAttribute('data-bars', '2');
  await expect(play.last()).toHaveAttribute('data-start-bar', '5');
  await expect(play.last()).toHaveAttribute('data-bars', '4');
  await expect(play.first()).not.toHaveClass(/continued/);
});

// Live-smoke Finding B: at the fixed-length capture's physical end the NOW
// pill flips RECORDING -> PLAYING, the beat lamp leaves REC, and the layout
// caption drops the word "recording" — even mid-part with no other events.
test('captureComplete releases the status line, the beat square, and the caption at the true capture end', async ({ page }) => {
  eventServer.publishHud({
    type: 'hudState',
    beat: 8,
    state: {
      performanceState: 'Running',
      show: { index: 1, total: 1, song: 'First Loop', bpm: 6 },
      songMap: starterSongMap(),
      part: { name: 'Record', bar: 2, bars: 4, index: 0, startBeat: 4 },
      now: [],
      next: [],
    },
  });
  eventServer.publishHud({
    type: 'actionQueued', beat: 7.5, targetBeat: 8, kind: 'recordLoop',
    actionId: 'take-a', source: 'Loop 1', loop: 'Take A', durationBars: 2,
  });
  eventServer.publishHud({
    type: 'position', beat: 8, partId: 'record', partName: 'Record',
    partBar: 2, partBars: 4,
  });
  const primary = page.getByTestId('status-primary');
  await expect(primary).toHaveText('Loop 1');
  await expect(page.getByTestId('status-kicker')).toHaveText('Recording · bar 1 of 2');
  await expect(page.getByTestId('status')).toHaveAttribute('data-tone', 'recording');
  await expect(page.getByTestId('beat-cell')).toHaveAttribute('data-mode', 'rec');
  await expect(page.getByTestId('layout-caption')).toContainText('recording');

  eventServer.publishHud({
    type: 'captureComplete', beat: 16, actionId: 'take-a',
    source: 'Loop 1', loop: 'Take A', onFinish: 'play',
  });
  await expect(page.getByTestId('status-kicker')).not.toContainText('Recording');
  await expect(page.getByTestId('status')).not.toHaveAttribute('data-flash', 'true');
  await expect(page.getByTestId('beat-cell')).toHaveAttribute('data-mode', 'play');
  await expect(page.getByTestId('layout-caption')).not.toContainText('recording');
});

// The stage is tapped like a button: it must not select its text, it must
// press visibly from pointer-down, and it must be reachable by keyboard.
test('the action panel behaves like a button: no text selection, press feedback, keyboard', async ({ page }) => {
  const cue = page.getByTestId('cue');
  await expect(cue).toHaveAttribute('role', 'button');
  await expect(cue).toHaveAttribute('tabindex', '0');
  const userSelect = await cue.evaluate((node) => getComputedStyle(node).userSelect
    || getComputedStyle(node).webkitUserSelect);
  expect(userSelect).toBe('none');

  eventServer.publishHud({ type: 'showState', state: 'Holding' });
  await expect(page.getByTestId('hud')).toHaveAttribute('data-state', 'Holding');
  const box = await cue.boundingBox();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  await expect(cue).toHaveAttribute('data-pressed', 'true');
  await page.mouse.up();
  await expect(cue).not.toHaveAttribute('data-pressed', 'true');
  await expect.poll(() => eventServer.controls).toEqual(['continue']);

  // The page re-syncs after a control, so put it back in Holding before the
  // keyboard path is exercised.
  eventServer.publishHud({ type: 'showState', state: 'Holding' });
  await expect(page.getByTestId('hud')).toHaveAttribute('data-state', 'Holding');
  await cue.focus();
  await page.keyboard.press('Enter');
  await expect.poll(() => eventServer.controls).toEqual(['continue', 'continue']);
});

// V1a. view.cue has two writers: the event stream, through the reducer, and
// the /state snapshot, through mergeSnapshot. requestState() runs after every
// action and on reconnect — exactly when an operation is also publishing
// metrics — so a snapshot fetched BEFORE an event can be applied AFTER it and
// overwrite fresher news with older. That is the only route that can put a
// terminal chip over a running operation, which is what the maintainer photographed on
// 2026-09-06: COMPLETE above "CLEARING TAKES AND PREPARING".
// Red for the right reason, established by instrumenting each step: the click
// lands, the hook fires, and status-primary correctly reads "Clearing takes and
// preparing" — the operation IS live. Only the kicker regresses, because the
// primary line reads setupProgress.headline while the kicker reads view.cue,
// which the late snapshot overwrites. That is the maintainer's frame 2 exactly.
test('a /state snapshot fetched before an event never overwrites the cue that event wrote', async ({ page }) => {
  await eventServer.close();
  eventServer = await startFakeEventServer({ stateDelayMs: 1_500 });
  await page.goto(eventServer.bootstrapUrl);
  await expect(page.getByTestId('connection')).toHaveAttribute('data-connected', 'true');

  // The snapshot the runtime will answer with: a cue from before the operation.
  eventServer.sendFrame(5);
  await expect(page.getByTestId('status')).toHaveAttribute('data-cue', /.+/u);

  // The runtime begins a Reset the instant the snapshot is asked for, so the
  // snapshot in flight is already describing the past when it answers.
  let hookFired = 0;
  eventServer.onStateRequest = () => {
    hookFired += 1;
    eventServer.publishHud({
      type: 'setupMetric', operation: 'reset', phase: 'clearRig', status: 'started', beat: 5,
    });
  };
  await page.locator('[data-performance-action="toggle"]').click();
  await expect.poll(() => eventServer.performanceActions).toContain('pause');
  await expect.poll(() => hookFired).toBeGreaterThan(0);
  await expect(page.getByTestId('status-primary')).toContainText('Clearing takes and preparing');
  const cue = page.getByTestId('status');

  // The stale snapshot lands here. It must not be able to reinstate the older
  // cue over an operation that started after it was asked for. The maintainer,
  // 2026-09-20: the prepare cell no longer PRINTS the cue's words, so what
  // V1a is really about — `view.cue` itself — is watched on `data-cue`.
  await expect(cue).toHaveAttribute('data-cue', 'Clearing recorded takes');
  await page.waitForTimeout(2_500);
  await expect(cue).toHaveAttribute('data-cue', 'Clearing recorded takes');
});

// V6: the performer HUD turned out to be already covered, and it is worth
// recording why rather than adding a test that pretends otherwise. When the
// runtime dies the stale overlay drops over the controls and *intercepts
// pointer events* — a performer cannot reach a control to send a doomed fetch
// at all, so the browser's own "Failed to fetch" never gets a chance to appear.
// (A disabled-state probe misses this: the buttons stay enabled; they are
// simply covered.) Only the editor lacked the story, and V6 fixed it there.
test('a dead runtime covers the HUD controls with performer language, not a fetch error', async ({ page }) => {
  eventServer.sendFrame(5);
  await expect(page.getByTestId('hud')).toHaveAttribute('data-state', 'Running');
  await eventServer.close();

  const overlay = page.getByTestId('stale-overlay');
  await expect(overlay).toBeVisible();
  await expect(page.getByTestId('stale-text')).toContainText(/connection lost/iu);
  const body = page.locator('body');
  await expect(body).not.toContainText(/Failed to fetch/iu);
  await expect(body).not.toContainText(/NetworkError/iu);
  await expect(body).not.toContainText(/load failed/iu);
});

// H9 (finding 2). V1a's guard dropped only `cue` from a snapshot that was
// overtaken in flight; performanceState, recoveryAction and Song data still
// merged blindly, so a late /state could put an older STOP face over a newer
// CONTINUE while keeping the newer cue. This is the transport face VR signs.
test('a /state snapshot fetched before a state event never overwrites the face that event wrote', async ({ page }) => {
  await eventServer.close();
  eventServer = await startFakeEventServer({ stateDelayMs: 1_500 });
  await page.goto(eventServer.bootstrapUrl);
  await expect(page.getByTestId('connection')).toHaveAttribute('data-connected', 'true');

  eventServer.sendFrame(5);
  await expect(page.getByTestId('hud')).toHaveAttribute('data-state', 'Running');
  await expect(page.getByTestId('action-face')).toHaveText('STOP');

  // The runtime reaches a hold and moves to the next Song the instant the
  // snapshot is asked for: the response in flight describes the past.
  let hookFired = 0;
  eventServer.onStateRequest = () => {
    hookFired += 1;
    eventServer.publishHud({
      type: 'hudState',
      state: {
        performanceState: 'Holding',
        show: { index: 2, total: 2, song: 'Second Song', songId: 'second', bpm: 96 },
      },
    });
  };
  await page.getByRole('button', { name: 'Hold Section', exact: true }).click();
  await expect.poll(() => eventServer.controls).toEqual(['hold']);
  await expect.poll(() => hookFired).toBeGreaterThan(0);
  await expect(page.getByTestId('hud')).toHaveAttribute('data-state', 'Holding');
  await expect(page.getByTestId('action-face')).toHaveText('CONTINUE');
  await expect(page.getByTestId('song-name')).toHaveText('Second Song');

  // The stale snapshot lands here: Running, Song 1. It must not win.
  await page.waitForTimeout(2_500);
  await expect(page.getByTestId('hud')).toHaveAttribute('data-state', 'Holding');
  await expect(page.getByTestId('action-face')).toHaveText('CONTINUE');
  await expect(page.getByTestId('song-name')).toHaveText('Second Song');
  await expect(page.getByTestId('show-position')).toHaveText('2 of 2');
});

// H9 (finding 3). The engine accepts Hold only in Running and Skip only in
// Running or Holding (core/sched/state-machine.js). The maintainer's ruling: a control
// that cannot act must look like it.
// PFR (maintainer, 2026-09-08): Skip Section is hidden; its rule stays in hud.js
// CONTROL_STATES for the day it returns.
test('Hold is offered only while Running', async ({ page }) => {
  const hold = page.getByRole('button', { name: 'Hold Section', exact: true });
  const setState = (state) => eventServer.publishHud({
    type: 'hudState',
    state: {
      performanceState: state,
      show: { index: 1, total: 2, song: 'First Loop', songId: 'first-loop', bpm: 100 },
    },
  });

  setState('Running');
  await expect(page.getByTestId('hud')).toHaveAttribute('data-state', 'Running');
  await expect(hold).toBeEnabled();

  setState('Holding');
  await expect(page.getByTestId('hud')).toHaveAttribute('data-state', 'Holding');
  await expect(hold).toBeDisabled();

  setState('CountIn');
  await expect(page.getByTestId('hud')).toHaveAttribute('data-state', 'CountIn');
  await expect(hold).toBeDisabled();

  setState('Transitioning');
  await expect(page.getByTestId('hud')).toHaveAttribute('data-state', 'Transitioning');
  await expect(hold).toBeDisabled();

  setState('Paused');
  await expect(page.getByTestId('hud')).toHaveAttribute('data-state', 'Paused');
  await expect(hold).toBeDisabled();
});

// H9 (finding 5). Continue had its own fetch: no catch and no pending
// protection, so a network failure was an unhandled rejection and repeated
// taps overlapped. It goes through the shared control handler like the rest.
test('a repeated Continue tap while one is in flight sends one Continue', async ({ page }) => {
  await eventServer.close();
  eventServer = await startFakeEventServer({ controlDelayMs: 800 });
  await page.goto(eventServer.bootstrapUrl);
  await expect(page.getByTestId('connection')).toHaveAttribute('data-connected', 'true');
  eventServer.publishHud({ type: 'showState', state: 'Holding' });
  await expect(page.getByTestId('action-face')).toHaveText('CONTINUE');

  const cue = page.getByTestId('cue');
  await cue.click();
  await cue.click();
  await cue.click();
  await page.waitForTimeout(1_500);
  expect(eventServer.controls).toEqual(['continue']);
});

test('a Continue that never reaches the runtime is a warning toast, not an unhandled rejection', async ({ page }) => {
  const pageErrors = [];
  page.on('pageerror', (error) => pageErrors.push(error.message));
  eventServer.publishHud({ type: 'showState', state: 'Holding' });
  await expect(page.getByTestId('action-face')).toHaveText('CONTINUE');
  await page.route('**/control', (route) => route.abort('connectionrefused'));

  await page.getByTestId('cue').click();
  const toast = page.getByTestId('runtime-message');
  await expect(toast).toBeVisible();
  await expect(toast).toHaveAttribute('data-tone', 'warning');
  await expect(toast).toContainText(/Continue/u);
  await expect(toast).not.toContainText(/Failed to fetch/iu);
  await expect(toast).not.toContainText(/NetworkError/iu);
  await expect(toast).not.toContainText(/load failed/iu);
  expect(pageErrors).toEqual([]);
  // Still Holding: the tap changed nothing and the face still offers Continue.
  await expect(page.getByTestId('action-face')).toHaveText('CONTINUE');
});

// Part B (maintainer at the rig, 2026-09-20). The performer face is the one line a
// performer trusts mid-set, and a read-back refusal put "Rack chain read-back
// did not match" into it. Plainest, no blame: name what stopped, name nobody.
test('an internal fault reaches the performer face as one plain line', async ({ page }) => {
  await eventServer.close();
  eventServer = await startFakeEventServer({
    performanceFailure: {
      code: 'transition.variation_readback',
      message: 'Rack variation read-back did not match',
      details: { recoveryAction: 'restart-song', track: 'ARR-S2-MIDI', variation: 3 },
    },
  });
  await page.goto(eventServer.bootstrapUrl);
  await expect(page.getByTestId('connection')).toHaveAttribute('data-connected', 'true');

  await page.getByTestId('cue').click();
  await expect.poll(() => eventServer.performanceActions).toEqual(['start']);
  const message = page.getByTestId('runtime-message');
  await expect(message).toContainText('Something went wrong — the kit change didn\'t take.');
  await expect(message).not.toContainText('read-back');
  await expect(message).not.toContainText('ARR-S2-MIDI');
});

// The maintainer at the rig, 2026-09-21: "pressing restart doesnt help". Takes on Song
// 2, performer on Song 1 of 4. The runtime asked for `reset` — Restart Set,
// which clears the rig — because the takes belong to another Song, and the
// HUD answered with RESTART SONG, which clears the Song in hand and can never
// clear Song 2's. PF6 (1f708d8) split one `reset` face into two and converted
// only one of the two call sites.
test('a refusal that needs Restart Set offers Restart Set, and only on a hold', async ({ page }) => {
  await eventServer.close();
  eventServer = await startFakeEventServer({
    performanceFailure: {
      code: 'slot.capture_occupied',
      message: 'Recorded takes on Song 2 — hold Restart Set, then Start',
      details: {
        recoveryAction: 'restart-set',
        occupiedCaptures: [{
          songId: 'song-2', source: 'Guitar', loop: 'Guitar A', track: 'ARR-L1-Audio', slot: 0,
        }],
      },
    },
  });
  await page.goto(eventServer.bootstrapUrl);
  await expect(page.getByTestId('connection')).toHaveAttribute('data-connected', 'true');

  await page.getByTestId('cue').click();
  await expect.poll(() => eventServer.performanceActions).toEqual(['start']);
  const face = page.getByTestId('action-face');
  await expect(face).toHaveText('RESTART SET');
  await expect(page.getByTestId('cue')).toHaveAttribute('data-face', 'restart-set');

  // A tap sends nothing: Restart Set throws away every recorded take, so it
  // takes the same 500 ms hold the glyph does (HP2).
  await page.getByTestId('cue').click();
  await page.waitForTimeout(250);
  expect(eventServer.performanceActions).toEqual(['start']);

  // The hold fires it.
  const box = await page.getByTestId('cue').boundingBox();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  await page.waitForTimeout(700);
  await page.mouse.up();
  await expect.poll(() => eventServer.performanceActions).toEqual(['start', 'reset']);
});

// Series OD (maintainer, 2026-09-30): an OVERDUB window on the song map, and its row.
function overdubSongMap() {
  const plan = overdubShow();
  const compiled = compileSong(plan.songs[0], { schemaVersion: 2, rig: plan.rig });
  expect(compiled.errors).toEqual([]);
  return deriveSongMap(compiled, plan.songs[0]);
}

test('OD2: the song map draws an OVERDUB block on the loop\'s lane and the click row leads into it', async ({ page }) => {
  eventServer.publishHud({ type: 'songMap', beat: 0, songMap: overdubSongMap() });
  const layout = page.getByTestId('song-layout');
  await expect(layout).toBeVisible();
  const overdub = layout.locator('[data-lane="Bass"] .layout-block.overdub');
  await expect(overdub).toHaveCount(1);
  await expect(overdub).toHaveText('Bass A');
  await expect(overdub).toHaveAttribute('aria-label', 'Overdub Bass A');
  await expect(overdub).toHaveAttribute('data-start-bar', '5');
  await expect(overdub).toHaveAttribute('data-bars', '2');
  // leadIn: the first passage's lead-in is the count-in bar (clipped off the
  // map); the OVERDUB's own lead-in bar, bar 4, is the one click block drawn.
  const clicks = layout.locator('.layout-block.click');
  await expect(clicks).toHaveCount(1);
  await expect(clicks).toHaveAttribute('data-start-bar', '4');
  await expect(clicks).toHaveAttribute('data-bars', '1');
});

test('OD2: an OVERDUB row reads Overdubbing in the record tone and overdubComplete returns it to playing', async ({ page }) => {
  eventServer.publishHud({
    type: 'hudState',
    beat: 16,
    state: {
      performanceState: 'Running',
      show: { index: 1, total: 1, song: 'Overdub Song', bpm: 120 },
      songMap: overdubSongMap(),
      part: { name: 'Jam', bar: 5, bars: 8, index: 0, startBeat: 0 },
      now: [],
      next: [],
    },
  });
  eventServer.publishHud({
    type: 'actionQueued', beat: 15.5, targetBeat: 16, kind: 'overdubLoop',
    actionId: 'bass-a-overdub', source: 'Bass', loop: 'Bass A', durationBars: 2,
  });
  eventServer.publishHud({
    type: 'position', beat: 16, partId: 'jam', partName: 'Jam', partBar: 5, partBars: 8,
  });
  await expect(page.getByTestId('status-primary')).toHaveText('Bass');
  await expect(page.getByTestId('status-kicker')).toHaveText('Overdubbing · bar 1 of 2');
  await expect(page.getByTestId('status')).toHaveAttribute('data-tone', 'recording');
  await expect(page.getByTestId('beat-cell')).toHaveAttribute('data-mode', 'rec');

  eventServer.publishHud({
    type: 'overdubComplete', beat: 24, actionId: 'bass-a-overdub', source: 'Bass', loop: 'Bass A',
  });
  await expect(page.getByTestId('status-kicker')).not.toContainText('Overdubbing');
  await expect(page.getByTestId('beat-cell')).toHaveAttribute('data-mode', 'play');
});
