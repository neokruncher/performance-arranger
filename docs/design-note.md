The design is feasible. The central decision is a two-level LEGO editor backed by ordinary Live clips on a small prepared pool of reusable tracks, with Max for Live handling scheduling, control, and the performance HUD.

# Performance Arranger — V1 Specification

## 1. Purpose

Create a Max for Live performance system for prearranged, multi-track live looping.

The performer prepares a show as reusable song sections and actions. During performance, the system automatically records, starts, stops, and recalls loops; launches prerecorded material; performs simple automation; manages song transitions; and presents clear advance cues.

The performer should not need to follow Ableton’s Arrangement View or edit MIDI during performance.

## 2. Core design principles

- Automatic operation is the default.
- All planned actions are aligned to bar boundaries.
- The performer can intervene without destroying the underlying plan.
- Long songs are represented as compact section blocks, not a proportionally long timeline.
- A detailed timeline is shown only for the currently edited section.
- A separate derived Full Song Layout expands every Part occurrence for
  navigation and verification without becoming a second editing authority.
- Live’s own audio and MIDI clips are used for loop storage.
- The performance interface hides the underlying playback lanes.
- Push is the primary controller, with generic MIDI-mapping support for other controllers.
- Track setup and song logic are separate: a prepared Rig Profile defines the physical tracks, while each song assigns Sources and Assets to a compatible subset.
- The physical track count is bounded by the prepared rig and does not grow with the number of songs or named loops.
- Prepared Asset Lanes in Live are the source of truth for prerecorded clips;
  the editor discovers them instead of creating a duplicate Asset declaration.
- A performance normally runs from one preloaded Ableton Show Set.

## 3. User model

The arrangement has four levels:

### Show

An ordered setlist of approximately ten songs.

Each transition can be:

- Automatic
- Automatic after a specified transition section
- Wait for performer confirmation

### Song

A complete performance plan with:

- Name
- BPM
- Fixed time signature
- Logical Song Sources and their assignments to prepared Source Bank entries
- References to prerecorded clips discovered on prepared Asset Lanes
- Parts
- Song arrangement
- Transition behaviour

Tempo may change at song boundaries. Tempo or meter changes inside a song are deferred to V2.

### Part

A manageable section such as:

- Intro
- Verse 1
- Chorus
- Bridge
- Transition
- Outro

A Part has a duration in bars and contains action blocks on a local bar grid.

The examples above are vocabulary, not a template. Every song defines its own Part catalogue, names, durations, order, and repetitions. One song may use Intro, Verse, Chorus, Bridge, Transition, and Outro variations while the next uses a completely different structure.

### Action

The smallest LEGO block. V1 actions are:

- Record Loop
- Play Loop
- Overdub Loop (Series OD, 2026-09-30: MIDI loops only)
- Stop Loop
- Stop Source Loops
- Monitor Input On
- Monitor Input Off
- Launch Prerecorded Clip
- Trigger One-shot
- Stop Prerecorded Asset
- Set Parameter
- Ramp Parameter
- Device On/Off
- Cue Performer
- Hold at End
- Continue to Next Part

## 4. Editing interface

### 4.1 Song Arranger

The Song Arranger displays equal-sized Part cards rather than a full-width timeline.

Example:

```text
SONG: Northern Lights                         118 BPM

01  INTRO          4 bars    Record Guitar A
02  VERSE 1        8 bars    Play Guitar A · Record Synth A
03  CHORUS         8 bars    Add Synth A · Launch Drums
04  VERSE 2        8 bars    Record Guitar B
05  BRIDGE         4 bars    Monitor Guitar · Hold optional
06  FINAL CHORUS  16 bars    All loops · Automation
07  OUTRO          4 bars    Stop loops · Fade
```

The user can:

- Add, delete, duplicate, rename, and reorder Parts
- Set Part duration
- Repeat a Part
- Open a Part in the Part Editor
- Insert an optional manual hold
- Duplicate a Part as an independent variation, such as Verse 1 and Verse 2

The Song Arranger does not scale card width according to duration.

Arrow keys navigate Part cards, `Enter` and double-click open a Part,
`Delete`/Backspace deletes the selected card after dependency confirmation, and
Command-D duplicates it with new Part/action identities.

