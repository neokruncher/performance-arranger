# Show Editor UI specification

Status: **Accepted V1 editor contract.** `docs/design-note.md` remains the
primary product specification; this document supplies its binding interaction
and presentation detail. Implementation authority and sequence are in
the maintainer's private notes ("2026-08-26-show-editor-completion").

## 1. Purpose

Complete the Show Editor so a musician can author a song without editing JSON or
reasoning about Ableton's physical Loop and Asset tracks.

The interface has three complementary levels:

1. **Song Arranger:** compact, equal-sized Part cards for arranging reusable
   sections.
2. **Part Editor:** an always-open proportional local timeline for editing the
   selected Part without a page-height jump.
3. **Full Song Layout:** an expanded logical overview of every Part occurrence,
   repeat, Source, Asset, and total song bar.

The production device exposes **Open Editor** on its Live device panel. A blank
device creates a persisted starter Show automatically: the standard fixed Rig,
one editable Song, and one four-bar Part. The editor also offers **New Show** to
replace the current document with that starter after confirmation. JSON import
and export are advanced backup/interchange tools, not a prerequisite for normal
authoring.

In the page flow, the Song Arranger comes first, followed by the always-open
Part Editor and derived Full Song Layout. The compact Source/Asset preparation
banks are last because they are checked occasionally, not used for ordinary
Part editing.

The sticky header exposes the primary performer transport in fixed order:
Start, Pause/Resume, Reset, Previous Song, and Next Song. Start establishes the
performer HUD connection before playback, shows preparation progress there, and
starts the selected Song at bar 1. Pause preserves the current playhead and
Resume continues there. Performer Reset is the destructive global fresh-start
operation: it stops if necessary, clears every declared mutable Loop capture
slot, prepares, selects Song 1, returns to bar 1, and waits for Start.
Previous/Next stop, select the adjacent Song, return to bar 1, and wait for
Start. The separately labelled Clear Recorded Loops / Reset Song editor action
remains an Idle maintenance operation; it is not a second performer Reset
meaning and never deletes prepared Assets or arbitrary user clips.

The physical Rig remains fixed and bounded. The normal song-authoring workflow
uses musical Sources, named loops, and prerecorded Assets. Physical Loop Lane
IDs and capture slots remain hidden unless the user opens an advanced Rig view.
Prepared Asset Lanes are intentionally mirrored in the editor because they are
the Live-first surface into which the user loads prerecorded clips.

## 2. Vocabulary and identity

### 2.1 Prepared Source Bank entry

Naming (2026-12-11): the editor shows the Source Bank as **Inputs**, one
line per entry (Input, Name, Sound in Live, From, Channel, Status), the
Asset Bank as **Prerecorded Clips** ("Clip" on lanes and blocks; "asset" stays
the name in the plan and code), and a Song Source's picker for it is labelled
**Input**. "Source Bank" stays the name in the plan (`rig.sourceBank`), the
code and this spec.

A Source Bank entry is a prepared Ableton track whose input, instrument or
effect state is already loaded. It has:

- A stable Rig identity, such as `MIDI Source 1` or `Audio Source 1`.
- A user-facing prepared-sound label, such as `Warm Operator Bass` or
  `Scarlett Guitar + Echo`.
- A fixed media type: audio or MIDI.

The friendly label appears everywhere the entry is selected, while the stable
identity remains visible as secondary text:

```text
Warm Operator Bass — MIDI Source 1
Scarlett Guitar + Echo — Audio Source 1
```

Editing the friendly label describes prepared state already saved in Live. It
does not load a plugin, recall a preset, or rename a logical Song Source.

### 2.2 Song Source

A Song Source is a logical musical lane such as `Bass`, `Guitar 1`, `Guitar 2`,
or `Synth`. Selecting a prepared Source in Add Action lazily creates it with:

- A unique user-facing name within the song.
- Audio or MIDI type.
- A compatible prepared Source Bank entry.

The prepared Source Bank label supplies the default Song Source name, but the
name remains editable. More than one Song Source may reference the same prepared
Source Bank entry. For example, `Guitar 1` and `Guitar 2` may share `Scarlett
Guitar + Echo` when they need overlapping logical parts with identical input and
processing. Separate bank entries are required only when independently preserved
plugin, preset, effect, or routing state is needed.

Live-input monitoring is physically shared by Song Sources that reference one
bank entry. Their logical Monitor states aggregate with any-on semantics: the
prepared input remains enabled while any mapped Song Source requests it.

