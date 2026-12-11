# Performance Arranger repository rules

Rules for anyone changing this repository, human or AI agent. New here? Read
`CONTRIBUTING.md` first; it is shorter. A git-ignored `AGENTS.local.md` beside
this file may add rules for one machine (your rig, your User Library); it never
overrides what is written here.

## How we work

1. **Size the process to the work.** Most changes need only the goal, the maintainer's
   rulings, and the completion criteria: the gate tier below plus, for
   anything audible or visible, a walk on the rig or in the sim. A spec and a
   milestone plan earn their cost only when work spans several sessions or
   needs the maintainer's decision partway through.
2. **When executing a written plan, the plan file is the authority** — not a
   summary of it. Take the first unchecked milestone, run its `Verify:` once
   after narrow iteration, tick it in the same commit, and push the branch
   before the next one.
3. **The verify tier follows the diff, and the gate's own dependency list is
   what says so.** `npm run gates:stamps` names the tier: a gate whose stamp is
   still current is already proved and is not re-run; a stale one names the
   file that staled it. Tier 1 (`npm run lint && npm test`, plus
   `npm run test:ui` when the browser stamp moved) is what a diff earns when no
   Live gate went stale — `docs/`, `tools/`, tests, and the HUD page and editor
   under `hud/`, which no Live gate opens. A diff that stales
   `test:live:semantics` — the bridge, `device/src/`, `core/adapter|assets|
   compile|model|setup/`, `harness/live/` — adds the offline repack and the
   semantics gate. Only a release earns `release:refresh`. The lists live in
   `tools/gate-stamps.mjs`, one per gate, and name only what each gate
   EXECUTES (`core/sched/` is loaded by a semantics run but never entered, so
   it does not stale it). The Live gates are judged on the runtime the tree
   BUILDS: a change whose fresh build is byte-identical to what ran (a
   comment, a reflow) keeps its stamp. Batch same-tier work before verifying —
   one browser run after three `hud/` changes covers all three.
4. **Live and the rig are for release.** A Live boot states its hypothesis and
   why nothing offline answers it. Most questions are offline questions.
   **The ten-song `test:live` gate runs before a release, not per change**
   (the maintainer: it takes ~20 min and is a waste after small work), or when the maintainer
   asks. A stale ten-song stamp between releases is normal, not a debt to
   record. Tier 1 and, where the diff stales it, the semantics gate still
   apply. **The human gate is the maintainer's walk on the rig** (2026-12-09: the
   G2–G4 sign-off files and `verify-gates` are retired): `npm run smoke:rig`
   prints what to check and the device hash, and the result goes in the
   commit or merge message the walk covers.
5. **Say what is not proved.** A green that covers less than it appears to is
   how every expensive week here started.

## Sources of truth

- The V1 specification is `docs/design-note.md`.
- Versioned Live/Max capability decisions are in `docs/platform-capabilities.md`. Do not assume a capability marked unsupported.
- Racks, chains, Drum Racks and macro variations — what each one is, which levers the Arranger can drive on which device class, and the code that drives them — are summarised in `docs/racks-and-kits.md`. Read it before touching `setRackChain`, `rackVariations` / `recallRackVariation`, the saved-Set variation reader, or the editor's Sound picker.
- Push hardware and protocol facts come from earlier Push research summarised in `docs/platform-capabilities.md`. Consult it before proposing a Push probe; do not repeat a completed sweep unless the hardware, firmware, or unanswered capability has changed.

## Code boundaries

- `core/` is pure ESM and must not import from `device/`, `hud/`, or `harness/`.
- `core/` must not mention `LiveAPI` or patcher LOM objects.
- Only `device/src/lom-bridge/` may call `LiveAPI` or contain `live.path`, `live.object`, `live.observer`, or `live.remote~` access.
- Every Live setter returns an independent read-back value or throws an adapter error.

## Live is a shared resource

- Before every Computer Use or other direct GUI-automation task, start
  `node harness/live/caffeinate.mjs run` and verify that both its supervisor and
  `/usr/bin/caffeinate -dimsu` child are active. Keep the guard task-scoped and
  stop it during cleanup; never change macOS power preferences as a substitute.
  **maintainer, 2026-09-16: start it at the start of ALL testing.** Every test runner
  now does this itself through `harness/live/caffeinate-guard.mjs` —
  `npm test`, `npm run test:ui`, every Live gate, `live-session.mjs`, the manual
  sweep, and `release:refresh` through the gates it calls. A suite run by hand
  (`node --test harness/live/<suite>`) is the one path that does not, so start
  the guard first.
- Never infer the open Set from `Log.txt`; it is diagnostic only.
- Do not touch a running Live instance unless a fresh ArrangerObserver heartbeat reports the exact canonical Set path expected by the current harness run, the expected observer build, and Live 12.4.x — **except to quit it.** maintainer, 2026-09-16: "you have permission to quit live anytime you want during testing." A test run that needs Live and finds one running quits it through `quitLiveForTesting` in `harness/live/quit-live.mjs`: native menu only, the runtime shut down first, any save prompt answered Don't Save with the Set's name written to the log, never a save, never a force-quit. The launcher does this itself; nothing launches INTO a running Live. This permits ending his session, not editing his files.
- Normal automation may open only `harness/test-show/test-show.als`. Persistence tests may open/save only a fresh canonical copy beneath ignored `harness/out/`. The canonical Set itself may be changed by automation when the maintainer or a plan asks for a fixture change (maintainer, 2026-09-09: "relax the automated rule going forward") — by an offline XML edit of the gzipped `.als` or a GUI-driven save through `harness/live/*` — and every such change updates `TEST_SET_SHA256` in `harness/live/config.mjs`, is proved by a Live boot before it is committed, and says why in its commit.
- Never open or modify the maintainer's Sets. Never launch a Set into an unverified running Live instance. Never force-quit or `kill -9` Live.
- Live 12.4.3 guarded automated quit is supported. After Arranger has loaded,
  quit Live only through `harness/live/quit-live.mjs`: shut down the runtime,
  reset disposable `ARR-` tracks, reopen the same observer-authorized harness
  Set, choose the native **Don't Save** action, wait for a fresh advancing
  exact-Set heartbeat, then invoke **Live → Quit Live** through accessibility.
  Never send an application-level quit AppleEvent, force-quit, or bypass the
  harness guards.