### 4.2 Part Editor

The selected Part opens as a short, proportional bar grid.

```text
VERSE 1 · 8 BARS       1   2   3   4   5   6   7   8   End

GUITAR 1                [ RECORD A ------ ][ PLAY A ------- ]
GUITAR 2                                    [ RECORD B -----]
SYNTH                    [ PLAY A --------------------------]
ASSET LANE 1                                [ DRUMS MAIN ---]
  Automation             [ 20% ][ RAMP TO 80% ------------]
CUES                                [ PREPARE GUITAR SOLO ]
```

Properties of each block appear in an inspector:

- Target source, loop, clip, or parameter
- Start bar
- Duration
- Quantization
- End behaviour
- Colour
- Performer cue text
- Optional warning time

Blocks snap to bars in V1.

The Part Editor groups blocks by logical Song Source, used prepared Asset Lane,
cue/click lane, and collapsible automation lanes. Named loop variations are
labels within one Source lane, not permanent sublanes. Bar numerals mark bar
starts: a one-bar block at bar 1 spans the boundaries labelled 1 and 2.

Record regions are exactly 1, 2, or 4 bars. A finite Play region is a positive
whole-number multiple of its named loop's capture length. Every expanded
occurrence, including repeated Parts, must end at or before Song end; missing
or conflicting capture length makes a finite Play invalid rather than implying
a one-bar cycle. **Section end** is a dynamic finite mode that resolves on every
compile to the largest complete-cycle duration ending at the current Part
boundary. **Max** is an authoring convenience that writes the largest concrete
whole-cycle duration currently legal for the whole Song. An open-ended Play
continues until an explicit Stop, including across Part boundaries. Dragging,
edge resizing, Option-drag copy, arrow navigation, Command-D, Delete/Backspace,
Enter, and focus-safe Escape behavior follow the binding interaction contract
in `docs/show-editor-ui-spec.md`.

### 4.3 Full Song Layout

The Full Song Layout is a collapsible, zoomable, horizontally scrollable view
of total song bars, Part boundaries, every repeated occurrence, logical Source
lanes, prepared Asset Lanes, and automation. It renders compiled capture-once
and repeated-playback behavior rather than copying raw Part blocks. Clicking an
occurrence selects its Part; double-clicking opens the owning Part/action.
Editing one occurrence independently is not supported—duplicate the Part to
create a variation.

### 4.4 Validation

Before performance, the editor reports:

- Missing or renamed tracks
- Missing clips or plugins
- A loop played before it has been recorded
- Insufficient compatible Loop Lanes, including the conflicting intervals and required lane type
- Conflicting recordings
- Invalid routing
- Same-Source Record/Play overlap
- A finite Play duration that is not a whole loop cycle
- A missing, moved, or replaced prepared Asset
- Unavailable parameters
- Frozen or unarmable tracks
- A next song that is not ready

A show must pass preflight before entering Performance Mode.

## 5. Loop model

### 5.1 Logical source

A Source represents what the musician plays, such as:

- Guitar
- Synth
- Vocal
- External MIDI instrument

One Source may create multiple named loops:

- Guitar A
- Guitar B
- Synth A
- Synth B
- Synth C

One Song Source is monophonic: only one of its named variations may record or
play at a time. The compiler assigns it one compatible physical Loop Lane.
When material must overlap, the user creates another logical Source, such as
`Guitar 2`; logical Sources may share a prepared Source Bank entry when they use
the same input, instrument, effects, and preset state. The standard rig has
twelve Loop Lanes in total, four audio and eight MIDI, so every MIDI Source can
own a second lane and record a fresh clip over its playing loop.

### 5.2 Loop states

Each live loop can be:

- Empty
- Recording
- Ready
- Queued to play
- Playing
- Queued to stop
- Failed

Live loops start empty at the beginning of a performance.

A MIDI loop can be overdubbed by an OVERDUB block (Series OD, 2026-09-30):
notes go into the loop's own clip through Live's session record while it
plays. Audio loops cannot be overdubbed.

### 5.3 Loop Lanes and clip-slot banks