### 2.3 Named loop

A named loop is a recorded variation owned by one Song Source, such as `Bass A`,
`Bass B`, `Verse Bass`, or `Bass Fill`.

Named loops do not appear as permanent top-level lanes. Their names appear on
Record and Play blocks within their Source lane. Adding the first Record block
for a new loop creates its logical loop declaration. A later Record block may
select an existing loop only when explicit re-record behaviour is requested.

One Song Source is monophonic in V1: only one of its named loops may be
recording or playing at a time. Variations alternate on the same Source lane.
When musical material must overlap, the user creates another Song Source, such
as `Guitar 2`.

Re-record uses a temporary Session slot on the same assigned Loop Lane. The
prior clip remains stored for Cancel/failure rollback, but that Source is silent
while the replacement is captured. A successful capture promotes the temporary
slot and makes the vacated old slot the next temporary slot.

Only one Record interval may be active across the entire song at a time.

### 2.4 Prerecorded Asset

An Asset is material loaded before performance, such as a drum loop, backing
clip, stem, sample, or one-shot. The user creates it by dragging a clip into one
of the prepared Asset Lanes in Live. The editor discovers the occupied slot and
uses its clip name as the friendly Asset label.

An Asset's stable prepared identity is its Asset Lane plus Session slot. Clip
name and independently readable file identity are metadata. Renaming a clip
updates its label without breaking scheduled references. Moving a referenced
clip creates a missing old target and a newly discovered target; the editor
offers an explicit remap rather than silently changing the song.

Clear Recorded Loops never deletes Asset clips.

## 3. Prepared Rig and assignments

The bottom Rig section manages show-wide prepared capacity and compact
song-specific logical references. It is a preparation/status surface, not a
prerequisite authoring form.

The Source Bank and Asset Bank are stacked vertically at full width. Each bank
uses four cards per row on an ordinary desktop so preparation fields remain
readable.

### 3.1 Source Bank (shown as "Inputs")

- Display every fixed prepared Source Bank entry.
- Let the user describe the saved sound/input/effect state.
- Update all Source Bank selectors immediately after the friendly label changes.
- Always retain the stable Rig identity as secondary text.
- Do not offer plugin loading or preset recall from the browser editor in V1.
- Lay out the standard eight entries as two rows of four.
- While idle, automatically re-read exact track identity, type, input route,
  input availability, and MIDI instrument readiness. Persist a deliberate
  active Live input change; report missing or stale preparation without silent
  repair.

### 3.2 Song Sources

The compact four-column section provides rename, duplicate, and dependency-safe
delete operations for logical references already created by actions. There is
no prerequisite `Add Source` or `Use in Song` step. Add Action first selects a
target type, then shows only the prepared Audio Sources, MIDI Sources,
discovered Assets, explicit Song Source overrides, or Control targets in that
category. The normal editor never asks the user to select a physical Loop Lane.

The compiler/editor assigns one compatible physical Loop Lane to each active
Song Source and reports remaining capacity. Advanced assignment details may
display or pin the resolved lane, but are not part of normal authoring.

Deleting a Source is blocked while actions reference it, unless the user
explicitly confirms deletion of the Source and all referencing actions.

### 3.3 Assets

The Assets section mirrors the fixed prepared Asset Lanes and their occupied
Session slots. There is no separate `Add Asset` declaration and no hidden Asset
Lane allocator.

The standard Rig manages content slots 1–8 on each of eight Asset Lanes and
reserves slot 9 as that lane's empty Stop Button. Clips outside this bounded
window are shown as unmanaged and cannot be scheduled by V1.

Normal preparation is:

1. Drag a prerecorded clip into an Asset Lane in Live.
2. Let the editor discover its lane, slot, name, and file identity where
   available.
3. Select the discovered clip when adding an Asset action in a Part.

