import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: './hud/test',
  // The slow rehearsal replay suite runs under its own command
  // (`npm run test:rehearsal`, playwright.rehearsal.config.js) — never
  // as part of `npm run test:ui`.
  testIgnore: '**/rehearsal/**',
  // Files run in parallel; tests within a file stay in order. Each spec starts
  // its own fake event server on its own port, so files do not share state.
  fullyParallel: false,
  // 2026-09-16 (the Series E post-mortem): this was 1, pinned after the
  // 2026-09-01 flake below. Measured that day on the 220-test suite: serial
  // 155-159 s across five runs, four workers 77 s - and ZERO retries fired in
  // any of the six runs. Serial mode was costing ~80 s per run for a flake
  // that no longer shows. If it comes back, fix the flake; do not put this
  // back to 1.
  workers: 4,
  // The editor page re-renders on incoming state frames; under machine load
  // an interaction can race one re-render (two distinct tests flaked this
  // way on 2026-09-01, each 3/3 green in isolation). One retry keeps the
  // gate honest: a real regression fails deterministically twice.
  retries: 1,
  timeout: 20_000,
  expect: { timeout: 5_000 },
  use: {
    browserName: 'chromium',
    colorScheme: 'dark',
    reducedMotion: 'reduce',
    screenshot: 'only-on-failure',
    trace: 'retain-on-failure',
  },
  snapshotPathTemplate: '{testDir}/screenshots/{arg}{ext}',
  reporter: [['list']],
});