The prepared Set contains a fixed pool of ordinary Ableton tracks called Loop Lanes. The standard V1 rig has eight, with a fixed audio or MIDI type for each lane.

A song normally omits physical lane identities. The compiler assigns one unused
compatible lane to each logical Source; an advanced diagnostic import may pin a
compatible lane explicitly. A lane can store many named variations in different
Session clip slots, and launching another variation replaces the currently
playing clip on that Source.

Each song uses a deterministic bank of Session rows across the same fixed tracks. Live-capture rows are declared mutable, prerecorded Asset rows are read-only to the Arranger, and each lane has an empty reserved Stop Button row. Song transitions select another row bank; they do not create or duplicate tracks.

The standard prepared pool is twelve Loop Lanes (four audio, eight MIDI) and eight Asset Lanes. The schema can describe a deliberately smaller or larger rig, but Performance Mode never creates tracks or loads plugins.

### 5.4 Recording behaviour

A Record Loop block specifies:

- Source
- Loop name
- Start bar
- Length in bars
- Behaviour when recording finishes: Play or Store

Record starts occur on integer bar boundaries, lengths are 1, 2, or 4 bars, and V1 permits only one active recording interval at a time.

At the scheduled boundary, the engine uses the loop's precompiled lane and mutable slot, arms it, and records a fixed-length Session clip. Ableton’s clip API supports fixed recording length and launch quantization.

A later Play or Stop block can recall the clip multiple times during the song.

A named loop has one declared capture length. Finite Play regions compile to a
Play plus deterministic Stop and must span a whole number of captured cycles.

A Record action runs only on the first occurrence of its Part. Repeating a Part repeats playback, stop, monitoring, asset, cue, and automation actions without recapturing the loop. A later intended capture is a distinct action in an independent Part or Part variation.

An Overdub Loop block (Series OD, the maintainer's rulings of 2026-09-30) names a
Source and a MIDI loop already recorded, starts on a bar and spans a whole
number of the loop's cycles. The loop plays for the block (launched if it is
not already playing; a touching Play either side joins without a relaunch)
and, for exactly those bars, the engine turns Live's session record on with
only the overdubbing lanes armed, so what the player adds lands in the
loop's own clip and sounds from the next cycle. It runs once, on the Part's
first occurrence; later occurrences play the loop for its bars. It cannot
overlap a Record on any Source (a Record of its own loop may end on its
first bar: the take closes and the overdub writes into it from that bar,
measured 2026-10-01), and is a capture passage for the click and the
capture monitor. There
is no undo during the show; Restart Song recovers a bad overdub. Transposed
variants of the loop rebuild after the window.

### 5.5 Capture cue and metronome lifecycle

A Song's capture click has five modes (maintainer, 2026-09-18), computed in one
place, `core/model/click-windows.js`, for the runtime, the editor's lane and
the HUD's Click row: **Lead-in only** (the bar before each contiguous capture
passage, silent through the take), **Lead-in + first record** (the default:
the lead-in and the Song's first passage, then nothing — later takes are
recorded over what already plays), **Lead-in + all records**, **Always** (the
whole Song, count-in included) and **Off**. A CLICK block on the Capture click
lane forces the click on over its bars whatever the mode says, exactly where
it sits — drag it a bar early for a count-in. The HUD must make each lead-in
and capture boundary unambiguous so the performer can get an instrument ready
without watching Live.

The lead-in does not move planned actions: recordings still land on their
compiled absolute bar boundaries.

## 6. Audio and MIDI routing

### 6.1 MIDI/VST/AU source

Recommended structure:

```text
MIDI Input/Thru ─────────────────────────────┐
Assigned MIDI Loop Lane 1 ──────────────────┼── Prepared Source Bank
Assigned MIDI Loop Lane 2, when overlap ────┘   instrument/preset ── Song Bus
```

The live controller input and all active MIDI loops can play the same prepared instrument simultaneously. Every required plugin/preset state is loaded into the show-wide Source Bank before Performance Mode; song transitions select and route prepared entries rather than loading plugins or recalling presets.