**The Asset browser (AB, maintainer, 2026-09-23).** The palette's rows are LOOPS,
AUTOMATION, ASSETS. The ASSETS group holds one chip per Asset the current Song
uses, plus one **Browse N** chip. Every other discovered Asset is picked in the
browser: a list that drops down under the Assets chips inside the palette and
stays open while rows are dragged out to the lanes. While it is open the Asset
Lanes with discovered Assets show dim at the bottom of the grid, so every row
has somewhere to land; a lane whose Live track has no clip in a slot has no
row and a dimmed tab, since it has nothing to drop. The list has a tab strip
of the rig's Asset lanes by number, **All** first and by default, a search
field that filters within the active tab, and one row per Asset (name, lane
number on All, a tick when the Song holds it); a run of look-alike names shows
its shared leading words dimmed, never hidden, and a long name wraps to two
lines. A row is a chip: drag it to its lane (the palette's own drag: the lane
takes it, the ghost snaps in), or click it to arm it and click the lane, or
Enter. An empty cell on an Asset Lane row opens the list on that lane's tab
and a pick lands at that bar; an Asset from another lane lands on its own lane
at the same bar. Escape, ×, the Browse chip and the Set-playing lock close it.
A Song's Asset lives as long as a block uses it: deleting the last block takes
the Asset, its lane row and its chip away (undo restores them). Dragging a
chip the Song already holds works as before.

The Asset Bank uses four columns; Song Assets use a separate compact four-column
reference section. The editor scans Asset Lanes when it opens, when Live
reconnects, regains focus, the banks become visible, Live returns to Idle, and
before Preflight, plus a bounded 60-second idle refresh. **Refresh Banks** is a
manual fallback. A slot shows a clear Ready, Missing, Changed, or Unreferenced
state where applicable. The bounded scan covers only the 64 managed slots and
never runs during performance.

The editor never deletes or moves an Asset clip. Those operations happen in
Live. Removing or moving a referenced clip marks the plan's preparation stale.
Play automatically reruns preparation, but still refuses the Show until the
user restores or explicitly remaps the reference.

## 4. Song Arranger

The existing equal-sized Part cards remain the primary structural editor.

Each card shows:

- Part name.
- Local duration in bars.
- Repeat count.
- Manual hold state.
- A short action summary.

The user can add, rename, duplicate, delete, and reorder Parts. A duplicated
Part is an independent variation with new Part and action identities.

Interaction:

- Single click selects a Part card.
- Single click, double-click, or `Enter` selects it in the always-open Part
  Editor.
- Arrow keys move selection between cards.
- `Delete`/macOS `Backspace` deletes the selected card after confirmation.
- `Command-D` duplicates it.

## 5. Full Song Layout

Add a separate, collapsible **Full Song Layout** section. It does not replace the
compact Part cards or the local Part Editor.

### 5.1 Expansion and length

The layout expands the arrangement into absolute song time:

- Every Part occurrence is shown in order.
- Every repeat is expanded as its own occurrence.
- Part boundaries, names, occurrence numbers, and absolute bar ranges are shown.
- The total finite song length in bars is always visible.
- A manual hold is shown as an indefinite boundary after the song's known
  minimum length rather than pretending it has a fixed duration.

Long songs use fit-to-width, horizontal scrolling, and zoom. This view must not
force the Part cards themselves to scale by duration.

### 5.2 Logical lanes

The layout contains musical lanes plus the deliberately visible prepared Asset
Lanes:

1. Performer cues.
2. Derived capture-click passages on an independent row so simultaneous cues
   never cover the click window.
3. One lane for each used prepared Asset Lane, with blocks labelled by clip
   name.
4. One lane for each Song Source, then two thin strips: its Monitor strip
   (coloured where monitoring is on) and its automation strip (coloured across
   each automation block). The blocks on them are the Part editor's to show; a
   double-click on a strip opens that bar's Part (S3e walk, maintainer, 2026-09-10).
5. The Master strip (Song Bus and Main automation), coloured the same way.

Series 3 (S3e, 2026-09-10): the lanes are the Part editor's and read as it
labels them, and each block is drawn in the Part editor's words
(`REC Take A · 2`). A block's end is its stop, so no stop is drawn; blocks of
the same thing that touch across a Part boundary or a repeat are drawn as one
run; a hold is the ∞ at its Part's end. It never exposes `Audio Loop 1`,
Session-row numbers, or voice tracks in the normal view.

Repeated Parts display their actual compiled behaviour. A capture that runs only
on the first Part occurrence is shown as a Record block only on that occurrence;
later occurrences show the resulting replay/control behaviour and are marked as
derived repeats.

### 5.3 Navigation and editing authority

The Full Song Layout is initially a derived overview and navigation surface, not
a second independent action editor:

- Clicking a Part occurrence selects its source Part card.
- Clicking a Part occurrence or double-clicking an action selects the owning
  Part in the always-open Part Editor and selects the action.
- Editing a reusable Part continues to change every occurrence of that Part.
- The view refreshes immediately after any Part or action edit.

