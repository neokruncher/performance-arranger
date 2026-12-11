// The one list of harness suites that are run by hand, and why.
//
// Shared on purpose (H4, 2026-09-08): the guard that refuses a dark suite and
// the sweep that runs them must read the SAME list, or the two drift and a
// suite ends up listed in one and forgotten by the other - which is a smaller
// version of the exact failure this list exists to prevent.
// Suites that are run by hand, with the reason. Adding a suite here is a
// deliberate, reviewable choice — which is the entire point.
//
// H4 (2026-09-08) retired three of them. `fixed-pool`, `song-logic` and `show`
// were all labelled "superseded by the ten-song gate", and nothing had run any
// of them in weeks; driving `song-logic` cold on 2026-09-07 found it could no
// longer provision at all. A suite nobody runs is worse than no suite, and a
// suite that CANNOT run while still being listed as manual coverage is worse
// again. `npm run test:live:manual` now runs everything left here, so the rest
// cannot rot unnoticed.
export const MANUAL_SUITES = Object.freeze({
  'asset-discovery-capability.test.mjs': 'capability probe, run when Live asset handling changes',
  'asset-discovery.test.mjs': 'capability probe, run when Live asset handling changes',
  'control-workflow.test.mjs': 'controller walk, run when the control surface changes',
  'controllers.test.mjs': 'controller walk, run when the control surface changes',
  'development-loader.test.mjs': 'staging/loader proof, run when staging changes',
  // PF1: a script, not a node:test file - the sweep runs it with plain node.
  'latency-probe.mjs': 'ten-Reset per-call latency probe, run when Reset time drifts over a session',
  // PFR: a script too. Start, Panic, Reset, Start on the harness Set; the
  // rig's failed Starts reproduced here and the fix was proved here.
  'start-idle-probe.mjs': 'Start after Panic and Reset probe, run when a Start rolls back or the stop paths change',
  // T1: a script too. The device reloads over a stopped transport and the
  // fresh runtime must prepare once and arrive Ready with no control sent.
  'open-prepare-probe.mjs': 'Set-open prepare probe, run when the open latch or its three inputs change',
  // T3: a script. Whether Live grows Rack chains and how chain mute, track
  // mute and monitoring In decide what reaches Main, printed.
  'rack-chain-probe.mjs': 'Rack chain and monitoring audibility probe, run when chain or monitor writes change',
  'meter-grid.test.mjs': 'meter-grid proof, run when the grid maths changes',
  'persist.test.mjs': 'persistence round-trip, run when the plan blob changes',
  'routing-monitoring.test.mjs': 'routing proof, run when routing defaults change',
  'shell.test.mjs': 'shell runtime proof, run when the shell build changes',
  'spike-platform.test.mjs': 'platform spike, reachable via npm run spik' + 'e:platform',
  'transport-clock.test.mjs': 'focused production-path timing proof, run when transport clock wiring changes',
});

