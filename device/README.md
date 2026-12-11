# Device

`Arranger.amxd` is the frozen Max Audio Effect built from this checkout. Its editable
patcher is `Arranger.maxpat`; only `src/lom-bridge/` may access the Live Object
Model. The shell passes audio through unchanged, samples `plugsync~` every
30 ms, persists the normalized plan in a hidden parameter-enabled Blob, and
runs the authenticated loopback server through `node.script`.

`Arranger.amxd` is the production artifact. Development uses frozen test devices
with the Node runtime and v8 bridge embedded. C0A found that the unfrozen loader
on Live 12.4.5 / Max 9.1.5 could resolve neither loose script. [Platform evidence](../docs/platform-capabilities.md)

The device panel is one status line over an **Open Editor** button, a third
of its former width (panel compaction, maintainer, 2026-10-02: the two Param dials —
Push encoder targets bound to the plan's first two automation targets — left
the device with their `controller_param` path; the `param` verb stays a path in
`core/controllers`). Open Editor launches only the current runtime's
authenticated loopback URL. A blank persisted Blob is initialized as a starter
Show; subsequent edits remain embedded with that device instance.

The editor keeps the Song Arranger, always-open Part Editor, and Full Song
Layout above the less-frequently used Source/Asset preparation banks. Its
performer-first transport is Start, Pause/Resume, Reset, Previous Song, and Next
Song. Start connects the HUD, prepares stale state, and starts the selected Song
at bar 1. Pause/Resume preserves the playhead. Reset stops, returns to Song 1/bar
1, clears all declared mutable Loop captures, prepares the Show, and waits for
Start. Song navigation stops, selects the adjacent Song, and waits for Start.
Clear Recorded Loops / Reset Song remains a separately labelled Idle editor
maintenance action; neither operation deletes prepared Assets or arbitrary
user clips. Edit Show returns from the HUD to the same authenticated editor
session.

## Build and test a device from this checkout

| Task | Command | macOS login |
|---|---|---|
| Build the full production `device/Arranger.amxd` from source | `npm run build:device` | May be locked. Live and Max can stay closed. |
| Cold-load that production file and verify its runtime | `npm run test:live:device-cold` | Keep unlocked for Live’s guarded launch and quit. |
| Build the test AMXD for script, message or supported wiring edits | `npm run test:live:device-source -- --build-only` | May be locked. The build runs entirely on disk. |
| Check the build in Live, save a disposable Set and cold-reopen it | `npm run test:live:device-source` | Keep unlocked for the run. The harness drives Live's menus. |
| Freeze new objects, patch cords or panel changes and test the result | `npm run test:live:device-source -- --freeze-current` | Keep unlocked for the run. The harness drives Live and Max, including copy, paste, freeze and save. |

The Mac must be awake to execute the commands. The harness starts its own
task-scoped sleep guard. Test devices and run reports are written under
`harness/out/`. A native capture is checked against both scripts, the patch
and the saved bank definitions. [Harness instructions](../harness/live/README.md#test-a-development-build-from-source)

## Production build

Run `npm ci` on a fresh checkout, then `npm run build:device` with Node 22 or
later. It writes **`device/Arranger.amxd`** from `device/Arranger.maxpat`, the
production Node entry point (including the HUD and editor), and the v8 bridge.
It works when the output file is missing. Identical inputs and dependencies
produce identical bytes. The command reads back the patcher and both embedded
scripts before replacing the output and prints its SHA-256.

The build also writes its loose bundle and native-editor inputs under
`device/build/`. Set `ARRANGER_BUILD_OUT` to an empty directory to put **all**
build outputs there, including `Arranger.amxd`. The normal build only writes
project files. `npm run build:device:test` still compiles the harness bundle
with its test command route.

**To test the standard build in Live**, run `npm run test:live:device-cold`
after `npm run build:device`. The test reads that exact artifact and uses the
canonical harness Set. It verifies the executing Node hash and extraction
directory, the bridge’s tempo against the observer, exposed device parameters,
production mode and HUD asset bytes. It restores the previous User Library
installation and writes `harness/out/production-cold-*/result.json`.
[Live test details](../harness/live/README.md#cold-load-the-production-device)

**To install**, stop Live and run `tools/install-device.sh`. It builds from
source and copies the device, runtime and bridge into the configured User
Library. **For a release**, `npm run release:refresh` uses the same production
build and cold-load proof, refreshes the separate harness device and runs the
applicable gates. The maintainer’s rig walk covers performance on the hardware.
[Release workflow](../AGENTS.md#verification)