Keeping one editing authority avoids the ambiguity of changing only one visual
occurrence of a repeated Part. Per-occurrence variations are authored by
duplicating the Part.

## 6. Part Editor

The Part Editor displays only the selected Part's local bars. It uses one primary
lane per logical Song Source, the used prepared Asset Lanes, separate Performer
Cue and Capture Click rows, and expandable automation lanes.

Example:

```text
              1             2             3             4
DRUMS         [Play Drums --------------------------------]
BASS          [Record Bass A][Play Bass A ----------------]
GUITAR 1                    [Record Guitar A][Play Guitar A]
  Automation  [Volume set]                [Ramp ----------]
CUES          [Prepare Bass]
```

Named loop variations appear as labels on blocks in the single Source lane:

```text
BASS  [Record Bass A][Play Bass A ----][Record Bass B][Play Bass B ----]
```

The editor does not create permanent `Bass A` and `Bass B` sublanes. Because a
Source is monophonic, its Record and Play intervals cannot overlap. Validation
identifies both conflicting blocks if they do.

The left edge may show a compact carry-in state for loops, monitoring, and
Assets already active when the Part begins. An interval that continues past the
Part boundary ends with a continuation arrow rather than a false local Stop.

### 6.1 Adding actions

Superseded by Series 3 (the maintainer's private notes ("2026-09-10-drag-editor-design"),
S3d, 2026-09-10): the Category → Lane → Type composer is retired. A palette
above the lanes holds one row per column (REC · PLAY · MONITOR · ASSETS · CUES
· AUTOMATION). A chip is dragged onto a lane that takes it (Source lanes take
REC and PLAY; MONITOR its Monitor lane and automation its rows, §7; an Asset
lane its own Asset; the cue lane its cues) and
snaps to the bar under the pointer; `Part end` resolves to a number. While a
chip is in flight, every Source Bank entry and Asset lane the Song does not use
yet shows as a dim lane, so a first REC creates its Song Source. A REC creates
a loop named `<Source> <letter>`; a PLAY takes the loop played, else recorded,
before it, else the Source's first loop, and changes it from its ▾. Every
block moves, resizes from either edge and Option-copies; every drop is one
command and one undo step, and a refused drop springs back with the reason.
By keyboard: arrows choose a chip, Enter picks it up, arrows choose lane and
bar, Enter drops, Escape cancels; on a block, Left/Right move it a bar, Shift
resizes the end, Alt+Shift the start, Enter opens its ▾, Delete removes it,
Cmd-D duplicates it one bar later.

### 6.2 Loop-cycle quantization

Record lengths remain exactly 1, 2, or 4 bars.

A finite Play region is always a whole number of that loop's recorded cycles:

- A 1-bar loop may play for 1, 2, 3, 4, ... bars.
- A 2-bar loop may play for 2, 4, 6, 8, ... bars.
- A 4-bar loop may play for 4, 8, 12, ... bars.

Every expanded occurrence, including repeated Parts, must end at or before Song
end. Dragging or keyboard resizing snaps by one full loop cycle. The Inspector
displays both cycle count and resulting bar duration; it has no partial-cycle
override. If no full cycle fits, the finite placement is refused without
changing the plan.

A named loop has one declared capture length. A materially different-length
variation uses another loop name.

### 6.3 Monitor intervals

`Monitor On` offers **Open until Off** or a finite bar length. A finite interval
is half-open `[start, end)`, may continue into a downstream Part, and must end at
or before Song end. Its derived Off occurs before an explicit action at the same
endpoint. After expanding Part repeats, another planned Monitor On or Monitor
Off for the same Source may not fall inside the interval; overlapping repeated
occurrences of the same authored action are invalid.

### 6.4 Ruler and block geometry

Bar numerals mark **bar-start boundaries**, not cell centres. A one-bar block
starting at bar 1 visibly spans the boundary marked `1` to the boundary marked
`2`. The final edge is labelled `End` or the next bar-start number.

This resolves the ambiguity in the current 13-bar screenshot, where the block
geometry is correct but the centred `1` label makes the Record block appear
offset from its bar.

All block moves snap to integer bar starts. Record and Play resizing additionally
obey their duration rules.

### 6.5 Selection, keyboard, and drag behaviour

When focus is on the timeline rather than a form field:

- Left/Right selects the previous/next event in time.
- Up/Down selects the nearest event in the previous/next logical lane.
- `Enter` opens the selected event in the Inspector.
- `Delete`/macOS `Backspace` deletes the selected event.
- `Command-D` duplicates the selected event.
- `Escape` clears action selection; the Part Editor itself remains open.

