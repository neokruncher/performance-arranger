# Racks, kits, chains and variations

> A technical reference for developers and curious power users. To simply
> give each Song its own sound, see section 8 of the [user guide](user-guide.md).

Written 2026-09-20 after the maintainer asked how to hold many instruments and many drum
kits in one Set and pick between them per Song. The feature is Series K
(the maintainer's private notes ("2026-09-15-rack-variations-scope") for the model and
its decisions; the "Rack macro variations" row of `docs/platform-capabilities.md`
for what was proved on Live). This note is the shorter thing: what the Live
concepts are, which combinations the Arranger can drive, and the code that
drives them.

**This note was rewritten once already.** The first draft asserted things about
Live's note routing that were inferred from `.adg` XML and contradicted by
The maintainer's rig. What that cost is recorded under "Corrections" at the end; the rule
it produced is: do not infer Live's behaviour from the saved file. Read it from
Live, or mark it unverified.

## The concepts

**A chain** is one slot in a Rack holding one sound.

**An Instrument Rack** (`InstrumentGroupDevice`) holds chains that each receive
the full note range — verified in the files as `ZoneSettings` key range `0..127`,
velocity `1..127`. Every chain hears every note, unchanged.

**A Drum Rack** (`DrumGroupDevice`) holds branches that are note-addressed: each
carries a single `ReceivingNote` and a `SendingNote` rather than a range. This is
what makes it a kit — one sound per key.

**Macros** are the sixteen knobs on a Rack, wired to things inside.

**A variation** is a stored snapshot of where those sixteen knobs sit. Recalling
one moves the knobs. It never swaps a device and never loads anything.

### Why a knob can change a whole drum kit

In a *selector* kit — Live's `Drum Machine Selector Kit` is the reference, and
the canonical Set's `Kit Host` is a copy of it — each pad holds a Simpler with
many samples loaded and a macro chooses which one. Sixteen knobs choose sixteen
samples, so one set of knob positions *is* a kit. Store it as `909`, move them,
store `808`. Many kits from one Rack with nothing loading at showtime.

The relay matters because the saved-Set parser models it exactly: the top Drum
Rack's macro drives the pad wrapper Rack's `MacroControls.N`, and the wrapper's
own macro 15 drives its Simpler's Sample Selector
(`core/setup/saved-variations.js`, header comment).

### Nesting a Rack inside a chain works

Observed on the maintainer's rig, 2026-09-20: a Drum Rack whose chains each hold a
complete Drum Rack behaves as a chooser. Muting all chains but one leaves that
kit playing **across all its pads**, and Live labels the pad grid `Multi`.

The first draft of this note claimed the opposite, reasoning from the branches'
`ReceivingNote` all reading 0 that each nested kit would receive a single
translated note. That reasoning does not survive contact with Live.

**2026-09-25: the 0 is All Notes.** The file stores `ReceivingNote` as 128 minus
the note (C1 = 36 is stored as 92), so 0 is note 128 — past MIDI's range, Live's
**Receive: All Notes**. Every branch of `G-Modern Drums` is saved that way, so
every note reaches every nested kit and the mutes pick which one sounds. This is
read from the file and fits what the rig did; no gate has driven it.

### A chooser and a kit are told apart by the note a pad receives

A Drum Rack is a **chooser** when some pad receives All Notes, and a **kit** when
every pad receives its own note. What a pad *holds* does not separate them:

