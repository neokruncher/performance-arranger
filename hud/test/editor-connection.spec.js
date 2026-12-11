// CONNECTED is a claim about two hops, and the editor only ever checked one.
//
// On 2026-09-05 the Live bridge was dead — Max console flooding "Node script
// not ready" — while the editor's indicator sat green, because the indicator
// was set from the WebSocket `open` event and nothing else. The runtime has
// always known better: `runtimeState.bridge` tracks pending|ready|error|
// stopped and is published as a `bridge` frame. Nothing consumed it.
//
// The second half is the other end of the same failure: when the runtime
// refuses, it already says what fixes it (`recoveryAction`), and the editor
// printed that as a text row — "Recovery action · reset" — beside the refusal
// instead of as the control. "Recorded takes present — Reset, then Start" is
// one click, not a five-step hunt through the Advanced menu.
import { expect, test } from '@playwright/test';
import { startFakeEventServer } from './fake-event-server.mjs';

let eventServer;

async function openAdvanced(page) {
  const menu = page.getByTestId('advanced-menu');
  if (!(await menu.evaluate((node) => node.open))) await menu.locator('summary').click();
}

test.afterEach(async () => {
  await eventServer?.close();
  eventServer = undefined;
});

test('a dead Live bridge cannot read as CONNECTED', async ({ page }) => {
  eventServer = await startFakeEventServer();
  await page.goto(eventServer.editorBootstrapUrl);
  const connection = page.getByTestId('editor-connection');
  await expect(connection).toHaveAttribute('data-connected', 'true');

  eventServer.publishBridge('error');
  await expect(connection).toHaveAttribute('data-connected', 'false');
  // "Disconnected" is reachable only from the socket close handler, so this
  // wording is itself the proof that the two hops are reported separately.
  await expect(connection).toHaveText('Live bridge failed');

  // Same socket throughout: a recovery on the far hop turns it green again
  // with no reconnect.
  eventServer.publishBridge('ready');
  await expect(connection).toHaveAttribute('data-connected', 'true');
  await expect(connection).toHaveText('Connected');
});

test('a bridge nobody has spoken about yet does not cry wolf', async ({ page }) => {
  // 'pending' is where a runtime restart leaves a healthy bridge that simply
  // never re-announced itself. A permanent false warning would be worse than
  // the false green it replaced.
  eventServer = await startFakeEventServer();
  await page.goto(eventServer.editorBootstrapUrl);
  const connection = page.getByTestId('editor-connection');
  await expect(connection).toHaveAttribute('data-connected', 'true');
  eventServer.publishBridge('pending');
  await expect(connection).toHaveText('Connected');
  await expect(connection).toHaveAttribute('data-connected', 'true');
});

test('a bridge the circuit found unreachable turns the indicator', async ({ page }) => {
  // The case the announcements alone cannot catch: a stale runtime whose Max
  // link is severed never hears bridge_stopped, so only the circuit knows.
  eventServer = await startFakeEventServer();
  await page.goto(eventServer.editorBootstrapUrl);
  const connection = page.getByTestId('editor-connection');
  await expect(connection).toHaveAttribute('data-connected', 'true');
  eventServer.publishBridge('unreachable');
  await expect(connection).toHaveText('Live not responding');
  await expect(connection).toHaveAttribute('data-connected', 'false');
});

test('a bridge that stopped before the editor opened is never green', async ({ page }) => {
  eventServer = await startFakeEventServer();
  eventServer.publishBridge('stopped');
  await page.goto(eventServer.editorBootstrapUrl);
  const connection = page.getByTestId('editor-connection');
  await expect(connection).toHaveText('Live bridge stopped');
  await expect(connection).toHaveAttribute('data-connected', 'false');
});