When a text input, number input, or selector has focus, normal editing keys take
precedence and Delete must not remove a plan object.

Pointer behaviour:

- Drag moves an action horizontally within its current logical lane.
- Option-drag copies an action with a new identity.
- Dragging a resizable edge changes duration.
- All drag previews show the proposed bar, duration, and validation state.
- Invalid drops return the block to its origin and explain the conflict.

Cross-Source dragging is deferred. Source or loop reassignment remains an
Inspector operation until its compatibility and naming behaviour is specified.

## 7. Monitor lanes, track automation and Master

Series 3 (S3e, as walked by the maintainer 2026-09-10). Under each Source's loop lane:

- A thin **Monitor lane**, always shown. MONITOR blocks sit on it as bands
  that move and resize from either edge like any block; the Source's loop
  lane takes only REC and PLAY. Two Sources on one bank: each Monitor lane
  shows the other's blocks lighter and not draggable (the bank's gate is
  any-on).
- The track's **automation**: collapsed (the default), a thin margin coloured
  across each automation block's length; open, its four rows. The toggles
  decide; selecting a block opens its track once.
- A Source's loop lane, Monitor lane and automation are one block with a
  pale tint of its own; the Source's name leads, and the Monitor and
  Automation labels sit right-aligned under it (S3R walk, 2026-09-11). The
  Performer cue and Capture click lanes are as thin as a Monitor lane.
- While a chip is in flight the unused Sources it can create appear with the
  tracks, above Master, and holding the chip at the window's edge scrolls. An automation chip
  dropped on the margin opens it and lands in the first row with no block at
  that bar. A row exists in the plan only through its blocks' `row`.

Last, **Master** is its own section under a heading: four rows labelled
Automation 1–4, always open, for the Song Bus and Main. The palette's **AUTOMATION** label opens or closes
every track's automation; the state is remembered per browser
(`localStorage`), never in the plan.

- Chips: Set (a point), Ramp ↓ and Ramp ↑ (blocks to the Part end). Defaults:
  Volume, else the row's first target free at those bars; Set 0.85, Ramp ↓
  0.85 → 0, Ramp ↑ 0 → 0.85. Master defaults to Song Bus volume.