The instrument must already be present before setup applies the Source's audio
route to Song Bus. An empty MIDI track exposes MIDI destinations rather than an
audio-bus destination, so Source Bank preparation precedes final peer routing.

MIDI is retained as MIDI. Note editing is not part of the performance workflow.

Rendering a MIDI loop to audio is unnecessary in V1. If two songs or passages require independently preserved instrument states, they use distinct prepared Source Bank entries.

### 6.2 Live audio source

Recommended structure:

```text
DAI Input/Thru ──────────────────────────────┐
Assigned Audio Loop Lane 1 ─────────────────┼── Prepared Source Bank
Assigned Audio Loop Lane 2, when overlap ───┘   FX/Mix state ── Song Bus
```

Live input and recorded loops pass through the source’s normal processing before reaching the audience.

Changing a prepared Source Bank entry's effects can therefore change existing loops routed through it. Printing effects separately into each loop is outside V1. Unused Source Bank entries stay loaded but idle so transitions do not depend on unreliable plugin preset recall.

### 6.3 Monitoring

`Monitor On/Off` is a logical live-input action implemented by Source input
routing. Active Source Bank tracks and the shared Song Bus remain Monitor In so
recorded Loop/Asset playback can always cross the processing path. Loop and
Asset Lanes remain Monitor Off so their Session clips can play. `Monitor On`
selects the Source's prepared physical capture route; `Monitor Off` selects
`No Input`. Every change reads back both the selected route and Monitor In.

Live's Auto mode is deliberately not used for this path. The U1 Live 12.4.5
probe measured silence through an unarmed Auto Source and audible output only
after arming it, so Auto would couple loop playback to recording arm state.
Source Monitor Off also silenced upstream Track In. With the selected Monitor
In plus input-route gate, audio and MIDI both became silent at No Input while
their populated Loop clips continued through Source, Song Bus, and a Main-path
Resampling witness. No dedicated Thru tracks are required.

The Source Bank's `captureInputRouting` and optional
`captureInputSubRouting` are prepared show-wide metadata. Legacy Source
`inputRouting` fields normalize into those explicit fields. Idle and unused
Sources settle muted at No Input; song preparation copies the capture route to
each assigned Loop Lane and opens only the active Source path. Logical Sources
sharing one Source Bank aggregate Monitor requests with any-on semantics.

A `Monitor On` action may be open-ended or finite. A finite interval is
half-open `[start, end)`, may continue into a downstream Part, and must end at
or before Song end. Its synthetic `Monitor Off` is applied before an explicit
action at the same endpoint. After expanding Part repeats, another planned
Monitor On or Monitor Off for the same Source may not fall inside the interval;
overlapping repeated occurrences of the same authored action are invalid.
Automatic capture monitoring remains a separate overlay: the effective state
is planned monitoring OR the capture overlay, and closing the overlay restores
the then-current planned state.

Source Bank tracks are never armed in this routing model. Live's `Auto` monitor
mode remains available to users generally, but it is not equivalent to the
Arranger's Monitor action: Auto admits Track In only while armed, whereas the
Arranger must keep recorded-loop playback audible independently of recording
arm state.

Example:

1. Record and loop Guitar A.
2. Record and loop Synth A.
3. Turn Guitar Input monitoring on.
4. Play a live guitar solo over both loops without recording it.

## 7. Prerecorded material

Prerecorded material is distinct from live-captured loops.

Assets can include:

- Drum loops
- Backing clips
- Stems
- Samples
- Drum Rack sounds
- One-shots

An asset can be:

- Placed in a Part as a scheduled Launch block
- Assigned to a Push pad for manual triggering
- Both scheduled and manually available

Planned asset launches occur on bar boundaries. Manual assets have configurable quantization; short one-shots may use beat quantization, while loops normally use one-bar quantization.

All scheduled Assets are loaded into their prepared Asset Lanes before
Performance Mode. The user drags clips into Live; the editor discovers each
managed lane/slot, clip name, and file identity where readable. Stable identity
is prepared Asset Lane plus Session slot, not clip name. Renames retain identity;
moves and replacements require explicit reconciliation. Clear Recorded Loops
never moves or deletes an Asset clip.

