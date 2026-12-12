# Platform capability record

This is the versioned M0A architecture gate for the Performance Arranger. A
row may become `supported` only from an observed result on the named runtime;
source presence or documentation alone is not a runtime proof. `human-gated`
means the operation requires a named user/UI or hardware checkpoint.

Target runtime: Ableton Live 12 Suite 12.4.3, bundled Max 9.1.4, macOS. The
observer build is `m0a-observer-15`; the frozen shell build is `m0a-shell-8`.

The final R8 stock-harness suite also passed on Live 12.4.5 with bundled Max
9.1.5. Earlier version-pinned observations remain labelled with the version
that produced them; the repository runtime gate accepts Live 12.4.x.

| Capability | Status | Versioned evidence | Locked decision / fallback |
|---|---|---|---|
| Build the production Arranger entirely from source | supported on Live 12.4.17 / bundled Max 9.1.5 | With Live and Max closed and macOS denying reads of every existing AMXD, two builds of the current source produced identical bytes (`28fd10031dae…`). A cold launch executed the content-named Node module from Max’s extraction directory. The bridge reported the observer’s tempo and all 29 HUD routes matched source. | `npm run build:device` writes `device/Arranger.amxd`. `npm run test:live:device-cold` verifies the existing production artifact. [Build and test](../device/README.md#production-build) |
| Unattended native freeze of the Arranger test device | supported on macOS, Live 12.4.17 / bundled Max 9.1.5 | On 2026-12-10 the terminal workflow froze the actual source with a 71st box and 90th patch cord. The observer found the new parameter absent on the control and read its expected value on the candidate before and after restarting Live. Both embedded scripts, both existing banks and the saved show passed inspection. A separate clean native build of the checkout also passed. | Use `npm run test:live:device-source -- --freeze-current` on an unlocked Mac. Max opens from the authorized scratch Set. For supported script or message edits, `--build-only` can produce the test device offline. In a separate scratch freeze, the source moved Monitor to Performance encoder 4. Max kept encoder 3 in the frozen bank and the audit refused the candidate. The rig walk covers the physical Push display. |
| Loadable shell | supported | The frozen 154,796-byte `device/Arranger.amxd` with SHA-256 `bad76213a8775a9d19565bfcbeaaaf4f6a5fd861c9eebedfe9de25821f529fe6` cold-loaded twice and reported `m0a-shell-8`. An earlier embedded-only run removed both loose runtime files and proved the shell embeds its dependencies. | Track the hand-frozen seed and rebuild/refreeze it through Live-connected Max; do not generate undocumented AMXD binary chunks. |
| Unfrozen development loader | unsupported | On Live 12.4.5 / bundled Max 9.1.5, observer `m16-observer-1` authorized the exact canonical harness Set before staging and load. Live-owned Max saved a 53,583-byte native unfrozen candidate with SHA-256 `35f88ef78304bd66521690ba56e76a9c8da2fcd139f071bb451bf61058008e00`; semantic inspection found the source patch, stable relative references, parameter Blob metadata, no frozen dependency payload, and no private path. The guarded C0A load staged that candidate plus byte-verified loose dependencies at the three authorized User Library targets, but no runtime handoff appeared within 60 seconds. Max reported can't find file `src/lom-bridge/spike-v8.js` and can't find file `src/server-runtime.mjs`. Cleanup removed only `ARR-Control`, restored all three production staging files byte-identically, and quit Live/Max through the guarded native path. | Remove the candidate and retain the frozen production/test AMXD workflow. Each implementation milestone rebuilds and, when its selected proof needs new embedded code, refreezes the matching AMXD through observer-authorized Live-owned Max. The centralized staging helper is mandatory. Keep the unfrozen development loader retired. Production uses the source-built frozen profile above. |
| Live bridge | supported | Max 9.1.4 `v8` deferred a `LiveAPI('live_set')` tempo read and reported `m0a-v8-bridge-4` through the current frozen device. | Use the message-based `v8` bridge. Legacy `js` and patcher LOM objects are unnecessary fallbacks. |
| Song undo steps | unsupported | On Live 12.4.5 / Max 9.1.5, `Song.call('begin_undo_step')` and `end_undo_step` from the `v8` bridge each logged `'Song' object has no attribute 'begin_undo_step'` (Log.txt, 112 lines on 2026-09-08 at the rig, two per Reset, Restart Song or Clear Rig). PF2 measured undo grouping as no cure for the per-call slowdown before the attribute was found absent. | Never call them. T2 (2026-09-10) removed the bridge methods, the adapter methods, the Fake's undo model and the conformance `undoStep` block: its `entriesAdded: 'unavailable'` passed on Live while asserting nothing. The absence is asserted by `tools/runtime-adapter.test.mjs` (no undo command reaches the bridge) and `core/setup/hygiene.test.js`. |
| Node server | supported | Frozen `node.script` reported `m0a-server-2`; authenticated HTTP and WebSocket, exact Host/Origin, missing-token and wrong-origin rejection, mode-0600 handoff, explicit authenticated shutdown, and desktop port collision all passed. Shutdown emits `shutdown_bridge`, waits for bridge cleanup, closes HTTP/WS, removes the handoff, then sends `script stop` to `node.script`. | The loopback authenticated Node-for-Max server is the HUD/editor runtime. |
| Set persistence | supported | A hidden, non-mappable, parameter-enabled `pattr plan_blob` (Parameter Type Blob) stored the 21 UTF-8 bytes for `{"m0a":"π","bars":7}`. `harness/out/test-show-persist Project/test-show-persist.als` restored those bytes exactly after Save → quit → reopen. | Use the parameter-enabled Blob; no embedded `dict` fallback. |
| Prepared Asset discovery | supported | On Live 12.4.5 / Max 9.1.5 with `u3-server-1` and `u3-v8-bridge-1`, the canonical harness read all 64 managed Asset slots in 223.570 ms focused / 255.240 ms exact, independently verified all eight empty reserved Stop rows, and detected generated test-audio add, rename, removal, and replacement through authenticated idle refresh. Descriptors read stable Rig lane/slot identity, clip name, and exact `file_path`. A bounded 64-slot continuous-observer setup exceeded the 12-second refresh deadline. | V1 uses explicit authenticated Refresh plus bounded idle scanning. Refresh is unavailable during Performance Mode; Asset lanes must not be edited while running. Continuous observation is unsupported at the standard 64-slot scale. |
| Prepared Asset binding and performance lock | supported | On Live 12.4.5 / Max 9.1.5 with `u4-server-3` and `u3-v8-bridge-1`, the exact canonical U4 proof bound three generated prepared clips by stable lane/slot ID, tolerated a label-only rename, rejected a moved and a replaced clip until explicit remap, preserved all clips through Reset Song, launched concurrent clips on distinct lanes, replaced sequential clips on one lane, stopped finite regions through the reserved Stop row, reused one prepared clip across two songs, and completed with catalogue generation 11. | Preflight rescans and locks the verified catalogue generation. Lane/slot is identity; label is friendly; readable file identity detects replacement. Same-lane regions cannot overlap. Asset edits are prohibited during Performance Mode and become stale on the next idle Refresh/Preflight. |
| Direct audio-file clip creation | supported, not selected | The same U3 harness imported two generated WAV fixtures by absolute path, independently read their clip names and exact `file_path`, replaced one with the other, and removed both during cleanup. | Keep Live drag-and-drop as the V1 user workflow. The proven API remains available for controlled fixtures/future tooling but is not a browser-side hidden allocator. |
| Record launch | supported | On Live 12.4.3, two muted Resampling audio tracks fired together with `(record_length, q_bar)` produced exact 3.5-, 5-, and 4-beat clips in 7/8, 5/4, and 4/4. Both slots were observed recording concurrently. | Use `ClipSlot.fire(record_length, q_bar)`; never emulate fixed length with JavaScript time. |
| Queued launch across a transport stop | observed | On Live 12.4.5 / Max 9.1.5 (harness/live/start-idle-probe.mjs, 2026-09-08): a bar-quantized record launch fired on an armed Loop lane kept `fired_slot_index` 0 with `playing_slot_index` -1 through `stop_playing` and a Reset; the next `start_playing` then sat one bar at beat 0 before moving (the Count-In preference was 1 bar), so a one-second `is_playing` read-back timed out and the Start rolled back. An unquantized `stop_all_clips` on the track clears the queued launch (`fired_slot_index` -2); the semantics gate then found a clip left in the slot the cleared record launch had targeted (`has_clip` true, not recording, not playing), which the Fake does not model - recorded as conformance evidence `queuedLaunch.clearedLaunchLeftClip`, and the Reset paths delete declared capture slots either way. | `stopTrackNow` treats a queued launch as something to stop and reads back `fired_slot_index` < 0 as well as `playing_slot_index` < 0 (PFR); the play read-back waits out `is_counting_in`, bounded. Pinned in `core/adapter/conformance.js`. |
| Record trigger on an empty slot, across a Stop | observed | On Live 12.4.6 / Max 9.1.5 (the maintainer's rig, 13 traced runs, 2026-09-19): a bar-quantized record fired into an EMPTY Loop-lane slot shows in that slot's `is_triggered` 50-100 ms after the fire and never in the track's `fired_slot_index`, which stays -1. `stopTrackNow`'s index-only early return skipped the lane; the trigger survived Panic, disarm, Restart Song and the song-time reset, and the next `start_playing` recorded the lane from beat 0, before the count-in ended. An unquantized `stop_all_clips` clears the shown trigger (semantics gate, 2026-09-19). | `stopTrackNow` / `stopTracksNow` scan the track's slots for `is_triggered`, wait a 300 ms grace after a fire the bridge itself sent, and read back until no slot is triggered; Reset Song and the pre-Start probe clear one they find. Pinned in `core/adapter/conformance.js` (the shown-trigger case). |
| Scheduled stop | supported | Firing empty, disarmed Stop Button slots with `q_bar` stopped 0.017625 beats from the 4/4 boundary. | Use empty Stop Button `ClipSlot.fire(launch_quantization=q_bar)`. |
| Immediate stop | supported | `ClipSlot.stop()` and `Clip.stop()` did not stop this Session clip. `Track.stop_all_clips(False)` read back stopped in 0.22 beats with `playing_slot_index=-2`; R4 also observed untouched idle tracks at `-1`. Both negative states mean no playing Session clip. | `stopTrackNow` returns immediately for an independently read negative index; otherwise it uses `Track.stop_all_clips(False)` and requires a negative read-back. The two clip-level calls are explicitly unsupported. |
| Monitoring and downstream playback routing | supported | The focused U1 canonical Live 12.4.5 probe first reproduced the defect: Source/Song Bus Monitor Off produced a Main peak of `0`. Source Auto also produced `0` while unarmed and `0.256356` only while armed, proving that Auto couples playback to arm state. With Loop Lanes Monitor Off, Source/Song Bus Monitor In, and a ARR-Print Resampling witness, selected-input versus No Input produced audio peaks `0.256356`/`0` and MIDI peaks `0.235181`/`0`. Under No Input, populated audio Loop playback measured Source/Song Bus/Main peaks `0.765486`/`0.765486`/`0.256356`; MIDI measured `0.755632`/`0.755632`/`0.235379`. Both Loop Lanes recorded their prepared inputs while Monitor Off. | Keep active Sources and Song Bus Monitor In and unmuted for upstream Track In; keep Loop/Asset Lanes Monitor Off. `Monitor On/Off` switches only the Source selected input between its prepared capture route and `No Input`, with independent route/monitor read-back. Do not use Source Monitor Off, Auto/arm coupling, or mute as the physical-input gate. Logical Sources sharing one bank aggregate with any-on semantics. Unused Sources idle muted at No Input; Panic preserves the explicit input-gate state. |
| Push 2 MIDI capture route classification | supported with one rejected route | the maintainer's focused 2026-09-03 Live 12.4.x smoke found that Live enumerates raw `Push2 Input`, but it does not deliver Arranger MIDI capture while Live owns the control surface. `FromPush` and `All Ins` remained capture-capable. This is consistent with the pinned Push 2 firmware 1.0.71/control-surface evidence under **Inherited Push hardware evidence** below; no new protocol sweep was needed. | Treat enumeration and capture compatibility as separate facts. Offer `FromPush` and `All Ins`; visibly reject and never auto-adopt raw `Push2 Input`. The shared adapter conformance suite checks exact enumeration/read-back and policy classification for matching routes present in the canonical harness. |
| Metronome lifecycle | supported | G2 established the performer requirement for a lead-in click through scheduled capture, followed by automatic click-off. M13's `m13-v8-bridge-3` real-Live narrow proof independently read the metronome On during the 12-voice capture passage and Off after the final capture. | Use the selected bridge setter with independent read-back; never change Live Preferences. |
| Topology | supported | Named flat audio-track creation and `duplicate_track` passed with exact-name cleanup. `Song` exposes no `create_group_track`. U3 additionally proved that fixed-Rig peer routing must create the topology first and configure it in a later bridge phase; a 27-track single bridge mutation caused Live to exit, while one-track mutations are safe. Blank MIDI Source tracks cannot route audio to Song Bus until an instrument is loaded. | V1 provisions flat uniquely named tracks through safe one-track mutations, creates all peers before routing, and requires prepared MIDI instruments/presets before their audio-bus route is applied. Grouping is optional human Show preparation. |
| Concurrent record | supported | Two audio tracks remained armed and recorded together. `exclusive_arm` read back false and is not LOM-writable. | Preflight requires Exclusive Arm off; changing it is a human Preference gate if the read-back differs. |
| Fixed meter | supported | Exact dual recordings: 4/4=`4` beats, 7/8=`3.5` beats, 5/4=`5` beats. | All three fixed meters are supported; intra-song meter changes remain V2. |
| Meter-grid origin and `plugsync~` coordinates | supported | On Live 12.4.5 / bundled Max 9.1.5, the observer-authorized C4 canonical test stopped transport at song PPQ `10.25`, set 7/8, and observed validity flags `31`, bar `3`, beat `7`, beat fraction `0.25`, and total PPQ `10.25`. One targeted placement just after the reported next boundary observed bar `4`, beat `1`, fraction `0.05`, and total PPQ `10.55`, establishing the boundary at absolute song PPQ `10.5`; a setter-relative grid would instead have placed it at `13.75`. The tuple reconstructs as `(bar-1)*(num*4/den) + (beat-1)*(4/den) + fraction`, so bar and beat are one-based and fraction is the quarter-note PPQ remainder within the denominator beat. | Anchor the meter grid to absolute song PPQ. Expose `beatInBar=(beat-1)*(4/den)+fraction`, use one shared next-bar helper for Start, Continue, Skip, and re-record, and accept a `plugsync~` tuple only when its validity, signature, and reconstructed PPQ agree. |
| Shared Live detection | supported | Missing, stale, wrong-build, wrong-version, and wrong-Set heartbeats deny access. The launcher requires heartbeat advancement after startup; build `m0a-observer-15` authorized only the exact canonical or persistence-scratch path. | A running Live process without a fresh advancing exact heartbeat is always `BLOCKED`; never use `Log.txt`. |
| Guarded native-menu quit after Arranger load | supported | On 2026-08-24, after runtime shutdown and reset of disposable `ARR-` tracks, reopening the exact authorized canonical Set and choosing native **Don't Save** produced a fresh advancing heartbeat. Invoking **Live → Quit Live** through accessibility then stopped Live and its Max helper cleanly. Application-level quit AppleEvents had previously crashed Live 12.4.3 under `-[NSApplication terminate:]`. The maintainer reconfirmed the guarded automated path on 2026-08-26. The maintainer reported on 2026-09-02 that quitting while the transport is ROLLING raises a further dialog, distinct from the Save / Don't Save / Cancel sheet. A blocking modal freezes accessibility automation and leaves Live holding the audio device, so the transport must be stopped before any quit. `harness/live/quit-live.mjs:38` already fails closed on this (`BLOCKED: stop Live transport before quitting`); that message is the guard working, not a bug. On 2026-09-09 two quits pressed 3-7 s after the reopen (after "Push 2 identified") aborted on a silently cancelled message box (`MessageBox.cpp:679`) and left Live idle with Quit enabled, while every press within ~1 s quit cleanly; cause unproved. `quit-live.mjs` re-presses Quit (menu enabled, at most three times) when Live has not begun exiting. | Use only `harness/live/quit-live.mjs` with all exact-Set/runtime/reset/heartbeat guards. Stop the transport first. Never send an application-level quit AppleEvent or force-quit. |
| Set save/reopen | supported | The scratch Blob completed an exact Save → quit → reopen round-trip through the approved persistence copy. | Saving remains restricted to a fresh canonical copy under ignored `harness/out/`; save it explicitly before the discard-and-quit cleanup route. |
| Bridge-side stop witness | supported | On Live 12.4.5 / Max 9.1.5 with `f10-v8-bridge-1` (2026-09-02): a `ClipSlot.is_playing` observer produced no callback at all, not even on bind; `ClipSlot.playing_status` called back `['playing_status', '0']` on bind while the clip was playing (`is_playing` 1, `playing_slot_index` 0, `fired_slot_index` 1); observer callbacks arrive as `[name, value]` strings after an `['id', N]` bind message. With `playing_status`, `Track.playing_slot_index`, and `Track.fired_slot_index` bound as sampling triggers, the bar-quantized stop was stamped by the bridge 0.006 beats from the bar line (conformance 12.0095 vs 12.0 at 118 BPM), notified by `fired_slot_index`, while the harness poll loop observed it 0.095 beats later. | `witnessSlotStop` observes those three properties, samples `is_playing` on every callback, and stamps `current_song_time` in the callback. Never observe `ClipSlot.is_playing`; never read `playing_status` as a playing flag. Live's main thread stays in the path, so a witnessed stamp is still retried under a recorded stall rather than trusted absolutely. |
| Set file path (`live_set file_path`) | observed | Probed 2026-09-15 on Live 12.4.5 through the Max bridge (`harness/live/rack-variation-bridge-probe.mjs`, two boots, bridge f9ee70e1): `live_set`'s `info` lists `property file_path str`, and the bridge read `/Users/performer/code/performance-arranger/harness/test-show/test-show.als`, exactly the open canonical Set. An unsaved Set was not tried. | K3: `getSetFilePath()` returns it ('' for a Set never saved); conformance asserts it equals the canonical Set, and the harness then reads `Kit Host`'s nine saved names from that file (`device/src/saved-variations-read.mjs` over `core/setup/saved-variations.js`). |
| Instrument Rack chain enumeration and chain-selector write with read-back | supported | Proved 2026-09-09 on Live 12.4.5 by the S2b semantics boot (production device 69cc1d51, test build staged): the semantics gate's conformance block (`core/adapter/conformance.js`, S2b): `rackChains` read the non-ARR `Rack Host` track's `InstrumentGroupDevice` and enumerated its `chains` by name (`Keys`, `Pad`) with the `chain_selector` DeviceParameter's `value`/`min`/`max`; `ensureStockDevice` inserted an empty `Instrument Rack` on the suite's own ARR- MIDI track through `insert_device`; `setRackChain` wrote the selector to 1 and read back 1; a chain name the Rack does not hold was refused as `rack.chain_missing`. | A sound is a Rack chain chosen by the Rack's chain selector, read back; preset recall stays out. The bridge maps a chain name to its index (pure, pinned on FakeLive) and writes the index to `chain_selector`; a mismatch throws `rack.selector_readback`, a vanished chain `rack.chain_missing`, a track without a Rack `rack.missing` naming the device classes it found. The selector write lands only on `ARR-` tracks; enumeration is a read on any track. `inspectTracks` carries the Rack only when asked (`rack: true`, the Source refresh), the way it carries the routing lists. **Amended 2026-09-09 (S2R walk):** the selector write is not a chain choice. The maintainer's Racks (`Gregs Bass`, seven chains; `My Pianos`, six) carry Live's default Chain Select zones, every chain at 0: writing index 0 sounded all chains at once and any other index sounded none, on the rig and reproduced on a two-Rack experiment Set (`~/Desktop/Rack Experiment.json`), while `rack.selector_readback` passed and `prepareSounds`' chain read-back was `chains[value]`, a tautology. The LOM exposes no zone; it exposes `Chain.mute`. `setRackChain` now unmutes the chosen chain, mutes the rest (each read back, `rack.mute_readback`), and parks the selector at 0; `rackChains` reports `chainStates`; FakeLive's `audibleChains` models zone-and-mute so the offline suite can be wrong; the conformance block selects each of `Rack Host`'s chains and restores them. **Amended 2026-09-20 (widened to Drum Racks):** the chain walk took the first `InstrumentGroupDevice` alone, so a Drum Rack got no picker — but its branches are chains carrying `Chain.mute` like any other, and the maintainer builds a chooser by dropping whole Drum Racks into one Rack's chain list (mute all but one and that kit plays across its pads, the pad grid labelled `Multi`). A read-only probe on his rig that day showed the before-picture: `G-Modern Drums` on `ARR-S2-MIDI` read back as `DrumGroupDevice` with `rack` null, while `G-Acid Bass` on `ARR-S1-MIDI` gave eleven chains. `rackDescriptor` now matches the same `RACK_CLASSES` as `variationRack` (one definition, so the two lookups cannot pick different devices off one track), and `rack.missing` names both classes. Proved on Live 12.4.6 by the semantics boot (production device 1807ff01, bridge 4d32a763): the conformance block read the canonical Set's `Kit Host` — a real Selector Kit — as `DrumGroupDevice` with **16 chains enumerated by name** (`Kick`, `Rim`, `Snare`, `Clap`, `Conga`, `Ride`, `Hihat Closed`, `Perc II`, `Perc III`, `Tom Low`, `Hihat Open`, `Tom Mid`, `Tom Hi`, `Cymbal`, `Cowbell`, `Perc I`), each `chainState` naming the same chain in order. The Kit Host read is read-only: the write guard still admits only `ARR-` tracks and `Rack Host`, so the mute sweep over a Drum Rack is proved on FakeLive and at the maintainer's rig, not by this gate. |
| Instrument Rack chain creation (`RackDevice.insert_chain`, `Chain.insert_device`) | supported | Proved 2026-09-10 on Live 12.4.5 by `harness/live/rack-chain-probe.mjs` (T3, boot 6, test build staged): an empty `Instrument Rack` inserted on an ARR- MIDI track through `insert_device` grew a chain `Empty` and a chain `Sound`, the second holding `Operator` through `Chain.insert_device`, each named and read back. With a seeded MIDI clip, printed Main read 0.244 with `Sound` chosen by mute and 0 with `Empty` chosen (`Sound` muted), 0.244 with every chain unmuted, and 0 with the track muted. | The bridge's `insertRackChain` writes only on ARR- tracks, reads back the chain count, name and device. The conformance suite grows and chooses a chain on its own Rack every semantics run; the acceptance gate builds its `soundChainAudible` Rack this way. |
| A MIDI clip on a track monitoring `In` | does not sound | Same probe: the seeded clip printed 0.235 at Main with monitoring Off and 0 with monitoring In, every chain unmuted. | A Source the rail opens is set to `In`, so it sounds only from its input: the acceptance gate feeds it from another MIDI track routed into it (the way Push's notes arrive), never from a clip on the Source itself. |
| Set scale (root note and scale name) write with read-back | supported | Proved 2026-09-09 on Live 12.4.5 by the S2d semantics boot (production device 826bca62): the Set read C Major, took A Minor Pentatonic with both properties read back, refused `Not A Live Scale` as `scale.name_invalid`, and was restored to C Major. T7 (2026-09-10, boot 18, production device 988512c1): a key write turned `scale_mode` on and read it back true, and the restore put the Set's own value back. | A key is `Root Scale` as Live's control bar shows it. `setSetScale` writes the Song's `root_note` (0–11, 0 = C) and `scale_name` together and reads both back; `getSetScale` reads them with `scale_mode`. The root and scale names are Live's own (`core/model/key.js`, the one list the schema, the compiler, FakeLive, the adapter and the editor share); the adapter base refuses a root or scale outside it as `scale.root_invalid` / `scale.name_invalid` before anything reaches Live, and the bridge reports Live's own rejection (a read-back that does not match) as `scale.readback`. `setSetScale` also writes `scale_mode` (the control bar's Scale toggle, which Push's pad layout follows) — on by default, or as asked — and reads it back (`scale.readback`, property `scale_mode`); the transition refuses a key whose read-back leaves it off. A Song or Part with no key leaves the Set's scale alone; the compiler writes the Song's key at the transition (after the sounds, before the count-in) and a Part override as a scheduled write at the Part boundary, before the Part's first action. The Push follow is a G4 line, not an assertion. |
| Main volume write with read-back | supported | Proved 2026-09-10 on Live 12.4.5 by the S3c semantics boot (boot 2 of S3c; bridge 1d6daab1, production device 022bb363, test build staged): the conformance block (`core/adapter/conformance.js`, S3c) read `Main/volume`, wrote a different value and read it back exactly, then restored the Set's own value. | `Main/volume` resolves to `live_set master_track mixer_device volume` (`resolveParameter`); automation authors it as `Main/volume` and the runtime binds it as is. FakeLive mirrors it (`mainVolume`). |
| Track send to a named return, write with read-back | supported | Proved 2026-09-10 on Live 12.4.5 by the S3c semantics boot (boot 2 of S3c; bridge 1d6daab1, production device 022bb363, test build staged): the conformance block (`core/adapter/conformance.js`, S3c) created `ARR-Return-Probe`, found it among the audio track's sends by name, wrote the send to 0.5 and read 0.5 back, refused a send to `ARR-No-Such-Return` as `param.missing`, and deleted the probe. Boot 1 of S3c found that Live reads a return's `name` back with its letter (`C-ARR-Return-Probe`). | `<Track>/send/<Return>` resolves to `<track> mixer_device sends <index>`, the index being the named return's position in `live_set return_tracks`. The return is named without Live's letter: the bridge strips one leading `<letter>-` wherever it reads a return's name, and S3d's editor shows the letter beside it (`Send C · <name>`). A missing return is `param.missing` in words ("the Set has no return named Verb"); preflight reports it the same way. The rig provisions no returns. |
| Instrument Rack macro write by its name, with read-back | supported | Proved 2026-09-10 on Live 12.4.5 by the S3c semantics boot (boot 2 of S3c; bridge 1d6daab1, production device 022bb363, test build staged): the conformance block (`core/adapter/conformance.js`, S3c) listed the `Rack Host` track's macros through `automationTargets`, wrote the first to a different value and read it back exactly, then restored it. | A macro is a parameter of the track's first Instrument Rack whose `original_name` is `Macro N` with N within `visible_macro_count`, named as the performer named it (its `name`). `<Track>/macro/<Name>` resolves by that name; a name the Rack does not show is `param.missing`. `automationTargets(track)` reads volume, pan, the sends in return order and the macros with their values; for `Main` only the volume. |
| Rack macro variations: count, select, recall, with read-back (Drum Rack) | observed | Probed 2026-09-15 on Live 12.4.5 through the Python observer, not the Max bridge (`harness/live/rack-variation-probe.mjs`, one boot; the observer ran the new `probe_rack_variations` operation under its unchanged build id `c10-observer-2`). The factory-derived `Drum Machine Selector Kit.adg` loaded through the browser onto a muted ARR- MIDI track as a `DrumGroupDevice` with 16 chains, `visible_macro_count` 16 and `variation_count` 9; `selected_variation_index` read -1 on load. The Rack's surface carries `variation_count`, `selected_variation_index`, `recall_selected_variation`, `recall_last_used_variation`, `store_variation`, `delete_selected_variation` and `randomize_macros`, and **no variation names** (the `.adg` stores them as `MacroSnapshot/SnapshotName`; nothing on the LOM surface reads them). Writing each index 0-8 read back, and `recall_selected_variation()` moved the 16 macros to nine distinct vectors, identical immediately and five ticks later; the index read back unchanged after recall. Each pad's `OriginalSimpler` `Sample Selector` followed (Kick 0..8 across the nine), through the pad wrapper Rack's relay macro (a parameter named `Sample Selector`). A direct write of Macro 1 to 63.5 on the Drum Rack read back 63.5 and moved the Kick Simpler's selector to 4. Transport stopped and the track muted: nothing was heard and no recall was timed against a bar line. **Through the Max bridge** (`harness/live/rack-variation-bridge-probe.mjs`, two boots, test build staged, bridge f9ee70e1): the Rack's `info` lists the same variation properties and functions; on the observer-loaded Selector Kit, bridge recalls of indices 0-8 read the index back and matched the Python macro vectors exactly, in the same call and 300 ms later. On a stock Drum Rack inserted empty (`has_macro_mappings` false), `store_variation` raised `variation_count` 0 → 1 → 2 and the index read back, but `recall_selected_variation` left all 16 unmapped macros at their scrambled value, in the call and a second later: **a recall moves only mapped macros** (inferred from the two cases, not isolated macro by macro). | K2: `rackVariations(track)` reads the first Instrument or Drum Rack (count, selected index, `has_macro_mappings`, visible macros) on any track; `recallRackVariation(track, index)` refuses an index outside the count (`rack.variation_missing`), writes and reads back the index (`rack.variation_readback`), recalls, and returns the macros for the caller to compare with the saved Set. Writes land only on ARR- tracks and the canonical Set's `Kit Host` (K1, a copy of the Selector Kit), where conformance recalls `808` and `ER` against the kit's saved values. An unmapped macro left alone is modelled by FakeLive from the probe and not pinned on Live. A variation is an index; its label comes from the saved Set, never from Live. The probe runners were removed in K1. K6 (2026-09-15): the runtime's own Song transitions recall a variation on a Source's Rack and printed Main changes with it (`harness/live/kit-transition-probe.mjs`: across-transition envelope distance 0.252 vs 0.057 / 0.040 within a Song; the both-909 control 0.055). Macro reads and writes on a `DrumGroupDevice` behave as on an Instrument Rack here, but `automationTargets` still reads only `InstrumentGroupDevice`. |
| Return track create and delete by name | supported | Proved 2026-09-10 on Live 12.4.5 by the S3c semantics boot (boot 2 of S3c; bridge 1d6daab1, production device 022bb363, test build staged): the conformance block (`core/adapter/conformance.js`, S3c) created `ARR-Return-Probe` with `Song.create_return_track`, named it and read the name back (without Live's letter), and removed it with `delete_return_track(index)` found by name; the sends read afterwards no longer named it. | Conformance only: `createReturnTrack` / `deleteReturnTrackByName` accept `ARR-` names only, delete refuses a name that is missing or not unique (`return.missing`), and the suite leaves the Set's own returns as it found them. The Arranger never provisions a return. |
| Transposed loop variants: one composite build after a take (create_clip, add_new_notes, get_notes_extended), then an ordinary bar-quantized launch | supported | Proved 2026-09-19 on Live 12.4.6 / Max 9.1.5 by the Series TV semantics boot (production device 9033af96, bridge 1e99f422): a bar recorded into the empty MIDI conformance slot, four notes inserted (one at pitch 125), one +7 variant built into the next slot by `buildTransposedClips` and read back with count 3 and every pitch a fifth up, the out-of-range note dropped and counted, a second build into the occupied slot refused as `clip.occupied`, the variant launched with `fire(q_bar)` and read back playing while the take stopped; then a two-bar, forty-note base built into a variant in 65 ms while the audio lane played, whose slot read back playing, not triggered, not recording, across the build. | the maintainer's ruling (2026-09-19) after three designs: no Pitch device per lane and no second recording lane. The compiler declares one variant slot per distinct (unit, amount, effective key) on the loop's own lane; the engine builds them once, right after the capture window ends, on the lane's read-back that the take stopped recording; a transposed PLAY is a launch of the variant's slot in the same bulk launch as any PLAY. A variant not ready at its bar keeps the lane silent and rejoins at the next bar line a whole loop length after its start with the same bar-quantized fire — never a wrong pitch, no new Live call. The arithmetic is `core/model/transpose.js` alone; the bridge never transposes. Pinned in `core/adapter/conformance.js` (`transposedVariant`, `variantBuildWhilePlaying`). |
| Session record overdub into a playing MIDI clip (`Song.session_record` set and read back, armed lane) | supported | Probed 2026-09-30 on Live 12.4.6 / Max 9.1.5 (`harness/live/session-record-probe.mjs`, three boots, artifact `harness/out/session-record-probe.json`): with `session_record` set to 1 while a MIDI clip played on an ARMED lane, the four notes of a feed clip routed in with `Pre FX` landed in the playing clip at their positions (0.3, 2.7 — Live's Record Quantization was off) over one two-bar cycle, and the clip kept looping before, during and after. The on and the off are immediate, not bar-quantized: a note 1.8 beats after the on was captured, the first after the off was not. Every other armed lane takes part: an armed lane with a playing clip took the same notes (1 → 3), an armed lane with empty slots started a fresh, bar-quantized clip in the highlighted scene and, while it recorded, the off was deferred to its bar line (25 polls, 274 ms, never seen false); with those lanes disarmed around the window both stayed clean (bulk disarm 9 ms, re-arm 8 ms). The write lands after the LOM call returns: a same-call read-back is stale; a 10 ms poll settles it in 13–34 ms. Boot one was a false negative — the feed's MIDI needed the explicit `Pre FX` sub-routing. | Series OD (maintainer, 2026-09-30): an OVERDUB block is notes into the loop's own clip through this switch — whole cycles, author-sized; runs once like REC; starts the loop if not playing; MIDI only. The engine keeps session record on exactly while an OVERDUB is active, disarms the standing recording lanes in one bulk call at a window's open and re-arms them at its close, arms only the overdubbing lanes, and writes the switch `OVERDUB_SWITCH_LEAD_BEATS` (0.02) ahead of the bar, polled read-back (`session_record.readback`); Panic switches it off first. **ODR (2026-10-01):** on the maintainer's rig the off was refused for a whole bar, landing on the next bar line twice; `harness/live/overdub-off-probe.mjs` (seven off positions around a bar line on a recorded take: every off landed within 100 ms) and `harness/live/overdub-engine-probe.mjs` (the real engine on the canonical Set: off in 33 ms; with `--stray-fed`, an armed track outside the plan with MIDI arriving: a fresh 8-beat clip in the highlighted scene and the off held to the bar line, 31.7 for 28) named the cause. The engine now disarms every armed track in the Set around the window (`armedTracks()`), and restores the ones it changed. Pinned in `core/adapter/conformance.js` (`sessionRecordOverdub`). **ODR 3 (2026-10-01 evening):** Live also IMPLICITLY arms the selected MIDI track, session record records into it, and the LOM `arm` reads false for it — the Source the capture focus had selected for Push grew a ghost clip of the take's own playback (`ARR-S1-MIDI 3` on the maintainer's rig; `--fed-take` on the canonical Set: `ARR-S2-MIDI 1`, off held 28 → 32), which Live then launched over the loop. The engine parks Live's selection on the overdubbing lane while the switch is on (`holdFocus` / `releaseFocus` in `core/sched/scheduler.js`) and returns the focus when it goes off; a focus request during the window waits. **Rule 1 lifted (2026-10-01 night, `harness/live/overdub-join-probe.mjs`, two boots):** a DUB may start on the bar its REC ends — the fixed length belongs to the fire: the take closed at 8 beats and looped, and a marker note fed from that bar on landed in it, with the switch thrown a bar before the fire or 20 ms before the end bar alike (off settled in 130–160 ms). The compiler now joins REC→OVERDUB as REC→PLAY (`onFinish: 'play'`, no finite stop, no relaunch): the first `--joined` engine boot without the join saw a stop and a relaunch queued 0.4 beat after a bar line applied at once (Live's late-launch grace) and the take cut to 4 beats. **Also learned (second `--joined` boot):** a fixed-length take that STARTS while session record is on holds the off until it ends — the Keys REC one bar after the window, fired by the bridge's deferred hold ~0.3 beat into the close bar, held the off two bars (fourteen refused writes, 20 → 28). The scheduler now holds every REC dispatch while the switch is on (`recordHold`), and the bar-quantized fire still reaches its bar. **Held off (2026-10-01 night, the maintainer's rig, 3 runs in 10; semantics gate on Live 12.4.6):** a fresh take that appears mid-window still holds the off a bar, and every refused retry was a red toast. Pinned in conformance (`sessionRecordHold`): an armed empty track with MIDI arriving records a fresh clip, the refused off names it (`details.recording`, the bridge's read of every recording track), Live applies the held off by itself at the next bar line, and a lane disarmed under the switch stops overdubbing while its clip plays on. The engine now closes the window on time (lane disarmed), warns once (`overdubOffHeld`), reads the switch until it lets go (re-write once a bar), and only then returns focus and re-arms the standing lanes. |

## Push scope observed from installed Max 9.1.4

The installed `live.push` reference describes Push 2/3 playing preferences
(pad map, note colors, expressive-pad settings) and points to `live.banks` for
parameter-bank customization. It exposes no general custom navigation-button
or display-UI API. M14 therefore has two allowed paths: standard Max for Live
parameter banks, or a custom Remote Script only after G3 proves coexistence
with Live's Push script. Push hardware is not required for M0A.

## Inherited Push hardware evidence

The raw Push captures are not in this repository. They come from earlier Push
research by the maintainer (2026-08-16), which established:

- A guided Push 2 (firmware 1.0.71) sweep observed all 152 mapped controls, no
  unexpected addresses and no missed controls. Later captures verified MIDI
  mode, LED behaviour, the USB display, reconnect assumptions and clean
  display-interface release.
- Push 2 font tiers and display allocation were accepted on the real panel.
- A separate Push 3 protocol and display probe recorded explicit unknowns. It
  does not claim that Push 3 USB pad or button input was established.

## Gate G1 and local proofs completed

- The observer symlink points only from the approved User Library Remote
  Scripts path to this repository.
- A running, unverified Live process produces `BLOCKED` without any Live API
  interaction.
- The loopback server creates a fresh 256-bit token per run and its handoff
  helper writes mode 0600 outside the repository.
- The maintainer enabled the observer, hand-saved/froze the seed device, and provided Max
  and Live UI access for the one-time platform setup.
- The canonical fixture was saved by Live 12.4.3 so fresh scratch copies can be
  saved in place without a one-time compatibility conversion.

The normalized successful Live result is tracked at
`harness/fixtures/platform-probe-live12.4.3.json`. Probe recordings and all
`ARR-M0A-*` tracks were removed; the source fixture hash remained unchanged.
The final exact M0A verification passed on 2026-08-23. Its platform step
validated this versioned evidence, the current frozen binary, and the staging
copies without reopening Live or retrying the known-crashing termination path.

## M7 production-shell continuation

M7 retained the frozen M0A capability decisions and promoted them into the
production shell. On Live 12.4.3 / Max 9.1.4, the 176,934-byte frozen
`device/Arranger.amxd` (SHA-256
`f5d41db77cc228d9b40fe0de5c22de7d9660629efb6bdae7575cf08408e95b5c`)
cold-loaded from the configured Studio User Library and reported matching
builds `m7-shell-1`, `m7-server-1`, and `m7-v8-bridge-1`. The runtime bound only
`127.0.0.1:47655`, wrote a mode-0600 handoff, and kept the authenticated
harness command route out of the production bundle. Observer build
`m7-observer-1` authorized only the canonical harness Set. These observations
extend the evidence above. M7's exact verification passed on 2026-08-23; its
cleanup shut down the runtime, removed the private handoff, and deleted only
the disposable `ARR-Control` track while leaving Live open.

## M8 real LiveAdapter continuation

M8 promoted the M3 adapter contract into the Live 12.4.3 / Max 9.1.4 bridge.
The exact real-Live conformance run passed transport, track, routing, monitoring,
parameter, device-on, clip-slot, scheduled-stop, immediate-stop, and cleanup
operations through builds `m8-shell-1`, `m8-server-1`, and `m8-v8-bridge-1`.
Every setter returns an independent Live read-back or a structured adapter
error; asynchronous transport and slot state are polled with Max `Task` rather
than assumed synchronously. Live stores 97.3 BPM as the float32 value
`97.30000305175781`, so tempo alone uses a `1e-5` BPM comparison tolerance.

Four-bar fixed-length recordings read back exact lengths of 16 beats at 118,
130, and 97.3 BPM in 4/4, and 14 beats at 118 BPM in 7/8. The scheduled empty
Stop Button remained playing before its bar and stopped within the asserted
0.25-beat boundary window; immediate `Track.stop_all_clips(False)` completed
within the separate 0.5-beat bound. Independent observer dumps witnessed Live's
tempo, meter, track, monitoring, routing, and clip state. Missing and wrong
authorization were rejected by the harness route, and the production bundle
contains no `/cmd` route.

The final production artifacts are the 205,911-byte `device/Arranger.amxd`
(SHA-256 `266eca5b619490e2c08d7405fa1b32d3a57f6b7247bc7f2f37bef06b821c80aa`),
the 161,535-byte production bundle (SHA-256
`9b1ffef08ac0dd0592dac50b9a122c539e5c8b0d30eb328e89bdaf2ed747380a`),
and the 22,643-byte V8 bridge (SHA-256
`01c56bcac2818e54ef3a171e426bad7ea013d746abad67f166607b34e32f6f41`).
The frozen harness device is 206,818 bytes with SHA-256
`69d520e1a05943b5cdf2ffc905e91ea62a19900f87936ebe39a09acfea12c8b4`.
M8's exact verification passed on 2026-08-23. Cleanup removed the handoff and
all disposable `ARR-` tracks, restored the three production staging copies,
stopped transport, and left the authorized harness Set open.

## M9 song-setup continuation

M9 retained the M0A flat-topology decision and proved idempotent song setup on
Live 12.4.3 / Max 9.1.4 through builds `m8-shell-1`, `m8-server-1`,
`m9-v8-bridge-2`, and observer `m9-observer-1`. Northern Lights provisioned its
compiled audio and MIDI voices once, reused them on the second pass, and read
back exact input/output routing, Monitoring Off, unmuted and unfrozen state,
empty reserved Stop Button slots, and simultaneous arm capability across both
Sources. The independent observer also witnessed device class and instance
parameters by `original_name`.

Renaming the final voice through the exact-name `ARR-`-scoped observer command
produced only a `(type,lastIndex)` `RepairCandidate`; no automatic retargeting
occurred. Explicit confirmation restored a green preflight, and deleting that
same re-resolved track produced `Missing`. Unit coverage also proves optional
scratch provisioning, required clips, ambiguous/type-mismatched bindings,
frozen/routing/plugin/parameter/Stop Button faults, next-song readiness, and a
failed concurrent-arm proof.

The final production artifacts are the 212,204-byte `device/Arranger.amxd`
(SHA-256 `43d80b4d868f02001951ed54fd4605e579793aad38a4b749140da33ffa566240`),
the 162,201-byte production bundle (SHA-256
`1653aa61503c4731d312b7cade1ebc68c6bb16663fefbc79786aacbf46355227`),
and the 25,355-byte V8 bridge (SHA-256
`9cfd7bf7dcd6137021759a7a04883bb977e78eebfbb29b4871858366ba21408d`).
The frozen harness device is 209,228 bytes with SHA-256
`4b45f70061ce20e84b877c1b35813bff85421a86108d708b106497d305fa72fa`.
M9's exact verification passed on 2026-08-24. Cleanup removed the runtime
handoff and all disposable `ARR-` tracks, restored byte-identical production
staging copies, stopped transport, and left the authorized harness Set open.

## M10 performance proof continuation

M10 rejected the previous `song_track_activator` Thru path because requesting
Off read back On. The `m10-v8-bridge-2` fallback uses the M9-proven `Track.mute`
setter with an independent inverse read-back. It also treats a scheduled Stop
Button as successful when independent read-back sees either the queued trigger
or an already completed stop after a previously playing track crossed the
boundary. Same-target record, play, and stop adapter writes are issued in
concurrent batches, and real 130 BPM stress selected a two-beat scheduler
lookahead after one beat put the second simultaneous Source one bar late.

High-frequency full observer dumps and 20 ms all-slot bridge polling materially
perturbed real transport scheduling and are unsupported as timing witnesses.
The selected M10 witness uses 100 ms direct `isRecording` samples for the
current Source pair, checks only the next pair remains absent, and brackets the
moving-transport interval with independent observer dumps. With that witness,
narrow runs at 118 and 130 BPM each proved eight one-bar audio/MIDI recordings,
exact four-beat lengths, zero observed bar drift, Hold/Continue, monitor
changes, and Panic.

The final resumed iteration stages timed actions synchronously before slow
same-target adapter work, services them through an independent transport-tick
pump, and awaits them at Part state boundaries. The exact gate passed lint over
84 JavaScript files, all 101 unit tests, and six real-Live runs: three at 118
BPM and three at 130 BPM, each with eight loops, Hold/Continue, monitor changes,
and Panic.

The completed artifacts are the 209,614-byte production device with SHA-256
`884d6a476faf90e4d03ef917d9081c57e151303ca847e6bbe2da2eb99606e21a`,
the 210,513-byte harness device with SHA-256
`b6874ffded3616ffe04ac58974496da98de841c95c08140e44f66e7e36b3c65c`,
the 161,535-byte production bundle with SHA-256
`9b1ffef08ac0dd0592dac50b9a122c539e5c8b0d30eb328e89bdaf2ed747380a`,
the 162,424-byte harness bundle with SHA-256
`e5b6d609934ca57ac3672ed729799b44a08094a8fd1a5a020eb80815f6de8a00`,
and the 26,635-byte bridge with SHA-256
`2be4a009813f1066c6bf370753b5b458ff5b3c1c2a8b63c87850bc49c11ba8d4`.
Cleanup left no runtime handoff or `ARR-` tracks, stopped transport, restored all
three production staging files byte-identically, and left the exact canonical
Set open in Live 12.4.3.

## G2 hardware acceptance continuation

On 2026-08-24, the maintainer completed the human listening gate with Scarlett 18i20 USB
input 1 and a Track-enabled Launchpad Pro MK3 routed through Operator. One 118
BPM interactive run captured eight exact four-beat clips. Hold muted both live
Sources while the remaining loops continued, Continue restored all eight loops
and both live inputs on a later bar, and Panic produced zero active loops while
both inputs remained available. The performer alternated guitar for capture
bars 1–2 and Launchpad for bars 3–4 because only one instrument can be played
at a time. The sign-off is `harness/gates/g2.json`.

G2 also established the metronome lifecycle requirement recorded above. M13's
real-Live proof subsequently established the selected bridge's setter and
independent read-back support without changing Live Preferences.

## M14 controller continuation

M14 selected the mandatory standard device-bank path without claiming custom
Push ownership. The Live-licensed device exposes six Trigger-mode actions
(`Hold`, `Continue`, `Skip`, `Cancel`, `Re-record`, and `Panic`), two dials
(`Param 1` and `Param 2`), and a named `live.banks` Performance bank. The dials
bind deterministically to the first two parameter aliases in the current plan;
manual changes use the existing override seam until explicit automation clears
that target.

A cold Live 12.4.3 / Max 9.1.4 run through `m14-server-1-test` independently
read all eight parameters and drove every action and dial into the authenticated
runtime. Live's LOM enumerated the parameters alphabetically—`Cancel`,
`Continue`, `Hold`, `Panic`, `Param 1`, `Param 2`, `Re-record`, `Skip`—rather
than in bank order. The explicit `live.banks` declaration remains the sole
authority for standard Push presentation order. The USB inventory found no
Push, so G3 is deferred; the browser HUD remains authoritative and no MIDI,
USB, Remote Script, or Preferences ownership was claimed.

The final artifacts are the 319,015-byte production AMXD with SHA-256
`0dfc3f3e48cd1d8ad51e1cd156539b0c84a1076d3b0f8d9f072153276e1b8cd2`,
the 320,064-byte harness AMXD with SHA-256
`476e917f448217f580d322fc6bbca7ebadd3e6f439179ae73dc123f49257bb52`,
the 251,527-byte production bundle with SHA-256
`905cfdeb0fae90501e8f58362990bbcce36baac94d946e7805a0f8ffa12c9df5`,
the 252,416-byte harness bundle with SHA-256
`01fd8f45c3832ee6d5a433bd1cbd18d22d8f597cbce54d73855c655b5c099d99`,
and the unchanged 30,271-byte bridge with SHA-256
`935323099e280934dc27ded1a5ce5ce6cf8c83095c67b660adfd72658ba90daa`.
The exact M14 gate passed on 2026-08-24. Its final cleanup also re-proved the
guarded native quit route and stopped both Live and its windowless Max helper.

## M15 setlist and ARR-Print continuation

M15 promoted the M6 show engine into the authenticated production runtime.
Builds `m15-server-2`, `m15-v8-bridge-1`, and `m15-observer-1` provisioned flat
per-song buses and song-scoped tracks, activated only the current song, and
created the exact muted `ARR-Print` audio track with Live's `Resampling` input.
The three-song Live 12.4.3 proof exercised `auto`, `autoAfterPart`, and `wait`;
the final song remained in its Holding transition until authenticated
`/control continue` completed the show.

The independent observer sampled tempo, song time, and transport every 100 ms
throughout the run. It saw exactly the ordered 120, 150, and 180 BPM segments,
and each later tempo segment aligned with the corresponding observed song
boundary. The sampler's maximum accepted gap was 250 ms. ARR-Print produced
three clips whose lengths were within one beat of the expected 4, 3, and 5
beats, whose names matched `<song> take 1 <ISO>`, and whose `file_path` values
resolved to existing files on disk. All per-song buses read back muted after
completion.

The final artifacts are the 400,329-byte production AMXD with SHA-256
`1d3e93250192e0c047563320547e524d57e4a152b91039e068d819eccde8c15d`,
the 401,374-byte harness AMXD with SHA-256
`91c2f22e60f66f197f63250cc1f9ebedaa5b9bdb0ab734b5bfbef679e814682b`,
the 331,511-byte production bundle with SHA-256
`8166881e19eecef114ab20d169a6a4d53aa8f744c55c9511c35b7df4bb0a90eb`,
the 332,400-byte harness bundle with SHA-256
`a8abe4c33985f732b1304d8f1a118d94b8fcda0574817bec1a653b5b6ddd8eda`,
and the 31,601-byte bridge with SHA-256
`fd6b7f0c651133bb2a7f3b6f5438e06d660f4b9c4b29d9b92042537511f76656`.
The exact M15 gate passed guards/syntax over 110 JavaScript files, all 122 unit
tests, and the real-Live show test. Cleanup stopped transport, removed the
handoff and all disposable `ARR-` tracks, restored all three production staging
files byte-identically, discarded the canonical Set without saving, and again
stopped Live plus its Max helper through the then-selected guarded native menu
route. The current capability decision above retains only that guarded
native-menu path; application-level quit AppleEvents remain prohibited.

## Live 12.4.3 shell teardown decision

The Max 9.1.4 app bundled inside Live 12 opens patchers standalone but labels
them `saving disabled`; its Save and Export Max for Live Device commands are
disabled. Standalone Max is therefore useful only for read-only inspection in
this environment. Refreezing `device/Arranger.amxd` must use the Max editor
opened from Live, after the observer has authorized the exact harness Set.

Removing the disposable track while its frozen Max device was active produced
a Live main-thread `EXC_BAD_ACCESS` in
`LSong::TrackRemoveController`. Application-level quit AppleEvents after the
device had loaded also crashed in AppKit even after the runtime, bridge, and
Node-for-Max server had shut down. That termination mechanism remains
prohibited. A native menu sequence completed on 2026-08-24 and remains the
selected automated cleanup path: explicitly shut down runtime, reset all
verified disposable `ARR-` tracks, reopen the same exact authorized harness Set,
choose native **Don't Save**, require its advancing heartbeat, and invoke
**Live → Quit Live** through accessibility. `harness/live/quit-live.mjs`
implements those guards. Track deletion remains limited to independently
resolved `ARR-` tracks that do not host the active shell.

## Superseded M16 topology evidence

The 2026-08-25 M16 scale run created the old ten-song, 25-Source topology and
then timed out in `findTracks` after roughly fourteen minutes. Its 365-track
derivation, successful 15-lane narrow proof, exact failure behavior, and WIP
classification are recorded in `docs/fixed-pool-refactor-evidence.md`.

This result locks a product-level performance capability decision: V1 uses one
prepared fixed Rig Profile. Physical tracks do not multiply by song, Source, or
named loop; songs reuse tracks through deterministic clip-slot banks. The
standard 8 Loop + 8 Asset + 10 Source Bank topology (four audio and six MIDI
Sources since S2a, 2026-09-09; eight Sources before it) is 29 managed tracks
with Control, shared Song Bus, and optional ARR-Print. A Set persisted under
the eight-Source profile loads as the current one (`core/model/sets.js`
`migratePlan` upgrades any `standard-…` rig whose track ids the profile still
names, carrying each entry's saved fields by id) and gains `ARR-S5-MIDI` and
`ARR-S6-MIDI` on its first bind, one track per mutation, with nothing else
moved. The committed template Sets keep their eight-Source bytes; the
template verifier proves them as loaded and accepts those two tracks absent. Real-plugin startup remains a
G4 measurement because a deliberately larger prepared Source Bank can still add
plugin memory and Set-open cost.

## R4 fixed-pool integration continuation

R4 promoted the bounded Rig Profile into the Live runtime through builds
`r4-server-3` and `r4-v8-bridge-5`. The exact Live 12.4.3 run created the 8 Loop,
8 Asset, 8 Source, shared-bus, and Control tracks once, then reused all 26
managed tracks for a differently mapped second song without adding tracks.
Mutable capture reset deleted only its declared slot. Independent Monitor
selector writes/read-backs passed on both audio and MIDI Source tracks, while
the production decision remains the G2-audible `setThru` fallback because this
unattended run could not add a new audible human sign-off.

The exact gate measured 5,703.9 ms cold activation, 3,841.7 ms warm activation,
and 612.8 ms cached song preparation. These satisfy the 15-second activation and
1-second cached-preparation budgets. It passed guards/syntax over 126 JavaScript
files, all 152 unit tests, and the real-Live fixed-pool test. Cleanup stopped
transport, removed the private handoff and all disposable `ARR-` tracks, restored
the three production staging files byte-identically, and left the exact canonical
harness Set open.

The completed artifacts are the 500,949-byte production AMXD with SHA-256
`33ce54c1156f4f77354da587f7c7b03c5d715e7a691c7005981b1a9ece3962a0`,
the 501,852-byte harness AMXD with SHA-256
`cf8cde033cdd1e287f8cc3809c786cb32095e553c8340ceca8e2b038aad7def8`,
the production bundle with SHA-256
`d3fb3d7dfa8abdb0747eb4d91d79f9aa1b7722e923e1508e3ec1a0f298c6eb12`,
the harness bundle with SHA-256
`db6d2c90563e01ac474e8e272f8f36c37e3e9aa48b22ee3d6ad807530c6f9b68`,
and the bridge with SHA-256
`976d266689bca35f3bd45d280d3febef79255f3c7bad02447ddd093d20c3757b`.

## R5 representative-song continuation

R5 exercised the bounded Rig with a finite 12-bar mixed audio/MIDI song through
builds `r5-server-5-test` and `r5-v8-bridge-9`. One prerecorded audio asset,
three one-bar captures, one two-bar capture, a monitor-only window, loop
stop/restart, a two-bar bus fade, and finite completion all passed in the exact
canonical Set. Capture clips read back as exact 4, 4, 4, and 8 beats; the peak
recorder count was one. The asset and post-capture MIDI proof produced output
meter peaks of `0.7479` and `0.7421`, and the scheduler reported no errors.

Live API calls during a moving transport materially perturb scheduling, so R5
does not treat high-frequency observer polling as a timing oracle. The selected
path uses the existing `plugsync~` heartbeat, claims bar-quantized work before
any adapter await, and stages both queued and timed work safely inside the
preceding bar. Capture lanes are pre-armed before transport starts. A lane is
disarmed before its empty Stop Button is fired, then re-armed only when a later
recording reuses it; this prevents a stop request from starting an unintended
recording. Disjoint same-boundary track actions dispatch concurrently, while
same-kind launches can use one bulk Max-bridge command. The bridge records the
request beat and every setter either returns independent read-back or throws an
adapter error. Imported audio assets explicitly enable and read back both
warping and looping.

The recovery continuation passed Cancel, Hold/Continue, non-destructive
re-record lane rotation, and Panic while preserving Source monitoring. The
production AMXD is 518,159 bytes with SHA-256
`5163a5ba33462eb7f0fac03018fbae0f25c62b5ec86cb3c6ed2a5a4635b187c6`;
the frozen harness AMXD is 519,204 bytes with SHA-256
`b76690833f8dda1d0a1ae8fdbbd463a325f65c5bf019fd8c37dad06ac3751764`.
The production device embeds `r5-server-5`, `r5-v8-bridge-9`, and no `/cmd`;
the harness device embeds `r5-server-5-test`, the same bridge, and `/cmd`.

## R6 editor, HUD, and schema-v2 persistence continuation

R6 adapted the authenticated editor and HUD to the fixed Rig Profile. The
editor authors Source Bank entries, typed Loop/Asset Lane assignments,
arbitrary Part catalogues, capture-once semantics, 1/2/4-bar Record blocks,
capture-metronome modes, capacity errors, Preflight, and Reset Song without
exposing unstable Live identities. Reset names only declared mutable capture
slots and excludes prepared assets and user clips. Version-1 imports migrate
explicitly to version 2; export retains the canonical version-2 bytes. The HUD
now reports passage click, lane/loop identity, transition preparation, and
capacity/read-back failures.

The exact Live 12.4.3 persistence proof loaded the R6 device into a fresh
ignored scratch Set, PUT the representative schema-v2 plan, and restored the
same canonical bytes after a real device delete/undo reload. Native **Save Live
Set** advanced the scratch file, guarded cleanup stopped the runtime and removed
only `ARR-Control`, and the guarded native-menu sequence closed Live. A later
cold reopen restored the saved plan byte-identically. The persistence and
guarded cleanup results remain valid under the capability decision above.

The exact R6 gate passed guards/syntax over 130 JavaScript files, all 162 unit
tests, all 15 Playwright UI tests including the 1920x1080 and 1280x800 visual
baselines, and the real scratch-Set persistence test. Production embeds
`r6-server-1`, `r5-v8-bridge-9`, and no `/cmd`; the harness device embeds
`r6-server-1-test`, the same bridge, and `/cmd`.

The completed artifacts are the 563,993-byte production AMXD with SHA-256
`9e8ed36081bd739e1d8a002e72cfe15e94efd58dd21b13c2010136fe7086d72f`,
the 565,038-byte harness AMXD with SHA-256
`ae5cc90899f0ecb20b7730f823d268bbccae6e42715fcdb749be9b306bd18230`,
the production bundle with SHA-256
`08c8388d9cbf4fbc4da2efd7416d970bc726bbd43f29a469be47daa432ba4110`,
the harness bundle with SHA-256
`4cbacc7fc99a8623c12a2fb8f3b14057d3ccfef64d8b78bad2c9fa1e42a131bf`,
and the bridge with SHA-256
`e2f4a4203d4cd65f7c3b62b196c7bbeb36eeb6da769fb8095c9b9746ff2eb72a`.

## U3 prepared-Asset discovery continuation

U3 added explicit eight-slot content capacity and reserved Stop row 8 to every
standard Asset Lane. On Live 12.4.5 / Max 9.1.5, the exact canonical harness
provisioned the disposable fixed Rig with optional ARR-Print disabled, verified
all eight Stop rows, and returned 64 stable lane/slot descriptors in 223.570 ms
focused / 255.240 ms exact.
Generated WAV fixtures proved add, rename, removal, replacement, clip name, and
exact `file_path` read-back. Direct absolute-path audio import therefore works
as a controlled adapter capability, while Live drag-and-drop remains the V1
user workflow.

The full 64-slot observer setup did not complete within the authenticated
12-second refresh deadline. V1 therefore selects explicit authenticated manual
Refresh backed by an idle-only bounded scan. Refresh is rejected outside Idle,
Prepared, and Reset-ready states; no scan is scheduled from a performance-time
callback. Live Asset lanes must remain unchanged during Performance Mode, and
the next idle Refresh/Preflight detects preparation drift.

The same run exposed two setup constraints now locked into the adapter. Peer
routes use a scaffold phase that creates the complete fixed topology before a
second configuration phase. Both phases retain the proven one-track bridge
mutation size: a 27-track single bridge mutation caused Live to exit. Blank MIDI
Source tracks are left unrouted by the Asset-only harness because Live exposes
only MIDI destinations until their prepared instrument is loaded.

The U3 artifacts are the 624,684-byte production AMXD with SHA-256
`9791ce569d4f37b4b60654271423faf19f914652140b6af7290d1afb530230bf`,
the 625,595-byte harness AMXD with SHA-256
`adb044e02429153bc58bae7460b9cec4a1641d4f1e2077f0e4d957d9b61250a4`,
the 520,071-byte production bundle with SHA-256
`2149dd3a27ec5c0b97d1bf8fce275e88852c01fc57a485422071c2b1a8d7812a`,
the 520,960-byte harness bundle with SHA-256
`f98ae09398267691f34d08ba2d7c0b7b784782d24ca2f72956169797d96bcbe5`,
and the 67,662-byte bridge with SHA-256
`d4d75eb81fa8dfad57ce435462a6f2216e157ed0643aa1609a8cf4265c3f094a`.
Production excludes `/cmd`; the harness includes it. Both embed
`u3-server-1`, `u3-v8-bridge-1`, and the selected `manual-idle-refresh` path.

## U4 prepared-Asset performance continuation

U4 promoted the U3 inventory into the performance contract. Prepared clip
identity is the global Rig Asset Lane ID plus slot; clip names remain editable
labels, while readable `file_path` is the expected media fingerprint. Asset
slots no longer consume song-local Loop capture rows. Finite Asset regions
compile to an exact launch and a queued stop through global reserved row 8.

The canonical Live 12.4.5 / Max 9.1.5 proof exercised `Drums Intro`, `Drums
Main`, and `Pad` across two Asset Lanes and two songs. It passed rename, move,
replacement, explicit remap, stale-preflight, concurrent playback, sequential
same-lane replacement, finite stopping, transition reuse, and non-destructive
Reset Song with final catalogue generation 11. The rig omitted optional Show
Print; `u4-server-3` honors that omission instead of dynamically creating a
non-Arranger cleanup surface. Fixed-rig preflight requires Loop Lanes—not idle
Source Bank tracks—to be armable because Sources remain unarmed Monitor In and
use the independently read-back input route as their live-input gate.

The U4 artifacts are the 642,831-byte production AMXD with SHA-256
`5ab4bb4dbcf9626f64cc26b1fe8ecbc1f343ba4e75096369a80475eb3d1f3b11`,
the 643,876-byte harness AMXD with SHA-256
`2b71ebdabc506e1892f2ce1c78b73ecc01ade4dfbbdb6bad083a6436b188699f`,
the 538,352-byte production bundle with SHA-256
`b7488710b8fbaa212704465af0b029eff6f573225ba94bc141e06b31dac4c7e1`,
the 539,241-byte harness bundle with SHA-256
`022175900bb9ec79a1b66a653d5f03e905935bc0353e976caad0021e7e45c4f1`,
and the unchanged 67,662-byte bridge with SHA-256
`d4d75eb81fa8dfad57ce435462a6f2216e157ed0643aa1609a8cf4265c3f094a`.
Production excludes `/cmd`; the harness includes it. Both embed
`u4-server-3` and `u3-v8-bridge-1`.

## U8 release-candidate hardening continuation

The final Live 12.4.5 hardening run selects bridge `u8-v8-bridge-10`. Timing-
critical track resolution uses the fixed-rig provisioning cache, invalidates it
when Live's track count changes, and independently re-reads the selected exact
track name before every setter. A name/index drift therefore fails safely
without rescanning every track before the launch boundary. Finite recordings
install one exact-slot `is_triggered` observer before firing and close it on
every result or error path. Launch read-back samples synchronously immediately
after the setter, then uses bounded target-aware polling; an exact slot that is
already playing returns an independent no-op witness. These are the selected
setter/read-back capabilities for the V1 release candidate.

The completed `npm run verify:all` Live phase exercised ten songs, 25 Source
declarations, 35 loop declarations, 30 prepared Asset declarations, 40 scenes,
and the fixed 27-track Rig. It dispatched 235 events with zero missed bar events
and zero scheduler errors, measured scheduler decision p95 at 0.040 ms, and
kept the slowest cached transition at 883.416 ms. Audio Loop, MIDI Loop, and
prepared Asset playback all reached the downstream Main witness. Asset
rename/move/remap/stale recovery, shared-bank monitoring, Reset Song, runtime
restart, Set reopen/rebind/repair, failed incoming preflight, and controller
disconnect fallback all passed.

The final artifacts are the 751,246-byte production AMXD with SHA-256
`64a5bbe1b0d68450410e3be305eec3fc975a931046905c58c6f47a10e790f963`,
the 752,149-byte harness AMXD with SHA-256
`123721bba84a6ee17fc3998bf23b066c4abaab71a77c662027c205e18c8ac701`,
the 633,291-byte production bundle with SHA-256
`3b15d95cf6e2bb046c462278a8153a2f483df61207894a05d5e6963fff25f7fd`,
the 634,180-byte harness bundle with SHA-256
`122d6559ad1d2cac435e8eac023c70f26af6c57d47029cffe1710bfc398fff75`,
and the 80,741-byte bridge with SHA-256
`e3a2441beedc707b155635f2bc6096479b745bfc6b3896a9a836abdc5e3827ed`.
Production excludes `/cmd`; the harness contains its test runtime and `/cmd`.
Guarded native **Don't Save** cleanup stopped Live and Max without saving a Set.

## Historical U9 editor and controller-presentation continuation

The following evidence remains a supported capability record, but U9 release
acceptance was superseded before completion by C0, C0A, and C1–C11 in
the maintainer's private notes ("2026-08-29-release-correctness-remediation").

Live 12.4.5 / Max 9.1.5 confirms that Arranger action parameters are binary
momentary actions, not continuous controls. A first six-action shell revision used
parameter-enabled `live.text` objects in explicit `live.banks` button slots; it
looked correct in Live's compact panel, but the maintainer's connected Push 2 exposed only
Param 1 and Param 2. Installed `live.banks` documentation names supported
parameter objects including `live.button` but does not name `live.text`.

The selected correction uses Trigger-mode `live.button` parameters exclusively
for Push bank buttons and separate labeled, non-parameter `textbutton` controls
for Live's compact panel. The current shell exposes eleven distinct actions in
two banks: Transport first (Start, Pause/Resume, Reset, Previous Song, Next
Song, Panic) and Performance second (Hold, Continue, Skip, Cancel, Re-record,
Panic). Param 1 and Param 2 remain `live.dial` encoder targets in both banks.
The browser HUD remains the authoritative performance display under the
accepted G3 standard-bank scope. This mapping has one additional Max constraint:
transfer the complete patch in patching view, not Presentation view.
Presentation-only Select All previously left hidden parameters behind and Live
exposed duplicate action names. A short Push 2 rendering recheck after the
transport-bank refreeze remains useful; it does not reopen the already-retired
broad Push protocol sweep.

Installed `live.banks` help also explains the missing navigation step behind
the initial two-control report: Push 2's ordinary device overview can show only
the two encoder parameters. For the focused G3 recheck, press the display button
directly above the Arranger device name to enter its named device banks, then
confirm both Transport and Performance actions render as momentary controls. No
MIDI/USB port claim or new hardware probe is involved.

**Amended 2026-09-09 (S2R walk).** The Performance bank never rendered on the
Push 3 because it never existed in the frozen device: live.banks `edit` edits
an existing bank and cannot create one, the patcher's loadbang only ever sent
`edit 1 Performance …`, and every committed container since U9 carried bank 0
alone while the source patcher declared two (the wiring sync reads box texts
and edges, never `parameterbanks`). VR's G3 sign-off was therefore against a
device that could not show Open Editor, Sound Check, Hold, Continue, Skip, or
the S2g Monitor encoder. The loadbang now asks `getcount` and sends `new 1
Performance …` when the count is one, then the edit, both derived from
`device/src/controller-params.js`; `tools/amxd-patcher-sync.mjs frozenBankDrift`
blocks a release whose frozen `parameterbanks` differ from the source's. `new`
on Live-owned Max is proved by the next refreeze: the captured container must
carry both banks, and the Push 3 must show the bank.

A newly loaded empty `pattr` can report the Max integer sentinel `[0]` rather
than an empty list. The selected U9 runtime treats either representation as
blank, creates the schema-v2 standard-profile starter Show (the eight-Source
profile of the time; `standard-4a6m` since S2a), and writes independent
canonical bytes back through the existing persistence seam. The final installed
production device returned `Untitled Show`, one Song, and one four-bar Part on a
fresh canonical-harness load.

Max for Live device Presentation state is a patcher property distinct from the
editor's temporary Presentation-mode view. The refreeze workflow must enable
**Open in Presentation** on the loaded Live-owned patcher before freezing and
saving. The final production AMXD is 783,197 bytes with SHA-256
`fb5ec074689ce56a3724fbbf1437ef9608e751ddde07ac81d11b127bb8f66df6`;
the ignored harness AMXD is 781,494 bytes with SHA-256
`4b46e2675e51ef39fb4f8a5fe33d25efaf455175aed1d90fe9ed0c014d8906ec`.
Both contain 54 boxes and 63 patchlines and embed `openinpresentation`,
`u9-server-3`, `u9-shell-3`, and `u8-v8-bridge-10`; production excludes `/cmd`
and the harness contains it. Fresh installed production passed blank cold
Preflight in 5.232 seconds with all 64 Asset slots ready and no issues. Unused
empty MIDI Source banks independently read back `No Output`; only MIDI banks
used by a Song retain the required prepared-instrument output check.

The final U9 control audit adds a distinct supported transport capability:
Live 12.4.5 `Song.start_playing` starts from the beginning but is not a reliable
resume operation after holding the transport at its insert position.
`Song.continue_playing` resumed that exact held playhead in the permanent
frozen-device workflow. Bridge `u9-v8-bridge-3` therefore exposes a separate
`continuePlaying` adapter operation and independently reads back
`is_playing === true`, with `transport.continue_readback` on failure. The exact
workflow also proved deterministic Start, Reset, Previous Song, Next Song, and
logical invalid-order rejection through `u9-server-9` / `u9-shell-4`. The final
production AMXD is 851,300 bytes with SHA-256
`7e0168fb855f8e6c43d74ad3a37c388600aafd7da5feed5f47a06d034dfd7460`;
the harness AMXD is 849,698 bytes with SHA-256
`8e995a952ebabb1c703ee6d61d3ed2e7638e5e0192da91d4290cec5a7a32edc8`.
Both embed bridge 3; production excludes `/cmd`, and the harness includes it.
The subsequent cold narrow replay dispatched 47 events with zero missed bar
events and ended through guarded native **Don't Save** cleanup.

## 2026-08-31 — C0A revision: replace-only frozen-payload repack (approved by the maintainer in session)

The maintainer acknowledged and approved adopting a replace-only repacker (now `tools/amxd-repack.mjs`) as a
sanctioned mechanism, revising the C0A consequence "do not add an AMXD
serializer" as follows. Recorded here per the adoption gate in that
project's design note.

**What is now permitted** — a replace-only, loss-preserving repack of an
already-Max-frozen `.amxd` that swaps the payload of exactly one named
TEXT dependency (e.g. the server bundle, or the v8 bridge file), using
`tools/amxd-repack.mjs`, under ALL
of these conditions per use:

1. The container was produced by Max's own freeze (the tool refuses
   encrypted/unfrozen/malformed containers); the repacker never CREATES a
   frozen container.
2. The old payload's SHA-256 is supplied and verified as a precondition.
3. The tool's self-verification passes (re-parse plus byte-compare of
   every non-target region), and `tools/amxd-audit.mjs` plus this repo's
   `harness/out/audit-refreeze.mjs` byte checks pass on the output.
4. The result is gated by a cold-load in Live with every `device/build`
   absolute-path target held aside (renamed) and an N4M working-directory
   provenance check (must be the mxt extraction dir), proving the embedded
   payload executes — per the absolute-path shadowing finding below.
5. The verdict is recorded in the progress ledger before the artifact is
   treated as production.

**Restrictions recorded for the 2026-08-31 repacker** (the 2026-12-10 production profile above supersedes this restriction for the Arranger production build): the unfrozen development loader; any
tool that generates or serializes frozen containers or undocumented AMXD
chunks; patcher-structure changes outside Max (a patcher change still
requires the observer-authorized Live-owned Max freeze).

**Evidence**: T6 load gate 2026-08-31 on Live 12.4.5
(2026-08-19_225ce5e356) / bundled Max 9.1.5 (3db35fa476d) — two cold loads
executed a repacked server payload (`f1-server-1-repack1`), verified by
this repo's read-only probe (handoff + /state + N4M cwd) with the
absolute-path targets held; restore was hash-verified. Full chain in
the maintainer's private notes; 21 tests green including byte-identical
round-trips and an independent Python reimplementation reproducing output
bit-for-bit.

## 2026-08-31 — Platform finding: absolute-path dependencies shadow the frozen payload

On this machine, a frozen device whose `node.script`/`v8` box text carries
an absolute `device/build/...` path executes the LOOSE file when it exists,
falling back to the embedded frozen copy only when it is absent (proven
live: N4M cwd `device/build` with the file present vs the mxt extraction
dir with it held aside; the runtime's self-reported build followed the
executing copy). Consequences: (a) every embedded-payload verification
must hold the absolute-path targets aside and check N4M cwd; (b) on
machines without the repo checkout, only the embedded payload can run;
(c) the shadow is usable deliberately as a dev-iteration mechanism —
rebuilding the loose bundle and reloading the device executes new code
without a refreeze, provided the session ends with a real refreeze (or
sanctioned repack) plus the held-aside cold-load gate.

## LOM methods the bridge calls

T5 (2026-09-10). Every Live Object Model method `device/src/lom-bridge/spike-v8.js`
passes to `call()`, each proved on Live 12.4.5 by the gate named. PF2 called
`Song.begin_undo_step`, which Live 12.4.5 does not have, and nothing offline
said so: `tools/bridge-lom-surface.test.mjs` now fails when the bridge calls a
method missing from this list, and when the list names one the bridge no
longer calls. Adding a method means adding it here with the gate that proved it.

- `start_playing` — Song; every Live gate's Start.
- `continue_playing` — Song; Resume (semantics, ten-song).
- `stop_playing` — Song; every Live gate's Stop.
- `create_audio_track` — Song; provisioning (semantics, ten-song).
- `create_midi_track` — Song; provisioning (semantics, ten-song).
- `delete_track` — Song; ARR- cleanup (every Live gate).
- `create_scene` — Song; Session rows (ten-song).
- `fire` — ClipSlot; launches and fixed-length records (semantics).
- `stop_all_clips` — Track; immediate stop and queued-launch clear (semantics).
- `stop_all_clips` — Song; Panic and Stop (semantics, Series CY 2026-09-22).
- `create_clip` — ClipSlot; seeded MIDI clips (acceptance, rack-chain probe); a transposed variant's clip (semantics, Series TV 2026-09-19).
- `add_new_notes` — Clip; seeded notes (acceptance); a variant's transposed notes (semantics, Series TV 2026-09-19).
- `get_notes_extended` — Clip; note read-back (acceptance); the full read a variant is built from and its read-back (semantics, Series TV 2026-09-19).
- `create_audio_clip` — ClipSlot; prepared Assets (acceptance, ten-song).
- `delete_clip` — ClipSlot; take clearing (semantics, ten-song).
- `insert_device` — Track and Chain; stock devices and chain devices (semantics, rack-chain probe).
- `insert_chain` — RackDevice; chain creation (semantics, rack-chain probe).
- `create_return_track` — Song; the conformance suite's `ARR-Return-Probe` (proved 2026-09-10, S3c semantics boot 2).
- `delete_return_track` — Song; removing `ARR-Return-Probe` by name (proved 2026-09-10, S3c semantics boot 2).
- `recall_selected_variation` — RackDevice; `recallRackVariation` (K2), conformance on the canonical Set's `Kit Host` (the bridge probe proved it on a mapped Selector Kit, 2026-09-15).

Properties the bridge sets (not methods, so not in the list the surface test
enforces): `session_record` on Song, set to 1/0 and read back by
`setSessionRecord` (Series OD, 2026-09-30; conformance `sessionRecordOverdub`,
semantics).

