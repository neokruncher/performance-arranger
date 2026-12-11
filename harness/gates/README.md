# Gate artifacts

`g4-measurements.json` is written by `npm run test:live:acceptance`, which measures the
acceptance checks a meter can answer and judges them itself (`harness/live/acceptance-gate.mjs`).

There are no human sign-off files. Since 2026-12-09 (the maintainer) the human gate is his walk on the
rig: the checks only a person can judge are printed by `npm run smoke:rig` (and, for Push,
`npm run smoke:push`), and the result of the walk is recorded in the commit or merge message
that it covers, with the device hash `smoke:rig` prints.