The standard Rig manages eight content slots on each of eight Asset Lanes and
reserves a ninth empty Stop Button row on each. Clips outside that bounded
window are unmanaged. Sequential Assets may share a lane; overlapping Assets
require separate lanes. A finite Asset region compiles to Launch plus Stop.
Discovery refresh occurs only while Idle. Live 12.4.5 did not establish the
standard 64-slot continuous observer set within its bounded request deadline,
so V1 selects explicit authenticated Refresh backed by a bounded idle scan.
Asset editing is prohibited in Performance Mode; the next idle Refresh and
Preflight detect changes. The standard scan measured 223.570 ms in the focused
proof and 255.240 ms in the exact gate. An Asset required at song bar 1 is
queued during count-in so it begins exactly at bar 1.

Preflight locks the refreshed catalogue generation for Performance Mode. A
label-only rename retains the lane/slot identity. A moved clip or readable
media-identity replacement fails preflight until the user explicitly remaps the
song reference. Clear Recorded Loops deletes only declared mutable Loop capture
slots and never a prepared Asset.

The Live API also passed controlled absolute-path audio import with independent
clip-name and `file_path` read-back. It remains a tested adapter capability, not
the V1 authoring workflow: users still prepare Assets by dragging them into
Live, and the editor never allocates or moves those clips behind the scenes.

Manual triggers do not advance or alter the song plan.

## 8. Automation

V1 supports rudimentary performance automation:

- Track volume, pan, mute, and sends
- Rack Macros
- Automatable VST/AU parameters
- Device on/off
- Immediate value changes
- Linear ramps over a specified number of bars

Rack Macros are the preferred automation targets because they are easier to identify reliably than arbitrary plugin parameters.

Automation is transport-synchronized but is not intended to be sample-accurate.

Push encoders provide immediate manual effects control. If the performer manually changes a scheduled parameter, the manual value remains until the next explicit automation block for that parameter.

## 9. Runtime behaviour

### 9.1 Performance states

The engine has these states:

- Idle
- Preflight
- Ready
- Count-in
- Running
- Holding
- Transitioning
- Complete
- Panic

### 9.2 Advance warning

Important events generate a two-bar warning by default.

Example:

```text
RECORD GUITAR A
IN 2 BARS
```

Warning time is configurable per action.

### 9.3 Hold

Hold finishes the current Part and maintains its final state:

- Active loops continue
- Monitoring remains unchanged
- Automation ramps complete
- Recording and one-shot actions are not repeated

Continue starts the next Part on the next bar boundary.

### 9.4 Skip

Skip moves to the next Part on a bar boundary.

The engine compiles each Part boundary into a desired playback state. When skipping, it reconciles active loops, monitoring, and parameters with the destination state.

If the destination requires a live loop that was never recorded, the HUD displays a prominent missing-loop warning.

### 9.5 Recovery controls

Required controls:

- Hold
- Continue
- Skip Part
- Cancel Current Recording
- Re-record Most Recent Loop
- Panic

Re-record uses a reserved temporary Session slot on the Source's assigned Loop
Lane. At the quantized capture boundary that Source becomes silent, while the
prior clip remains stored for rollback. Cancel or failed capture deletes the
temporary take and relaunches the prior clip. Success deletes the prior clip,
promotes the replacement slot to the loop binding, and makes the vacated slot
the next temporary slot. It never borrows another Source's lane or creates a
track during performance.

Panic:

- Cancels pending scheduled actions
- Stops device-controlled loops and assets
- Disarms active recording lanes
- Stops automation ramps
- Leaves Ableton running
- Does not unexpectedly change physical input monitoring

## 10. Performance HUD

The laptop HUD is the authoritative display and supports resizable and full-screen modes.

Example:

```text
SONG 3 OF 10 · NORTHERN LIGHTS · 118 BPM

VERSE 1                         BAR 6 / 8

             RECORD GUITAR B
                  IN 2 BARS

NOW                              NEXT
Guitar A   PLAYING               Guitar B   RECORD 4 BARS
Synth A    PLAYING               Drums      LAUNCH
Guitar In  OFF                   Guitar In  MONITOR ON

NEXT PART: CHORUS · 8 BARS

[START] [PAUSE/RESUME] [RESET] [PREVIOUS SONG] [NEXT SONG]
[HOLD] [CONTINUE] [SKIP] [CANCEL REC] [RE-RECORD] [PANIC]
```