test('a refusal carrying recoveryAction renders the control, not a text row', async ({ page }) => {
  eventServer = await startFakeEventServer({
    preflightFailure: {
      code: 'slot.capture_occupied',
      message: 'Recorded takes on another Song — hold Restart Set, then Start',
      details: {
        recoveryAction: 'reset',
        occupiedCaptures: [{
          songId: 'northern-lights', track: 'ARR-L1-Audio', slot: 0, source: 'Guitar', loop: 'Guitar A',
        }],
      },
    },
  });
  await page.goto(eventServer.editorBootstrapUrl);
  await expect(page.getByTestId('editor-connection')).toHaveAttribute('data-connected', 'true');
  await openAdvanced(page);
  await page.getByTestId('preflight').click();

  const banner = page.getByTestId('validation');
  await expect(banner).toHaveAttribute('data-tone', 'warning');
  await expect(banner).not.toContainText('Recovery action');

  const recovery = page.getByTestId('recovery-reset');
  await expect(recovery).toBeEnabled();
  // The open Advanced menu overlays the banner's first line.
  await page.getByTestId('advanced-menu').locator('summary').click();
  // Clearing takes is destructive, so it keeps its confirmation.
  page.on('dialog', (dialog) => { void dialog.accept(); });
  await recovery.click();
  await expect.poll(() => eventServer.resets.length).toBeGreaterThan(0);
});

// KR walk (maintainer, 2026-09-15): recorded takes are not a fault. The refusal read
// "Preflight failed" in red, said its message twice and listed ids
// (`song-1`, `loop-midi-1`). It is one amber notice in words, whichever of the
// runtime's two shapes carried it: the early slot probe's occupiedCaptures, or
// a Song preflight's issues.
const TAKES_REFUSALS = {
  'the early slot probe': {
    code: 'slot.capture_occupied',
    message: 'Recorded takes on this Song — Restart Song for a fresh take',
    details: {
      recoveryAction: 'restart-song',
      occupiedCaptures: [{
        songId: 'northern-lights', source: 'Guitar', loop: 'Guitar A', laneId: 'lane-audio-1', track: 'ARR-L1-Audio', slot: 0,
      }],
    },
  },
  'a Song preflight': {
    code: 'preflight.song',
    message: 'Recorded takes on this Song — Restart Song for a fresh take',
    details: {
      songId: 'northern-lights',
      issues: [{
        code: 'slot.capture_occupied',
        message: 'mutable capture slot is not empty',
        details: { songId: 'northern-lights', source: 'Guitar', loop: 'Guitar A', track: 'ARR-L1-Audio', slot: 0 },
      }],
    },
  },
};

for (const [shape, preflightFailure] of Object.entries(TAKES_REFUSALS)) {
  test(`recorded takes from ${shape} are one amber notice in words`, async ({ page }) => {
    eventServer = await startFakeEventServer({ preflightFailure });
    await page.goto(eventServer.editorBootstrapUrl);
    await expect(page.getByTestId('editor-connection')).toHaveAttribute('data-connected', 'true');
    await openAdvanced(page);
    await page.getByTestId('preflight').click();

    const banner = page.getByTestId('validation');
    // One take is still worth naming; the action offered is the button that
    // is actually beside it (maintainer, 2026-09-21).
    const sentence = 'Northern Lights has a recorded take on Guitar A. Clear takes to record a fresh one.';
    await expect(banner).toContainText(sentence);
    await expect(banner).toHaveAttribute('data-tone', 'warning');
    await expect(banner).not.toContainText(/Preflight failed|northern-lights|lane-audio|ARR-|Slot/u);
    // Once on the page: the transient notice does not repeat it.
    await expect(page.getByTestId('editor-notice')).not.toContainText(/Recorded takes|already has a take/u);
  });
}

// The maintainer at the rig, 2026-09-21: this read as five loop names run together, a
// singular "one" after them, and an instruction naming a control that is not
// on this screen — while the button beside it said Clear takes. Now: the Song
// and the count, and the one action that is there.
test('recorded takes on another Song name the Song, the count, and Clear takes', async ({ page }) => {
  eventServer = await startFakeEventServer({
    preflightFailure: {
      code: 'slot.capture_occupied',
      message: 'Recorded takes on another Song — hold Restart Set, then Start',
      details: {
        recoveryAction: 'restart-set',
        occupiedCaptures: [
          { songId: 'elsewhere', source: 'Synth', loop: 'Synth A', track: 'ARR-L1-MIDI', slot: 1 },
          { songId: 'elsewhere', source: 'Synth', rerecord: true, track: 'ARR-L1-MIDI', slot: 2 },
        ],
      },
    },
  });
  await page.goto(eventServer.editorBootstrapUrl);
  await expect(page.getByTestId('editor-connection')).toHaveAttribute('data-connected', 'true');
  await openAdvanced(page);
  await page.getByTestId('preflight').click();

  // An id the plan does not know is not printed either: it is "another Song".
  await expect(page.getByTestId('validation')).toContainText(
    'Another Song has 2 recorded takes. Clear takes to record fresh ones.',
  );
  // The loop names are gone from the sentence: the lane cards carry those, and
  // a run-on list of them was what made this unreadable.
  await expect(page.getByTestId('validation')).not.toContainText('Synth A');
  await expect(page.getByTestId('recovery-restart-set')).toHaveText('Clear takes');
});

