# Live harness

`preflight.mjs` is the entry point allowed to assess an already-running Live
process. It requires a fresh ArrangerObserver heartbeat with the exact Set
path, observer build, and Live 12.4.x version before any later harness code may
interact with Live. It never consults `Log.txt`. The M7 preflight additionally
checks the configured User Library's three staging hashes, exact observer
symlink, production/test bundle separation, matching device/runtime builds,
and the mode-0600 runtime handoff.

`live.mjs` promotes the M0A lifecycle into process status, exact-Set launch and
ready waits, authenticated observer commands, device loading, reset, fresh
scratch persistence copies, and explicit Arranger runtime shutdown without
weakening that preflight.

`launch-test-set.mjs` may launch only the canonical fixture or the exact ignored
persistence Set under `harness/out/test-show-persist Project/`, and only while
Live is stopped. It waits for an advancing heartbeat before succeeding.

`persist.test.mjs` is the self-contained persistence gate. It starts only with
Live and bundled Max stopped, creates a new ignored persistence copy, stages
the harness device, provisions the managed Asset window and reserved Stop row,
saves a stable prepared Asset and schema-v2 plan through Live's native Save
command, discards unsaved mutations, and reopens that same copy. It requires a
byte-identical restored plan and an independently refreshed prepared-Asset
reference before scoped reset, production staging restoration, and guarded
native quit. It never saves the canonical Set.
The older `prepare-persist.mjs` and `finish-persist-save.mjs` entry points are
retained only as historical manual R6 diagnostics and are not part of the U7
gate.

`quit-live.mjs` is the only supported automated quit path after Arranger has
loaded. It requires the exact loaded observer build, no runtime handoff,
stopped transport, and no disposable `ARR-` tracks. It reopens only the same
authorized harness Set, invokes the native **Don't Save** action, waits for a
fresh advancing exact-Set heartbeat, and then invokes **Live → Quit Live** via
accessibility. It never sends an application-level quit AppleEvent and never
force-quits. Persistence saves remain an explicit scratch-only step before
this discard-and-quit path.

`spike-platform.test.mjs` remains the frozen M0A evidence gate. It validates the
versioned Live probe, two recorded cold loads, exact Blob round-trip, frozen
AMXD hash/build markers, and installed staging hashes without reopening Live.
The historical fixture continues to record that application-level quit
AppleEvents crashed Live. That path remains unsupported; the guarded native
menu route supersedes only the cleanup decision.

Bundled Max launched standalone is saving-disabled and cannot refreeze an AMXD.
Any refreeze must use a Max editor window opened from an observer-authorized
harness Set in Live; standalone Max is inspection-only.

C0A proved the unfrozen development-loader lane unsupported on Live 12.4.5 /
Max 9.1.5: the native candidate could not resolve either stable relative
dependency from its byte-correct authorized staging targets. The candidate was
removed. `staging.mjs` now selects version-matched frozen production/test AMXDs,
requires exact-Set observer authorization, writes only the three approved User
Library targets, and restores production bytes. The source-built production device uses embedded dependencies and its own cold-load check.

`shell.test.mjs` is the M7 Live gate. It independently confirms the loaded
`ARR-Control` device, rejects missing/wrong tokens and wrong origins, proves
HTTP and WebSocket state, proves production has no `/cmd`, then shuts down the
Arranger runtime and resets only currently re-resolved `ARR-` tracks. A caller
may then use `quit-live.mjs` with the exact observer build to discard the
disposable Set state and quit Live safely.

`author-template.mjs` (F8c) authors the committed blank starter template from
a fresh persistence scratch copy: verified RELEASE staging, the production
device loaded, the starter show (`core/fixtures/starter-template.js`)
installed and pattr-persisted with a delete/undo reload proof, and the full
standard rig provisioned by the production runtime's own `POST /preflight`.
`run` then stops with a blocked-for-grouping report (exit code 3, Live left
open) because the LOM cannot create groups; the human gate groups, collapses
the loop group, tucks the returns, and deletes the non-`ARR-` harness tracks.
`resume` reads back group and rig track names through the observer (fold
state is not LOM-readable through the frozen bridge and is humanly confirmed),
saves the scratch Set through the native Save path, copies it to
`template/Performance Arranger Starter.als`, and prints its SHA-256.
`verify` runs the offline checks in `template-lib.mjs` (gzip Ableton XML, the
pattr plan blob decoding to the starter show on `ARR-Control`, rig names and
order, group/fold markup, no Live default tracks) and exits non-zero on any
failure; `tools/author-template.test.mjs` unit-tests the same functions and
skips its committed-template assertion until the grouping gate has run.