Colour conventions:

- Red: recording or imminent recording
- Green: playing
- Amber: queued or warning
- Blue: monitored live input
- Grey: stopped or unavailable
- Magenta: manual override
- Flashing red: error or compatible-lane exhaustion

### Push display

The browser HUD is the authoritative performance display. The selected V1 Push
path is Live's standard named device bank through `live.banks`; it exposes the
Arranger controls and parameter values without claiming Push's MIDI ports or
USB display. Earlier hardware-verified Push research is retained as protocol and
interaction evidence, not copied into the in-Live runtime.

The editor and HUD keep the performer-first transport in a fixed order: Start,
Pause/Resume, Reset, Previous Song, and Next Song. Start automatically runs a
missing or stale preflight, stops Live, returns song time to zero with read-back,
and starts the selected Song. Pause stops at the current playhead without
discarding the scheduler; Resume continues from that playhead. Performer Reset
is the global fresh-start operation: it stops if necessary, clears every
declared mutable Loop capture slot, prepares the Show, selects the first Song,
returns to zero, and waits for Start. Previous/Next stop any current Song,
select the adjacent Song, return to zero, and wait for Start. The editor's
separately labelled Clear Recorded Loops / Reset Song action remains an Idle
maintenance operation rather than a second performer Reset meaning; it never
deletes prepared Assets or arbitrary user clips. Invalid state or
setlist-boundary requests keep the current state and explain the available next
action in performer language.

A custom Push cue screen remains an optional later adapter. It may be attempted
only after a separate gate proves that a Remote Script can cooperate with
Live's own Push integration without stealing ports, displacing a configured
surface, editing Preferences, or degrading reconnect behavior. The core engine
must never depend on that optional path.

The core engine must not depend on Push-specific code. Launchpad, Launch Control, Launchkey, and other controllers remain usable through MIDI-mappable controls.

## 11. Push control concept

The standard V1 device exposes two named Push banks. **Transport**, shown first,
contains Start, Pause/Resume, Reset, Previous Song, Next Song, and Panic.
**Performance** contains Hold, Continue, Skip, Cancel, Re-record, and Panic.
All eleven distinct actions are Trigger-mode momentary button parameters,
presented by the device as buttons and assigned explicitly to `live.banks`
button slots. Param 1 and Param 2 remain the two encoder targets in both banks
and bind to the first two parameter aliases in the current plan. The same
endpoints remain available to Live's MIDI Map for Launchpad, Launch Control,
Launchkey, and other controllers.

Push 2's normal device overview may initially show only Param 1 and Param 2.
Press the display button directly above the Arranger device name to enter that
device's named banks; the momentary action slots then appear as controls.
This access step is part of G3's focused rendering recheck and does not reopen
the retired Push protocol sweep.

Manual clips and one-shots can be MIDI-mapped through Live. A dedicated custom
pad layout or cue display is outside the selected V1 baseline and remains
contingent on the cooperative-adapter proof described above.

## 12. Setlist and song transitions

### 12.1 Show Set

A performance uses one Ableton Show Set containing a prepared Rig Profile: fixed typed Loop and Asset Lanes, a show-wide Source Bank with all required plugin/preset states already loaded, one shared Song Bus, the controller, and optional ARR-Print. The prepared template keeps Asset and Source tracks near the controller and places the fixed Loop tracks last, because performers inspect preparation tracks more often than physical capture lanes.

Songs may have completely different Part structures and may select any compatible subset of this rig. Unused Source Bank entries remain loaded but idle. The physical track count is fixed before performance and does not grow when a song is selected.

The controller caches:

- The compiled current-song plan
- The compiled next-song plan
- Resolved track, clip, and parameter references
- Preflight status for both songs

The next song’s slot bank, lane routes, and prepared Source Bank entries are cached early enough to avoid transition-time scans and plugin wake-up delays.

### 12.2 Transition modes