// Maintainer, 2026-09-21: "we need a simple path for the performer - when perform is
// selected can we just do a prelight and a clear track and drive forward
// without duelling error messages?" Perform prepares the Rig on the way, and
// recorded takes in the way are cleared rather than reported. No dialog: the maintainer
// chose "just do it, then say so", and only managed capture slots are touched.
test('Perform clears the takes in its way, says so, and hands off Ready', async ({ page }) => {
  eventServer = await startFakeEventServer({
    preflightFailure: {
      code: 'slot.capture_occupied',
      message: 'Recorded takes on another Song — hold Restart Set, then Start',
      details: {
        recoveryAction: 'reset',
        occupiedCaptures: [{
          songId: 'northern-lights', source: 'Guitar', loop: 'Guitar A', track: 'ARR-L1-Audio', slot: 0,
        }],
      },
    },
  });
  await page.goto(eventServer.editorBootstrapUrl);
  await expect(page.getByTestId('editor-connection')).toHaveAttribute('data-connected', 'true');

  // Nothing is asked on the way to the stage.
  const asked = [];
  page.on('dialog', (dialog) => { asked.push(dialog.message()); void dialog.dismiss(); });

  await page.getByTestId('perform').click();
  await expect(page.getByTestId('hud')).toBeVisible();
  expect(asked).toEqual([]);
  expect(eventServer.resets.map(({ songId }) => songId)).toEqual(['northern-lights']);
  // Checked, refused, cleared, checked again.
  expect(eventServer.preflightRuns).toBe(2);
});

// A refusal Perform cannot resolve on its own keeps the performer in the
// editor, where it can be fixed, and says what is wrong exactly once.
test('Perform stops on a refusal that needs a person, and names it', async ({ page }) => {
  eventServer = await startFakeEventServer({
    preflightFailure: {
      code: 'source_preflight_stale',
      message: 'Prepared Sources are missing required input, instrument, or compatible track state',
      details: {
        issues: [{
          code: 'source.instrument_missing', trackAlias: 'ARR-L1-MIDI',
          name: 'Bass', status: 'needs_instrument',
        }],
      },
    },
  });
  await page.goto(eventServer.editorBootstrapUrl);
  await expect(page.getByTestId('editor-connection')).toHaveAttribute('data-connected', 'true');

  await page.getByTestId('perform').click();
  await expect(page.getByTestId('editor-notice')).toContainText(/instrument/iu);
  // Still in the editor: the fix is here, not on the stage.
  await expect(page.getByTestId('hud')).toHaveCount(0);
  expect(eventServer.resets).toEqual([]);
});