| Preset | Pads hold | Each pad receives |
|---|---|---|
| `G-Modern Drums` (the maintainer's chooser) | 7 Instrument Racks, 1 Drum Rack | All Notes |
| Drum Machine Selector Kit, Selector Kit Warm, the maintainer Vintage Test | an Instrument Rack each | its own note |
| The generated `by Key` / `by Genre` kits, 808 Boom Kit | a Simpler each | its own note |

The bridge reads `DrumChain.in_note` per pad (`drumRackIsKit` in `spike-v8.js`),
stopping at the first pad outside 0..127. A kit reads as `kit: true` with
**no chains**: its pads are single sounds, so there is nothing for a Song's Sound
to pick. Listing them had sent every pad's sample name, twice, on each Source
scan, and two 92-pad kits pushed `inspectTracks` past the bridge ceiling
(`adapter.response_too_large`, the maintainer's Set, 2026-09-25). A Drum Rack with any pad
on All Notes lists **every** chain, because the mute sweep addresses chains by
their index in that list. Instrument Racks are unchanged and carry no `kit`
field. Variations are unaffected: they read the Rack's macros, not its chains.

## The two levers

Two independent fields on a Song's Source. At a transition they are applied in a
fixed order — **sound, then variation, then key** — so a variation that moves a
Chain-Selector-mapped macro cannot undo the chain choice
(`core/show/transition.js:665-667`).

| Field | Picks | Mechanism |
|---|---|---|
| `sound` | a **chain** | unmute one chain, mute the rest, each read back |
| `variation` | a stored **macro variation** | write `selected_variation_index`, `recall_selected_variation()`, read back index and macros |

### What the code reads them from

Both take the first device in `RACK_CLASSES = {InstrumentGroupDevice,
DrumGroupDevice}` — `rackDescriptor` for chains, `variationRack` for variations
— and refuse with `rack.missing`, naming both classes, when the track holds
neither. **One definition, deliberately**: while the chain walk matched
`InstrumentGroupDevice` alone (until 2026-09-20) a track holding a Drum Rack
then an Instrument Rack drove chains from one device and variations from the
other, with nothing to say so.

Keep one Rack per Source track anyway: the shared class set means both lookups
now land on the same device, but which device that is still depends on device
order.

Racks nested inside chains are out of scope for both lookups (scope decision 5):
only the first *top-level* Rack on the track is read. A nested Rack's own stored
variations are invisible.

Chains are additionally gated to MIDI Sources in the editor
(`hud/edit/editor.js:1464`): an audio Source can carry a variation, never a chain.

## Chain names are a lookup key, and are usually inherited

A Song stores its `sound` as the chain's **name string**. At each transition
`setRackChain` resolves it with `rack.chains.indexOf(chain)` — exact match, first
hit — and refuses with `rack.chain_missing` when nothing matches
(`spike-v8.js:2208`).

**A chain that has not been named still reports a usable name.** The saved file
records the branch's own `Name` as empty, but Live resolves a display name from
what the chain contains, and **the LOM reports that resolved name** — verified on
The maintainer's rig, 2026-09-20, by a Source Bank refresh against `G-Acid Bass` on
`ARR-S1-MIDI`:

```
chains: ["Melacid Steps","Myloacid","Tone Locrian","Wire Bass Journey",
         "Prodigal Bass Arp","Saw Plus Pulse","Submerged Externals",
         "Klong Bass Machine","Stabbed Bass","Storm 303","Basic 303 Bass"]
selector: 0
```

Eleven chains, every name real and unique, none empty. **Unnamed chains are
therefore selectable as they stand** — naming them is hygiene, not a
prerequisite. Do not conclude otherwise from the `.adg`: reading the branch's own
`Name` says "empty" and reading the contained device's `UserName` predicts the
wrong string for some chains (it predicted `Meld` and `Instrument Rack` where
Live reports `Myloacid` and `Tone Locrian`). Live resolves the name from deeper
than the top device. The only authority is a read from Live.

Two failure modes remain, and they are why naming is still worth doing:

- **The name moves.** Rename or swap the device inside a chain and the chain's
  displayed name changes with it. The Song's stored string then matches nothing:
  the transition is refused and the editor greys the entry as
  `Sound missing · <track> has no chain named <sound>`. Loud, at least.
- **Two chains report the same name.** `indexOf` takes the first, and
  `prepareSounds` recomputes `readback.chains.indexOf(sound)` to validate the
  mute vector — the *same* first match — so the check agrees with the error. The
  wrong chain plays and nothing is reported. This is the dangerous one. The maintainer's
  racks have no duplicates today, but nothing prevents two chains resolving to
  the same string, and nothing would tell you when they did.

**Therefore: name every chain explicitly** (select it in the Rack's Chain list,
`Cmd+R`, type, Enter; `Tab` moves to the next). A named chain owns its name and
survives anything being renamed or swapped inside it.

## Variation names come from the saved Set, never from Live

`savedRackVariations(xml, track)` (`core/setup/saved-variations.js`) is a pure tag
scanner over the gunzipped `.als`: under the Rack,
`MacroVariations/MacroSnapshots/MacroSnapshot` holds `SnapshotName` and
`MacroValues.N` in index order. The runtime finds the file through the bridge's
`getSetFilePath` and reads it with `readSavedVariations`.

Labels are used **only when the saved snapshot count equals the live
`variation_count`**; otherwise every label is `Variation N`. So store variations,
then **save the Set**, and do not reorder them without saving. Labels are per
Source Bank entry, never stored in the show: they follow the Set, not the
Setlist.

A recall moves **only mapped macros** (bridge probe, 2026-09-15: a stock Drum
Rack with nothing mapped stored and indexed two variations and moved no macro),
so a Rack reporting `hasMacroMappings` false gets no variation picker.

`prepareVariations` (`core/show/transition.js:410`) recalls, requires the index to
read back, and — only when the saved count matches Live's — requires every macro
the Set shows mapped to equal that variation's saved value. Otherwise the index
alone is the proof. Mismatch is `transition.variation_readback`. A Source with no
`variation` compiles to nothing and the Rack keeps what the last Song left.

## Chain selection is mute, never the Chain Selector

`setRackChain` loops every chain writing the mute it wants and reading it back;
`null` unmutes everything. Writes land only on `ARR-` tracks plus the conformance
fixture `Rack Host`.

The selector is parked at 0 and never used to choose. Which chains a selector
value reaches is each chain's Chain Select *zone*, Live's default zone sits at 0,
and the LOM exposes no zone to read or write — the S2R failure class.
`Chain.mute` it does expose, and reads back. `prepareSounds`
(`core/show/transition.js:372`) verifies all three things: the named chain came
back, the mute vector selects exactly it, and the selector is still 0; anything
else is `transition.sound_readback`.

**A practical consequence worth stating plainly:** because selection is by mute,
nothing about Chain Select zones needs setting up. Building a chooser is "drop
presets into the Rack's chain list and name the chains" — no zone dragging, no
macro mapping.

Cost: O(chains) LOM write+read pairs per Song transition that changes the sound,
inside one bridge round trip. The transition metrics' `sounds` phase measures it.

## Choosing an approach

Everything loaded in a chain stays loaded — transitions never load or recall, so
anything a Song might reach must be resident. Measured in the maintainer's racks:

| Rack | Chains | Sampler devices | Unique samples |
|---|---|---|---|
| G-Modern Drums | 8 | 130 | 189 |
| G-Acid Bass | 11 | 5 | 85 |
| G-Sub Bass | 10 | 20 | 182 |

One such Rack per Source track across a full Bank is a four-figure sampler count,
of which one chain per track is audible at a time.

**Chains (mute selection)** — trivial to build, unlimited variety, names read
live from Live. Costs memory and Set-open time; selection is by a name string, so
names must be set explicitly.

**Variations (selector kit)** — one Rack, one sample set, many kits as knob
positions. Cheap and instant, immune to renaming (selection is by index). Costs
the macro-mapping work, needs a saved Set for labels, and can only swap what a
macro reaches.

Chains are the right default. Variations earn their setup cost when kit count
times sample weight starts to matter, or when the switch must be a pure knob
move.

## Probe, 2026-09-20 (the maintainer's rig, Live 12.4.6)

A read-only Source Bank refresh with `G-Acid Bass` on `ARR-S1-MIDI` and
`G-Modern Drums` on `ARR-S2-MIDI`:

| Track | `device` | `rack` | `variations` |
|---|---|---|---|
| ARR-S1-MIDI | `G-Acid Bass` / `InstrumentGroupDevice` | 11 chains, all named and unique, `selector: 0` | `count 0, hasMacroMappings false` |
| ARR-S2-MIDI | `G-Modern Drums` / `DrumGroupDevice` | **`null`** | `count 0, hasMacroMappings false` |

Three things settled:

1. **An unnamed chain reports its resolved display name, not an empty string.**
   Naming chains is hygiene, not a prerequisite. See "Chain names".
2. **A Drum Rack reads back as `DrumGroupDevice` with `rack: null`.** The device
   is seen; its chains are not, exactly as `rackDescriptor`'s class test predicts.
   This is the before-picture for any widening.
3. **The `.adg` is not a reliable source for chain names.** Both file-based
   predictions — the branch's own `Name`, and the contained device's `UserName` —
   disagreed with what Live reports.

## Widened to Drum Racks, 2026-09-20

`rackDescriptor` matched `InstrumentGroupDevice` alone, so the chooser the maintainer
actually builds — whole Drum Racks dropped into one Rack's chain list — got no
picker, though its branches carry `Chain.mute` like any other. The chain walk
now takes the same class set as the variation read.

Proved on Live 12.4.6 by the semantics gate (production `1807ff01`, bridge
`4d32a763`): the conformance block reads the canonical Set's `Kit Host`, a real
Selector Kit, as `DrumGroupDevice` with **sixteen chains enumerated by name** —

```
Kick, Rim, Snare, Clap, Conga, Ride, Hihat Closed, Perc II,
Perc III, Tom Low, Hihat Open, Tom Mid, Tom Hi, Cymbal, Cowbell, Perc I
```

— each `chainState` naming the same chain in order. That read is read-only; see
"Not established" for what the gate still does not drive.

## Not established

Carry these as open, and do not let a later reader mistake them for findings:

1. **The mute sweep over a Drum Rack, on Live, under the gate.** Enumeration is
   now proved there (below); selection by mute is proved on FakeLive and by
   The maintainer's own rig walk, but the conformance write guard admits only `ARR-`
   tracks and `Rack Host`, so no gate drives `setRackChain` over a Drum Rack.
2. **What `DrumChain.in_note` reads for All Notes.** The kit rule treats anything
   outside 0..127 as All Notes. The conformance block proves on Live that a kit's
   pads read as note numbers (`Kit Host`), but the canonical Set holds no chooser,
   so the All Notes value itself is unproved; the rig is where it will show.

## Corrections

**2026-09-20, first draft.** Two claims were wrong, both from reading `.adg` XML
and inferring Live's behaviour rather than reading it from Live:

- "A Drum Rack is a router, not a chooser; there is no configuration that makes
  it behave like a chooser." False. Mute-selection works on a Drum Rack's chains,
  and the maintainer's rack of nested kits selects correctly with the surviving kit playing
  across all pads. What stops the Arranger using it is one class name in
  `rackDescriptor`, nothing in Live.
- "Every chain in the `G-` racks is unnamed." The branches' own `Name` is indeed
  empty, but Live resolves a display name from the contents and the LOM reports
  it — confirmed by the probe above, which read eleven real, unique names off
  `G-Acid Bass`. A second file-based guess (that the name comes from the
  contained device's `UserName`) was also wrong for two of those chains. The
  standing rule: chain names come from Live, never from the file.