Each song can end with:

- Automatic transition
- Automatic transition after an Outro/Transition Part
- Wait for Continue

At the boundary, the engine can:

1. Stop or fade the outgoing song.
2. Apply the next song’s BPM.
3. Stop the fixed Loop and Asset Lanes and select the next song's clip-slot bank.
4. Route lanes to already loaded Source Bank entries, idle unused entries, and establish monitoring state.
5. Queue bar-1 Assets and begin count-in or the first Part.

Cross-tempo overlapping loops are not required in V1. Reverb or delay tails may continue if routing permits.

V1 officially supports song tempos up to 180 BPM; command scheduling and the
release hardening gate are engineered and stress-tested to that ceiling. The
Rig capacity assessment reports an advisory for any song above 180 BPM, and a
lane-density advisory above 160 BPM when a song captures three or more
simultaneous Loop lanes, because command delivery pressure scales with events
per second (tempo compresses bar boundaries while each capture lane multiplies
the per-boundary work). This is a recorded V1 scope decision, not a hard
compile error.

### 12.3 Practical show size

The target is approximately ten songs, each with two or three live Sources.

The standard rig has twelve Loop Lanes, eight Asset Lanes, and twelve prepared Source Bank entries (four audio, eight MIDI), for at most 35 Arranger-managed tracks including Control, shared Song Bus, and optional ARR-Print. A show may declare a larger fixed Source Bank when it genuinely needs more distinct plugin/preset states, but its size is decided and profiled before performance. Loop and track count never multiply by song count.

If the fixed Source Bank makes one Show Set too heavy, the setlist can be divided into multiple prepared Show Sets with a planned manual loading break. V1 will not attempt automatic loading of separate `.als` files during continuous performance and will not fall back to hundreds of song-scoped tracks.

## 13. Whole-song print

An optional `ARR-Print` audio track is configured with Ableton’s Resampling
input. If the prepared Rig omits this track, printing is disabled and the
runtime does not create it dynamically.

When enabled, the engine:

1. Starts a new recording slot at song start.
2. Records the complete Main output in real time.
3. Stops at song completion.
4. Names the resulting clip with song and take information.

This provides a stereo capture of the performance rather than an offline export. The recording is stored in Ableton’s Recorded Samples location and can be preserved by saving the Set or Project.

Per-loop exporting is not required in V1.

## 14. Storage and track identity

Plans are stored with the Max for Live device and can also be exported as
human-readable JSON backups. A blank device initializes and persists a complete
starter plan, so JSON is never required to begin a Show.

Prepared Asset references store stable Rig lane/slot identity, a friendly clip
label, and optional readable file identity. Physical Loop Lane assignments are
derived and normally omitted from user-authored plans.

A plan stores logical aliases, such as `Guitar Input` or `Synth Host`, rather than relying solely on Live object IDs, because those IDs are not stable between Set loads.

Track binding uses:

- Logical alias
- Expected track name
- Previous track index
- Expected track type
- Optional group name

Preflight rescans and repairs bindings when tracks have been reordered or renamed. Mapped names must be unique within the Rig Profile.

## 15. Technical architecture

### Central controller device

A Max for Live device on a dedicated global control track provides:

- Plan storage
- Plan compilation
- Transport-aware scheduler
- Live API access
- Editor window
- Laptop HUD
- MIDI mapping endpoints
- Push adapter interface
- Error and recovery management

### Live integration

The implementation uses Max for Live and the Live Object Model to:

- Observe transport and song position
- Set tempo
- Arm tracks
- Fire and stop clip slots
- Record fixed-length clips
- Control track activators and routing
- Read clip recording/playback state
- Control mixer and device parameters
- Trigger prerecorded clips
- Create or verify fixed Rig Profile tracks only while Idle

Performance Mode and song transitions never create tracks, load plugins, or recall plugin presets.

Max for Live is the persistent runtime. The Ableton Extensions SDK is not required and should not delay development.

### Scheduling

Plans are compiled before playback into:

- Bar-boundary events
- Recording reservations
- Compatible Loop Lane and per-song bank-slot assignments
- Parameter ramps
- Performer cues
- Desired state snapshots at Part boundaries