// KR walk (maintainer, 2026-09-15): Preflight refused with "Restart Song for a fresh
// take" and Restart Song lives on the Perform page, so the editor could see the
// problem and not fix it. "Clear takes" is on the notice and in Advanced, it
// asks first, it clears the Song the takes are ON, and it runs Preflight again.
test('Clear takes on the notice clears the Song the takes are on, then re-runs Preflight', async ({ page }) => {
  eventServer = await startFakeEventServer({
    preflightFailure: {
      code: 'slot.capture_occupied',
      message: 'Recorded takes on this Song — Restart Song for a fresh take',
      details: {
        recoveryAction: 'restart-song',
        occupiedCaptures: [{
          songId: 'northern-lights', source: 'Guitar', loop: 'Guitar A', track: 'ARR-L1-Audio', slot: 0,
        }],
      },
    },
  });
  await page.goto(eventServer.editorBootstrapUrl);
  await expect(page.getByTestId('editor-connection')).toHaveAttribute('data-connected', 'true');
  await openAdvanced(page);
  await page.getByTestId('preflight').click();
  await expect(page.getByTestId('validation')).toHaveAttribute('data-tone', 'warning');
  const runsBefore = eventServer.preflightRuns;
  await page.getByTestId('advanced-menu').locator('summary').click();

  // It asks first, and it counts the takes it found.
  const asked = [];
  page.on('dialog', (dialog) => { asked.push(dialog.message()); void dialog.accept(); });
  await page.getByTestId('recovery-restart-song').click();
  await expect.poll(() => asked.length).toBe(1);
  expect(asked[0]).toContain('Clear 1 take from Northern Lights?');
  expect(asked[0]).toContain("This can't be undone");

  await expect.poll(() => eventServer.resets.map(({ songId }) => songId)).toEqual(['northern-lights']);
  // Preflight runs again, so the notice answers for itself.
  await expect.poll(() => eventServer.preflightRuns).toBeGreaterThan(runsBefore);
  await expect(page.getByTestId('editor-notice')).toContainText('Cleared');
});

test('Clear takes in Advanced clears the Song open in the editor, and asks first', async ({ page }) => {
  eventServer = await startFakeEventServer();
  await page.goto(eventServer.editorBootstrapUrl);
  await expect(page.getByTestId('editor-connection')).toHaveAttribute('data-connected', 'true');
  await openAdvanced(page);

  const asked = [];
  page.on('dialog', (dialog) => { asked.push(dialog.message()); void dialog.dismiss(); });
  await page.getByTestId('clear-takes').click();
  await expect.poll(() => asked.length).toBe(1);
  // No Preflight has run, so no take is known by name — it still says what it does.
  expect(asked[0]).toContain('Clear recorded takes from Northern Lights?');
  // Dismissed means nothing was cleared.
  expect(eventServer.resets).toEqual([]);
});

// The maintainer's ruling, 2026-09-22: no editing while the Set plays. Clear takes is
// behind the editor's lock with everything else; the lock says why.
test('Clear takes cannot be reached while the Set is running', async ({ page }) => {
  eventServer = await startFakeEventServer();
  await page.goto(eventServer.editorBootstrapUrl);
  await expect(page.getByTestId('editor-connection')).toHaveAttribute('data-connected', 'true');
  eventServer.setPerformanceStatus('active');
  // The Show's own event reloads the editor's state, which is how it learns.
  eventServer.publishSemanticHud({ type: 'showState', state: 'Running', beat: 0 });
  await expect(page.getByTestId('show-lock')).toBeVisible();
  await expect(page.getByTestId('show-lock')).toContainText('Set is playing — Stop to edit');
  await expect(page.getByTestId('preflight')).toBeDisabled();

  const asked = [];
  page.on('dialog', (dialog) => { asked.push(dialog.message()); void dialog.dismiss(); });
  // The Advanced menu is under the lock: a click on it opens nothing.
  await page.getByTestId('advanced-menu').locator('summary').click({ force: true });
  expect(await page.getByTestId('advanced-menu').evaluate((node) => node.open)).toBe(false);
  // Nor does a click aimed at Clear takes itself, forced past the menu.
  await page.getByTestId('clear-takes').dispatchEvent('click');
  expect(asked).toEqual([]);
  expect(eventServer.resets).toEqual([]);
});

test('a Source refusal opens the Source Bank that fixes it', async ({ page }) => {
  eventServer = await startFakeEventServer({
    preflightFailure: {
      code: 'source_preflight_stale',
      message: 'Prepared Sources are missing required input, instrument, or compatible track state',
      details: {
        generation: 3,
        issues: [{
          id: 'source-midi-1', trackAlias: 'ARR-S1-MIDI', type: 'midi', status: 'needs_instrument',
        }],
        recoveryAction: 'openSourceBank',
      },
    },
  });
  await page.goto(eventServer.editorBootstrapUrl);
  await expect(page.getByTestId('editor-connection')).toHaveAttribute('data-connected', 'true');
  await openAdvanced(page);
  await page.getByTestId('preflight').click();

  await expect(page.getByTestId('validation')).toContainText('Synth needs an instrument');
  await page.getByTestId('recovery-openSourceBank').click();
  await expect.poll(() => page.evaluate(() => (
    document.querySelector('[data-testid="source-bank"]').contains(document.activeElement)
  ))).toBe(true);
});

