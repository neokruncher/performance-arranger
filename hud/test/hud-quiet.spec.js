// The HUD must be quiet when nothing is happening, and calm when a lot is.
//
// Measured on the laptop 2026-09-05 with only the HUD open and parked on an
// error banner: Chrome 91.8%, WindowServer 45.7%, Live 49.0%. The performance
// display was costing roughly twice what Live cost, on the one machine that
// has to stay glitch-free during a show. Cause: renderPulse re-armed
// requestAnimationFrame unconditionally and rewrote textContent, dataset and
// style every frame whether or not any value had changed.
//
// The second half is what the maintainer actually noticed first: "lots of messages that
// appear briefly and then change". A Reset walks twelve setup phases
// (event-contract.js SETUP_PHASE_LABELS) and each one was published straight
// into the largest text on screen, several for well under a second, two of
// them word-for-word identical. Those are implementation phases, not performer
// states. The performer needs three facts — is it working, is it stuck, can I
// start yet — so the headline holds still and the movement drops to the
// secondary line, with a phase named only once it runs long enough to be worth
// reading.
import { expect, test } from '@playwright/test';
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

/** DOM mutations inside the HUD over a window, as the browser sees them. */
async function countMutations(page, milliseconds) {
  return page.evaluate(async (duration) => {
    const hud = document.querySelector('[data-testid="hud"]');
    let mutations = 0;
    const observer = new MutationObserver((records) => { mutations += records.length; });
    observer.observe(hud, {
      subtree: true, childList: true, attributes: true, characterData: true,
    });
    await new Promise((resolve) => { setTimeout(resolve, duration); });
    observer.disconnect();
    return mutations;
  }, milliseconds);
}

test('an idle HUD does no DOM work', async ({ page }) => {
  eventServer.publishHud({ type: 'state', state: 'Idle' });
  await expect(page.getByTestId('hud')).toHaveAttribute('data-state', 'Idle');
  // Let any transition settle before measuring.
  await page.waitForTimeout(250);

  expect(await countMutations(page, 750)).toBe(0);
});

test('a HUD parked on an error does no DOM work', async ({ page }) => {
  eventServer.publishHud({
    type: 'preflight',
    status: 'failed',
    message: 'Recorded takes present — Reset, then Start',
    recoveryAction: 'reset',
  });
  await expect(page.getByTestId('status')).toHaveAttribute('data-tone', 'error');
  await page.waitForTimeout(250);

  expect(await countMutations(page, 750)).toBe(0);
});

/** Animation frames the page asks for over a window. */
async function countFrames(page, milliseconds) {
  return page.evaluate(async (duration) => {
    let frames = 0;
    const real = window.requestAnimationFrame.bind(window);
    window.requestAnimationFrame = (callback) => {
      frames += 1;
      return real(callback);
    };
    await new Promise((resolve) => { setTimeout(resolve, duration); });
    window.requestAnimationFrame = real;
    return frames;
  }, milliseconds);
}

test('an idle HUD stops asking for animation frames', async ({ page }) => {
  eventServer.publishHud({ type: 'state', state: 'Idle' });
  await expect(page.getByTestId('hud')).toHaveAttribute('data-state', 'Idle');
  await page.waitForTimeout(250);

  expect(await countFrames(page, 500)).toBe(0);
});

test('a running HUD keeps the pulse loop alive', async ({ page }) => {
  const frame = eventServer.timeline.frames.findIndex(
    ({ state }) => state?.performanceState === 'Running',
  );
  expect(frame).toBeGreaterThanOrEqual(0);
  eventServer.sendFrame(frame);
  await expect(page.getByTestId('hud')).toHaveAttribute('data-state', 'Running');

  // Quiet while idle must not mean frozen while playing: the transport clock
  // extrapolates between samples, so the loop has to keep running even when
  // this fixture's frame happens to carry no position of its own.
  expect(await countFrames(page, 500)).toBeGreaterThan(10);
});

test('fast setup phases do not change the headline', async ({ page }) => {
  const phases = [
    'sourceRefresh', 'migration', 'compile', 'provision', 'bind', 'songPreflight',
  ];
  eventServer.publishHud({
    type: 'setupMetric', beat: 0, operation: 'reset', phase: 'clearRig', status: 'started',
  });
  const kicker = page.getByTestId('status-kicker');
  const primary = page.getByTestId('status-primary');
  await expect(kicker).toHaveText('Restarting set');
  const headline = await primary.textContent();
  expect(headline?.trim().length).toBeGreaterThan(0);

  for (const phase of phases) {
    eventServer.publishHud({
      type: 'setupMetric', beat: 0, operation: 'reset', phase, status: 'started',
    });
    await page.waitForTimeout(40);
    // The whole point: twelve phases, one headline.
    await expect(primary).toHaveText(headline);
    await expect(kicker).toHaveText('Restarting set');
  }
});

test('a slow phase names itself, on the secondary line', async ({ page }) => {
  eventServer.publishHud({
    type: 'setupMetric', beat: 0, operation: 'reset', phase: 'provision', status: 'started',
  });
  const secondary = page.getByTestId('status-secondary');
  // Before the slow threshold the phase is anonymous: progress only.
  await expect(secondary).not.toContainText('Provisioning fixed Rig');
  // After it, the name is worth reading — and it appears in small type, not
  // in the headline.
  await expect(secondary).toContainText('Provisioning fixed Rig', { timeout: 8_000 });
  await expect(page.getByTestId('status-primary')).not.toContainText('Provisioning fixed Rig');
});