- A block's ▾ (and the Inspector) lists the row's targets as Live read them
  after prepare or Refresh banks: Volume, Pan, `Send A · <return>` per return
  in the Set, each Rack macro by name; Master lists Song Bus volume and
  `Main volume — carries the live input`. Before a prepare only Volume and
  Pan are offered, and a drop naming a send or macro is refused ("not read
  from Live yet — Check Rig"); a send or macro Live did not read is refused at
  the drop in words. The ▾ also holds the value (Set) or from/to (Ramp).

## 8. Asset discovery and timeline use

Prepared Asset Lanes in Live are the source of truth for prerecorded material.
The editor mirrors their occupied slots instead of maintaining a second manually
entered Asset catalogue.

Example discovery state:

```text
Asset Lane 1
  Slot 1  Drums Intro  Ready
  Slot 2  Drums Main   Ready
Asset Lane 2
  Slot 1  Backing Vocal  Ready
```

Adding an Asset action selects one of these discovered clips. The Part Editor
and Full Song Layout show the clip name on its actual Asset Lane:

```text
ASSET LANE 1  [Drums Intro ----][Drums Main ----------------]
ASSET LANE 2                      [Backing Vocal ------------]
```

- A looping Asset uses a resizable Play region with an explicit or implied Stop.
- A one-shot uses a point Trigger block and its configured quantization.
- Two clips on the same Asset Lane cannot overlap; launching the second replaces
  the first on that Live track.
- When overlap is required, the user moves one clip to another prepared Asset
  Lane in Live and explicitly remaps any existing scheduled reference.
- Preflight verifies every referenced lane/slot, expected clip name, and file
  identity where available.

The normal workflow requires no Load or Add step in the browser: drag into Live,
then wait for the idle scan or press **Refresh Banks**.

The discovered Asset map is locked when Play begins the performance. When the
selected Live version exposes reliable change observation, an observed clip
addition, removal, move, rename, or file replacement invalidates the prior
Preflight result. Otherwise Asset editing is prohibited during Performance
Mode and changes are detected by the next idle Refresh/Preflight. A harmless
rename may be accepted after refresh without changing stable lane/slot
references; missing, moved, or replaced media requires explicit reconciliation.

Finite Asset regions compile an explicit stop edge. Open-until-Stop regions have
no implicit end, show a green continuation arrow, and disable Bars; finite
regions show a red stop marker.

## 9. Validation and capacity feedback

Validation remains continuously visible and names musical objects first. It
reports:

- Same-Source Record/Play overlap.
- More than one simultaneous Record interval globally.
- Play before successful Record.
- Finite Play duration not a positive whole capture cycle, or extending beyond
  Song end in any repeated occurrence.
- Finite Monitor On interval extending beyond Song end or containing another
  planned Monitor action for the same Source.
- Missing Source Bank preparation or incompatible type.
- A missing prepared track, unavailable saved input, or missing instrument on a
  used MIDI Source.
- Insufficient compatible Loop capacity or conflicting activity on one prepared
  Asset Lane.
- Referenced Source, loop, Asset, or automation target missing.
- Referenced Asset slot empty, moved, or unexpectedly replaced.

Physical lane details are available in an expandable technical explanation, not
as the primary error message.

## 10. Undo, deletion, and safety

Every editor mutation participates in the existing Undo/Redo history.

Show name, Song name, tempo, setlist order, Song duplication/deletion, and the
transition to the next Song are ordinary undoable editor mutations. A Show must
retain at least one Song.

- Deleting an ordinary action requires no modal confirmation and can be undone.
- Deleting a Part, Source, or automation lane with dependent actions
  requires a concise dependency confirmation.
- **Clear Recorded Loops** remains separate from plan deletion and lists exactly
  which mutable capture clips it will remove.
- No editor deletion operation may delete an Asset clip or arbitrary user clip
  from Live.

## 11. Required model implications

This revision requires coordinated model, compiler, Live-adapter, runtime, and
editor work. The execution plan must explicitly address these effects:

1. Enforce monophonic named-loop activity within each logical Song Source,
   replacing the currently available same-Source overlap allocation path for
   normal V1 authoring.
2. Represent or derive loop-cycle-quantized Play intervals and their Stop edges,
   including continuation across Part boundaries.
3. Permit multiple logical Song Sources to share one prepared Source Bank entry.
4. Automatically assign physical Loop Lanes while retaining stable, inspectable
   compiled assignments.
5. Replace cross-lane Re-record with the same-lane rotating temporary-slot
   transaction and rollback behavior.
6. Discover occupied slots on prepared Asset Lanes, maintain stable lane/slot
   identities, use reliable observation or the documented idle-refresh
   fallback, and lock the verified map when Play begins the performance.
7. Add explicit scheduled Asset stopping for resizable Asset Play regions.
8. Expand repeated Parts into one read-only compiled Full Song Layout without
   creating a second editable document model.

## 12. Acceptance examples

### 12.1 Alternating bass variations

```text
BASS  bar 1: Record Bass A for 1 bar, then Play
      bar 5: Stop Bass A and Record Bass B for 1 bar, then Play
      bar 9: Play Bass A for 4 bars
```

The single Bass Source lane is valid because its variations do not overlap.

### 12.2 Overlapping guitars with one prepared sound

```text
GUITAR 1 -> Scarlett Guitar + Echo -> Play Guitar A
GUITAR 2 -> Scarlett Guitar + Echo -> Record and Play Guitar B concurrently
```

The logical Sources are distinct, may share one prepared Source Bank entry, and
consume separate compatible Loop capacity.

### 12.3 Quantized loop playback

A two-bar `Guitar A` loop may be drawn for two, four, or six bars. Resizing it to
three or five bars is rejected and the preview snaps to the nearest valid cycle
boundary.

### 12.4 Repeated Part overview

A four-bar Verse repeated three times appears as three labelled occurrences in
Full Song Layout and contributes twelve bars to total song length. Double-clicking
any occurrence opens the same Verse definition. To change only occurrence three,
the user duplicates it as an independent Part variation in Song Arranger.

### 12.5 Live-first Asset discovery

The user drags `Drums Intro` and `Drums Main` into two slots on prepared Asset
Lane 1. Both names appear automatically in the editor. The user schedules the
clips sequentially in two Parts without declaring or assigning them again. If
`Drums Main` must overlap `Drums Intro`, the editor reports a same-lane conflict;
the user moves one clip to prepared Asset Lane 2 in Live and confirms the
reference remap before Preflight can pass again.