// V6: on 2026-09-06 the runtime stopped at 16:44:03 — the journal ends on a
// normal heartbeat with zero errors — and the open editor tab showed the
// browser's own "Failed to fetch" above a stale green "Preflight passed". The
// handoff still named port 47655 and a process that no longer existed.
//
// F7c already handles a *replaced* session ("session replaced — open the new
// link"). A runtime that is simply gone had no story at all and fell through to
// raw browser wording, over content that still read as current truth.
test('a runtime that is gone says so in performer language, not "Failed to fetch"', async ({ page }) => {
  eventServer = await startFakeEventServer();
  await page.goto(eventServer.editorBootstrapUrl);
  await expect(page.getByTestId('editor-connection')).toHaveAttribute('data-connected', 'true');
  await openAdvanced(page);
  await page.getByTestId('preflight').click();
  await expect(page.getByTestId('validation')).toContainText('Preflight passed');

  // The runtime goes away underneath the open tab.
  await eventServer.close();
  eventServer = undefined;
  await openAdvanced(page);
  await page.getByTestId('preflight').click();

  const notice = page.getByTestId('editor-notice');
  await expect(notice).toContainText(/no longer running/iu);
  await expect(notice).toContainText(/Open Editor/u);
  await expect(notice).not.toContainText(/Failed to fetch/iu);
  await expect(notice).not.toContainText(/NetworkError/iu);
  await expect(notice).not.toContainText(/load failed/iu);
});

test('content behind a dead runtime is marked stale, not presented as current', async ({ page }) => {
  eventServer = await startFakeEventServer();
  await page.goto(eventServer.editorBootstrapUrl);
  await openAdvanced(page);
  await page.getByTestId('preflight').click();
  const validation = page.getByTestId('validation');
  await expect(validation).toContainText('Preflight passed');
  await expect(validation).toHaveAttribute('data-stale', 'false');

  await eventServer.close();
  eventServer = undefined;
  await openAdvanced(page);
  await page.getByTestId('preflight').click();

  // The green banner is still on screen; it must stop claiming to be true.
  await expect(validation).toHaveAttribute('data-stale', 'true');
});

// H9 (finding 4). markRuntimeGone set the flag and nothing cleared it, so a
// transient failure left "Connected" beside "device stopped responding" and a
// stale-marked banner for the life of the tab. A successful authoritative
// resync clears it: the runtime that answered /editor/state is, by that fact,
// running.
test('a runtime that comes back clears the gone marker on the next authoritative resync', async ({ page }) => {
  eventServer = await startFakeEventServer();
  const { port, token } = eventServer;
  await page.goto(eventServer.editorBootstrapUrl);
  await expect(page.getByTestId('editor-connection')).toHaveAttribute('data-connected', 'true');
  await openAdvanced(page);
  await page.getByTestId('preflight').click();
  const validation = page.getByTestId('validation');
  await expect(validation).toContainText('Preflight passed');

  await eventServer.close();
  eventServer = undefined;
  await openAdvanced(page);
  await page.getByTestId('preflight').click();
  await expect(page.getByTestId('editor-notice')).toContainText(/no longer running/iu);
  await expect(validation).toHaveAttribute('data-stale', 'true');
  await expect(page.locator('body')).toHaveAttribute('data-runtime-gone', 'true');

  // The runtime restarts on the same port inside the succession window; the
  // editor's reconnect loop reopens the stream and resyncs.
  eventServer = await startFakeEventServer({ port, predecessorToken: token });
  await expect(page.getByTestId('editor-connection')).toHaveAttribute('data-connected', 'true', { timeout: 10_000 });
  await expect(validation).toHaveAttribute('data-stale', 'false');
  await expect(page.locator('body')).not.toHaveAttribute('data-runtime-gone', 'true');
  await expect(page.getByTestId('editor-notice')).not.toContainText(/no longer running/iu);
});