- The Max app bundled with Live 12 is saving-disabled when launched standalone. Never use standalone Max to refreeze `Arranger.amxd`; open Max from the exact observer-authorized harness Set so the editor is Live-licensed.
- For development test devices, `npm run test:live:device-source -- --build-only` can repack supported edits while the Mac is locked. The real-Live check and `-- --freeze-current` require an unlocked login for the duration. The latter drives Max's copy, paste, freeze and save from the scratch Set. [Build commands](device/README.md#build-and-test-a-device-from-this-checkout)
- **Build production from source** with `npm run build:device`. It creates the entire frozen `device/Arranger.amxd` with Live and Max closed. The separate `npm run test:live:device-cold` checks that exact file in a fresh Live session and restores the installed production files. This source-built Max Audio Effect profile was approved by the maintainer on 2026-12-10 after a cold load on Live 12.4.17 / bundled Max 9.1.5. Keep machine-specific paths out of published devices.
- The native harness AMXD still uses its existing Max capture and replace-only repacker. Either machine may freeze it through observer-authorized Live-owned Max. `release:refresh` builds production from source, normalizes the harness dependency paths and syncs the harness wiring before auditing both devices.
- C0A proved the unfrozen development loader unsupported on Live 12.4.5 / Max 9.1.5. Use the frozen production/test modes in `harness/live/staging.mjs`. The production writer covers the Arranger audio effect with its embedded Node and v8 scripts. Preserve the C0A restriction on unfrozen development devices and alternate search-path schemes.
- Delete only tracks whose current name begins `ARR-`, after re-resolving the object and checking that name immediately before deletion.
- Only `harness/live/*` manages the Live process or helper processes.

## Credentials, branches and external state

- Use your own existing Git credentials (SSH agent, Keychain or GitHub CLI); nothing in this repository needs a secret.
- Never read, print, copy, log, commit, or place private keys or tokens in a skill, instruction file, plan, test fixture, or memory.
- Work on a feature branch and open a pull request to `main`; CI must pass and the maintainer merges. Never force-push or push directly to `main`.
- Never commit a built device or a Live Set (`.amxd`, `.als`): only the maintainer does, after a merge. `device/Arranger.amxd` is built from source and is not tracked.
- The authorized User Library is the one Live is actually configured to use, and it differs per machine, so **never hard-code it**. `resolveUserLibrary()` finds it by marker among `~/Documents/Ableton User Library/User Library` and `~/Music/Ableton/User Library`, and refuses when a second marked library disagrees.
- Why it is resolved rather than declared: Live's User Library location once moved while the harness kept staging to the old address, so for eleven days the rig loaded a build nothing updated. A declared path can go stale silently; a resolved one cannot.
- Never point `ARRANGER_USER_LIBRARY` at a library Live does not load. Staging into a library Live ignores produces green gates over a rig running different code, which is exactly how the 2026-08-26 Panic regression survived a week.

## Verification

- Baseline: `npm run lint && npm test`.
- UI: `npm run test:ui` once implemented.
- Live semantics FIRST: `npm run test:live:semantics` — boots Live, runs the
  real-adapter conformance suite, quits. Seconds, not minutes. Run it before
  any ten-song gate; `release:refresh` runs it as step 7/8. On 2026-09-01 two
  full gate cycles were spent discovering, one per cycle, a broken adapter
  assumption this reports immediately.
- Live: `npm run test:live` only under the shared-resource rules.
- Whole automated suite: `npm run verify:all`.
- Fresh end-to-end release replay: `npm run verify:release` (the whole automated suite, ten-song gate included).
- Preserve unrelated user/session changes. Stop and report BLOCKED when a plan gate or shared-resource rule fails.
- **Read the exit status, never the last line of output.** Do not pipe a gate
  through `tee` or any other command: the pipeline reports the LAST command's
  status, so a failed gate exits 0 and reads as a pass. Redirect to a file
  (`cmd > log 2>&1; echo "EXIT=$?"`) or check `PIPESTATUS`. This happened on
  2026-09-01 and a failed release refresh was nearly reported as green.
- **A Live behaviour learned the hard way becomes an assertion, not a comment.**
  If a gate or a live run teaches us something about how Live actually
  behaves, it belongs in `core/adapter/conformance.js` — the one suite pinned
  against both FakeLive and real Live — and the explanatory comment cites it.
  Knowledge that lives only in prose gets overridden by the next reader.
- **Do not deviate from an approved plan's mechanism on reasoning alone.** If
  the plan names a mechanism and a different one looks better, either measure
  the difference or flag it before implementing — not in the commit message
  afterwards. F9c cost a full gate cycle to this.