`author-template.mjs run --demo` (F8d) authors the committed demo template
FROM the saved blank starter template with no human gate: a fresh scratch
copy of the starter Set (grouping inherited) plus the committed
`template/Samples` groove sample inside the project, Live booted on it (the
frozen production device is already embedded), Drift inserted on
`ARR-S1-MIDI` through the frozen bridge's stock-device insert — reached by
staging the TEST runtime bundle and reloading the device while the Set's
embedded production `.amxd` stays untouched — the prepared groove clip
created from the project-local sample, the demo show
(`core/fixtures/demo-template.js`) installed, pattr-persisted, and proven by
a delete/undo reload on the RESTORED production runtime, then the native
Save, a copy to `template/Performance Arranger Demo.als`, and its
SHA-256. `verify --demo` adds the demo-specific offline checks (demo plan
blob, Drift present on `ARR-S1-MIDI`, groove clip with a relative sample
reference) on top of the starter checks.

## Cold-load the production device

Run `npm run build:device`, then `npm run test:live:device-cold` on an unlocked
Mac. The first command works offline. The second tests the existing
`device/Arranger.amxd` and checks its patcher and scripts against the build
outputs. If staging is needed, the observer first authorizes the canonical Set.
The test preserves the existing loose scripts, stages the audited device, quits
Live and starts a fresh process. An already-installed matching device needs
only the cold launch.

Live must execute the content-named Node module in Max's extraction directory
with the expected SHA-256. The test hashes the v8 script in the device, checks
its live handshake and compares its tempo reading with the Python observer.
It also reads the authored parameters from the loaded Max Audio Effect, checks
the production command surface and compares each served HUD route to its source
bytes. The test discards its Set changes, quits Live and verifies the three
installed files against their original hashes. The command prints the path to
its `result.json` under `harness/out/`. The ten-song gate and rig walk cover
release performance. [Production build](../../device/README.md#production-build)

## Test a development build from source

An awake Mac can run `--build-only`, `--prepare-native` and `--audit-native` with the login locked. All modes that open Live check for an unlocked login before preparing the scratch Project. Keep that login unlocked through the final native quit.

Run `npm run test:live:device-source` on the rig for a changed server, bridge or supported patcher message/wiring edit. The command builds the current checkout in a fresh directory under `harness/out/`. `-- --build-only` stops after writing the clean test AMXD. The replace-only path uses the existing Max freeze, its two embedded scripts and the release wiring sync. It refuses new boxes, saved bank changes and source layout changes outside that sync. The paired source for the compact panel is the native freeze at `22cab75`.

The Live run loads the clean build, then a second build of the same Arranger. The second patcher sends a per-run number through v8 and Node to the Monitor parameter. The Python observer must read Off on the control and the expected nonzero value on the second load. The harness checks the executing Node file's hash and Max extraction path. It saves a uniquely named show into a byte-identical copy of the canonical Set inside the disposable Live Project, decodes the show from the saved ALS, quits both applications, and checks the show and parameter again on cold launch. `result.json` records timings and the before/after hashes of the three installed files. An older installed production release is restored from its verified Git bytes. The tracked devices stay outside the staging transaction.

For new boxes, patch cords or a change to the panel, run `npm run test:live:device-source -- --freeze-current`. It opens the editor from the observer-authorized scratch Set, copies the full authored patcher into the test device, freezes and saves it. The resulting `Arranger-current-test.amxd` contains the current checkout's test runtime. The harness compares the saved boxes, connections, exposed parameter names, presentation positions, bank definitions and both scripts with the source, then checks the loaded runtime and the saved show on cold reopen. Max assigns some object dimensions on save. A change to the saved bank definitions that the paste fails to carry over is reported as a failure.

`npm run test:live:device-source -- --try-native` exercises the same editor steps with an additional per-run Live parameter and patch cord. The observer must report that parameter absent on the incoming device and at the requested value on the rebuilt device, including after a cold reopen. The harness holds the editor's two loose script files aside during both loads of the rebuilt device. Both native commands use the macOS foreground editor and system clipboard on an unlocked session. The toolbar action is calibrated for bundled Max 9.1.5 and the driver uses the Swift compiler from the developer tools. A disabled editor action or failed audit produces a nonzero exit and a diagnostic in the run directory.

To reproduce a capture separately, `-- --prepare-native` writes the source patcher, its two dependencies and a challenge file together in a plain folder. `-- --audit-native CHALLENGE_JSON CAPTURED_AMXD` compares the capture to the current checkout plus that challenge, entirely offline. `-- --prove-native CHALLENGE_JSON CAPTURED_AMXD` continues into the real Live load and cold-reopen checks after a clean audit. The control for the native trial is the tracked harness freeze. Production releases use `release:refresh` and the maintainer's rig walk.