// 2026-09-20, at the rig: "also error message cant be closed to access the
// ui". The findings panel opened on `.validation:hover` as well as on
// `data-open`, and the panel is a CHILD of `.validation` — so the hover was
// true over the panel itself AND over the badge you click to dismiss it. The
// toggle could never win: a click leaves the pointer where it landed. The
// panel hangs over the toolbar, so the CAPTURE CLIPS control underneath was
// unreachable — every approach crossed the panel and was swallowed.
test('the findings panel closes from the badge, the close button and Escape', async ({ page }) => {
  eventServer = await startFakeEventServer({
    preflightFailure: {
      code: 'slot.missing',
      message: 'clip slot does not exist: ARR-L1-MIDI/10',
      details: { track: 'ARR-L1-MIDI', slot: 10 },
    },
  });
  await page.goto(eventServer.editorBootstrapUrl);
  await expect(page.getByTestId('editor-connection')).toHaveAttribute('data-connected', 'true');
  await openAdvanced(page);
  await page.getByTestId('preflight').click();

  const validation = page.getByTestId('validation');
  const popover = page.getByTestId('validation-popover');
  await expect(validation).toHaveAttribute('data-open', 'true');
  await expect(popover).toBeVisible();

  // The badge: clicking it leaves the pointer ON it, which is exactly the
  // state the old hover rule held the panel open through.
  await page.getByTestId('validation-badge').click();
  await expect(popover).toBeHidden();

  // ...and the panel really is out of the way, not merely transparent.
  await page.getByTestId('validation-badge').click();
  await expect(popover).toBeVisible();
  await page.getByTestId('validation-close').click();
  await expect(popover).toBeHidden();

  await page.getByTestId('validation-badge').click();
  await expect(popover).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(popover).toBeHidden();
});

// Part B (maintainer at the rig, 2026-09-20): "we need to evaluate the logic of
// errors". 54 of the repository's codes are read-back failures that fire
// DURING a Song transition and describe our internals — "Rack chain read-back
// did not match" — to someone on stage. A performer cannot act on that, and
// rendering it beside "MIDI Source 6 needs an instrument" made a bug in our
// code look like something they had done wrong.
test('an internal fault is one plain line and its recovery, never our read-back wording', async ({ page }) => {
  eventServer = await startFakeEventServer({
    preflightFailure: {
      code: 'transition.sound_readback',
      message: 'Rack chain read-back did not match',
      details: {
        recoveryAction: 'restart-song',
        songId: 'northern-lights',
        track: 'ARR-S1-MIDI',
        sound: 'Keys',
        readback: { chain: 'Pad', chains: ['Keys', 'Pad'], muted: [false, true], selector: 0 },
      },
    },
  });
  await page.goto(eventServer.editorBootstrapUrl);
  await expect(page.getByTestId('editor-connection')).toHaveAttribute('data-connected', 'true');
  await openAdvanced(page);
  await page.getByTestId('preflight').click();

  const banner = page.getByTestId('validation');
  // The maintainer's ruling: plainest, no blame. It names what stopped and nothing else.
  await expect(banner).toContainText('Something went wrong — the sound change didn\'t take.');
  await expect(banner).not.toContainText('read-back');
  // Nor the internals underneath it: these belong in the journal.
  await expect(banner).not.toContainText('ARR-S1-MIDI');
  await expect(banner).not.toContainText('Selector');
  await expect(banner).not.toContainText('Chains');

  // And the narrowest recovery the refusal already names — not a blanket Reset.
  await expect(page.getByTestId('recovery-restart-song')).toBeEnabled();
  await expect(page.getByTestId('recovery-reset')).toHaveCount(0);
});

test('a performer refusal keeps its own words, which were written for this surface', async ({ page }) => {
  eventServer = await startFakeEventServer({
    preflightFailure: {
      code: 'control.monitor_unprepared',
      message: 'Monitor needs a prepared Set — press Start or Preflight once first',
      details: {},
    },
  });
  await page.goto(eventServer.editorBootstrapUrl);
  await expect(page.getByTestId('editor-connection')).toHaveAttribute('data-connected', 'true');
  await openAdvanced(page);
  await page.getByTestId('preflight').click();

  const banner = page.getByTestId('validation');
  await expect(banner).toContainText('Monitor needs a prepared Set — press Start or Preflight once first');
  await expect(banner).not.toContainText('Something went wrong');
});
