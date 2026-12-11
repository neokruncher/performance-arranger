import { defineConfig } from '@playwright/test';

// Rehearsal replay suite (`npm run test:rehearsal`): feeds the recorded
// golden HUD event streams through the real performer HUD and asserts
// invariants at every event step. Deliberately excluded from
// `npm run test:ui` (see testIgnore in playwright.config.js) because a full
// show replay is slow relative to the interaction specs.
export default defineConfig({
  testDir: './hud/test/rehearsal',
  fullyParallel: false,
  workers: 1,
  retries: 1,
  // A whole-show replay asserts at every one of ~100+ event steps.
  timeout: 120_000,
  expect: { timeout: 5_000 },
  use: {
    browserName: 'chromium',
    colorScheme: 'dark',
    reducedMotion: 'reduce',
    screenshot: 'only-on-failure',
    trace: 'retain-on-failure',
  },
  reporter: [['list']],
});