The runtime follows Live’s transport rather than relying on unsynchronized wall-clock timers.

### Existing Ableton control work

The sibling `ableton` repository contains prior Live control plumbing and measured automation research. Before building the controller bridge, the implementation must inventory that work and reuse proven components or findings where they fit, including Live-version capability checks, Remote Script integration, parameter discovery, stable parameter identity, and positive-control probe techniques.

This is a reuse input rather than a runtime dependency by default. Any reusable plumbing should be brought behind the arranger’s Live-adapter interface so the plan compiler, scheduler, editor, and performance state machine remain independently testable. The initial technical proof must record what was reused, adapted, or rejected and why.

## 16. V1 exclusions

V1 does not include:

- Overdubbing of audio loops (MIDI loops overdub since Series OD, 2026-09-30)
- MIDI note editing
- Intra-song tempo ramps or meter changes
- Automatic continuous loading of separate Live Sets
- Sample-accurate arbitrary automation
- Per-loop printing of changing effects
- Automatic correction of a badly played take
- Seamless cross-tempo overlap between songs
- A custom Max audio-buffer looping engine

## 17. Implementation sequence

Milestones M0–M15, fixed-pool R0–R7, and show-editor U0–U8 are accepted
history. U9 human acceptance was not completed. The 2026-08-29 repository review
froze release progression and superseded unfinished U9 with C0, the C0A
development-loader qualification gate, and C1–C11 in
the maintainer's private notes ("2026-08-29-release-correctness-remediation"): reconcile
the review inventory; correct persistence, read-back, scheduling, timing,
runtime concurrency, model identity, and HUD/harness contracts; remove and
consolidate superseded paths; rebuild and replay the full automated candidate;
then repeat post-remediation G3/G4 human acceptance.

## 18. V1 acceptance criteria

V1 is complete when the performer can:

1. Build songs with completely independent Part catalogues and arrangements
   without editing or importing JSON.
2. Edit each Part using bar-aligned logical Source/Asset/action blocks and
   inspect every expanded occurrence in Full Song Layout.
3. Use a prepared show-wide Source Bank without loading plugins or recalling presets during a transition.
4. Record and independently control multiple live audio and MIDI loops across the standard eight compatible Loop Lanes.
5. Continue monitoring and playing a Source over its existing loops.
6. Discover prepared Live Asset clips by stable lane/slot identity, then
   schedule, stop, and manually trigger them without risking user clips.
7. Apply simple parameter changes and ramps.
8. Receive clear two-bar advance cues.
9. Use Start, Pause/Resume, Reset, Previous Song, and Next Song through the HUD,
   editor, and first standard Push device bank with identical state semantics.
10. Access Hold, Continue, Skip, Cancel, Re-record, and Panic through stable
    MIDI-mappable endpoints and the second standard Push device bank, with the
    accepted physical display scope recorded at G3.
11. Move automatically between songs with optional manual waits.
12. Run without watching Ableton’s Arrangement View.
12. Optionally record a stereo print of each complete song.

## 19. Technical feasibility basis

Max for Live can control the current Set through the Live Object Model. Fixed-length clip recording and quantized firing are supported by [`ClipSlot.fire`](https://docs.cycling74.com/apiref/lom/clipslot/). Track arming, clip stopping, routing, folding, muting, and clip duplication are exposed through the [Track API](https://docs.cycling74.com/apiref/lom/track/). Tempo, time signature, transport, and track creation are exposed through the [Song API](https://docs.cycling74.com/apiref/lom/song/). Mixer and plugin automation can target exposed [Device Parameters](https://docs.cycling74.com/apiref/lom/deviceparameter/).

Ableton documents both internal track routing and Main-output resampling in its [Routing and I/O manual](https://www.ableton.com/en/manual/routing-and-i-o/).

The main technical risks are reliable Source Bank preparation and routing, plugin/preset persistence in the prepared Set, direct-versus-Thru monitoring behavior, bounded startup time with the actual plugin bank, and safe controller integration. The completion plan tests the logic and fixed stock rig before adapting the polished editor, then records real-plugin startup and rehearsal results at G4.
