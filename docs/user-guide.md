# User guide

For musicians who want to **use** Performance Arranger ("the Arranger"
below). You do not need to know how to code, and the only thing you need from
this project is one download. If you want to change the code instead, read
[CONTRIBUTING.md](../CONTRIBUTING.md).

**In a hurry?** Do section 3 (install, five minutes), then section 4 (the
Demo, ten minutes). Come back to the rest when you want to build your own
Songs.

## Contents

1. [What it does](#1-what-it-does)
2. [What you need](#2-what-you-need)
3. [Install](#3-install)
4. [Your first ten minutes: the Demo](#4-your-first-ten-minutes-the-demo)
5. [The ideas behind it](#5-the-ideas-behind-it)
6. [The Set Editor](#6-the-set-editor)
7. [Build your own Song](#7-build-your-own-song)
8. [Set up your instruments and inputs](#8-set-up-your-instruments-and-inputs)
9. [Prerecorded Clips](#9-prerecorded-clips)
10. [Performing: the performer screen](#10-performing-the-performer-screen)
11. [Push and other controllers](#11-push-and-other-controllers)
12. [Saving, backing up and moving a Set](#12-saving-backing-up-and-moving-a-set)
13. [Updating](#13-updating)
14. [Troubleshooting](#14-troubleshooting)
15. [Limits](#15-limits)
16. [Privacy and safety](#16-privacy-and-safety)
17. [Getting help](#17-getting-help)

## 1. What it does

The Arranger is a Max for Live device for **planned live looping** in Ableton
Live. You decide beforehand when each loop is recorded, when it plays and
when it stops. On stage, the Arranger presses record and play for you, on the
bar, and a large screen counts you in: "RECORD GUITAR in 2 bars".

You play. It does the button-pressing.

- Record loops from audio inputs and MIDI instruments, 1, 2 or 4 bars long.
- Play, stop and overdub those loops at planned bars.
- Launch backing clips, turn your live input on and off, and move knobs.
- Run a whole setlist of songs from one Live Set.
- Step in at any time: hold a section, pause, restart a song.

It is not a free-form looper pedal. If you want to decide everything in the
moment, a looper is a better tool.

## 2. What you need

- **A Mac.** It has only been run on Apple-silicon Macs with a recent macOS.
  Windows is untested.
- **Ableton Live 12.4 or later with Max for Live.** Max for Live is the part
  of Live that runs add-on devices like this one. It comes with Live Suite
  and can be added to Live Standard. Live Intro and Live Lite cannot run it.
- An audio interface if you want to loop microphones or instruments. Set it
  up in Live first (**Live → Settings → Audio**) and check you can hear
  yourself on an ordinary track before you start.
- A MIDI keyboard, pads or Push if you want to loop Live's instruments.
- A web browser. The editor and the performer screen open in it. Nothing
  leaves your Mac: the pages are served by the device itself.

Optional: an Ableton Push, or any MIDI controller with buttons.

You do **not** need Node.js, Git or a terminal.

## 3. Install

1. **Download** the latest release zip from the project's
   [Releases page](https://github.com/neokruncher/performance-arranger/releases)
   and unzip it. Inside are `Arranger.amxd` (the device) and a `template`
   folder.
2. **Find your User Library.** This is the folder where Live keeps your own
   presets and devices. In Live: **Live → Settings → Library → Location of
   User Library**. Open that folder in Finder.
3. **Put the device in it**, at exactly this place (make the two folders if
   they are not there):

   ```
   User Library/Max for Live Devices/Arranger/Arranger.amxd
   ```

4. **Keep the `template` folder** anywhere you like, such as your Music
   folder. Keep what is inside it together.

That is the whole install. There is no installer and nothing runs in the
background.

The templates look for the device at that exact place, which is why step 3
matters. If Live says a device is missing when you open a template, the file
is in the wrong folder or has a different name.

macOS may mark a downloaded file as "from the internet". You do not need to
do anything about that; the device runs with the mark on it.

## 4. Your first ten minutes: the Demo

The Demo is a three-song setlist for a one-person band: **drums**, **bass**
and **keys** (MIDI, played from Push or any MIDI keyboard or pads) and
**guitar** (or anything else plugged into input 1 of your audio interface).

1. In the `template` folder, open the **Demo** Live Set.
   Three sounds are already loaded, all from Live's own Core Library: a
   drum kit (**Gen Purpose Kit**) on `ARR-S3-MIDI`, a bass (**Deep Bass**)
   on `ARR-S2-MIDI` and keys (**Synth Piano**) on `ARR-S1-MIDI`. Swap any
   of them for a sound you like.
2. Find the track named `ARR-Control`. The Arranger device is on it. Its
   panel is one status line and a button: **Open Editor**. Click it.
3. Your browser opens the **Set Editor**, showing the three Songs.
4. Click **Perform** at the top. This is the performer screen you use on
   stage.
5. Click the big **START** panel.

To stop at any moment, **press and hold** the big panel while it says STOP.

You do not arm tracks or press record in Live. The Arranger switches your
keyboard to the right instrument and starts each recording itself; you only
watch the screen and play. Use headphones the first time, so a microphone
does not pick up the speakers.

### Song 1: First Loop (30 seconds)

A setup check. Plug something into input 1, or be ready to clap at your
Mac's microphone.

- A count-in, with a click.
- The screen warns you that recording is coming, then turns red:
  **RECORDING**. Play for the two bars it shows.
- Your loop plays back by itself.
- The Song waits at the end. The big panel says **CONTINUE**. Tap it.

If you heard your own loop come back in time, your setup works.

### Song 2: Two-Five Vamp

Two chords, one bar each: **Dm7, then G7**. You build the band one
instrument at a time. The drums record straight after the count-in. Bass
and keys each get two bars to get ready, then record two bars.

| Section | You play | Then |
|---|---|---|
| Drums | A two-bar beat | It loops |
| Bass | Two bars: D for the first, G for the second | It joins the drums |
| Keys | Two bars: a Dm7 chord, then a G7 chord | It joins the others |
| Solo | Guitar, live, for eight bars | The Song waits for **CONTINUE** |

The screen tells you which instrument is next and counts you in.

![The performer screen playing the Two-Five Vamp](media/vamp.gif)

*The whole Song on the performer screen (49 seconds; also as
[video](media/vamp.mp4)). Red blocks are recordings, green blocks are loops
playing back, and the white line is where you are.*

| | |
|---|---|
| ![Recording the bass](media/vamp-3-recording-bass.png) Recording the bass: the status panel turns red and names what is being recorded. | ![Guitar solo](media/vamp-5-guitar-solo.png) The solo: three loops play and the guitar input is live. |

![The Two-Five Vamp in the editor](media/vamp-editor.png)

*The same Song in the editor.*

### Song 3: Twelve-Bar Blues

A blues in **A**. This Song shows what a looper pedal cannot do.

**Build (8 bars).** Record three one-bar loops, all on the A chord: drums
at bar 1, straight after the count-in, a bass riff at bar 4, a keys chord
at bar 7. There are two bars between each to change instrument.

**First chorus (12 bars).** The Arranger now plays the twelve-bar form
*for* you. It moves your one bar of bass and keys up to D and E where the
blues goes there. While it does, you record one bar of guitar chords on
each chord, as it arrives:

| Bar | Chord | Guitar |
|---|---|---|
| 2 | A | Record one bar of A |
| 5 | D | Record one bar of D |
| 9 | E | Record one bar of E |

Guitar is audio, and audio cannot be moved to another chord, which is why
you play all three.

**Two more choruses.** Everything plays: drums, bass, keys and your guitar
chords, following the form. Your guitar input is live on top. Take a solo.

**Ending.** Two bars on A, and the show ends by itself.

## 5. The ideas behind it

| Word | Meaning |
|---|---|
| **Setlist** | Your show: an ordered list of Songs. One Live Set can hold several Setlists. |
| **Song** | One piece of music, with its own tempo, key and Parts. |
| **Part** | A section of a Song, a few bars long: Intro, Verse, Chorus. You name them. A Part can repeat. |
| **Block** | One planned action inside a Part: record this loop here, play it there. Blocks snap to bars. |
| **Source** | Something you play in one Song: "Guitar", "Bass", "Vocals". Each Source has a lane in the editor. |
| **Input** | One of the template's twelve input tracks (four audio, eight MIDI). It holds the interface channel or the instrument. Every Song shares them; each Source uses one. |
| **Take** | A loop recorded during the performance. Takes are named (Take A, Take B) so a later block can play them again. |
| **Prerecorded Clip** | A clip you made beforehand, such as a drum loop or a backing track. Called "Clip" where space is short. |
| **Rig** | The fixed set of tracks in the template that the Arranger works with. Their names all start with `ARR-`. |

Three rules explain most of what you will see:

1. **Everything happens on a bar line.** Recordings start and end on bars.
2. **A loop is recorded once.** If a Part repeats, the recording happens the
   first time only; after that the Part plays the loop.
3. **One Source plays one loop at a time.** To hear two guitar loops
   together, add a second guitar lane.

Takes are thrown away when you restart a Song or the Setlist. Every show
starts with empty loops. That is the point: you are performing them.

## 6. The Set Editor

![Numbered areas of the Set Editor](media/set-editor-labelled.png)

Open it with **Open Editor** on the device. From top to bottom:

**1 · Header**
- **Perform** — go to the performer screen.
- **Undo / Redo.**
- **Preflight** — check that the plan and your Live Set agree (see below).
- **Advanced** — Export JSON (a backup of your plan), Clear takes, and
  Create starter Setlist.
- A status line: whether the plan is valid, and whether the editor is
  connected to Live.

**2 · Chips** — the palette of blocks you drag into a Part:

| Chip | What it plans |
|---|---|
| **REC 1 BAR / 2 BARS / 4 BARS** | Record a new take of that length. |
| **PLAY** | Play a take that was recorded earlier. |
| **OVERDUB** | Add notes to a MIDI take while it plays. MIDI only. |
| **MONITOR** | Let your live input be heard for these bars, without recording. |
| **CUE** | Show yourself a text message on the performer screen. |
| **CLICK** | Force the metronome on for these bars. |
| **SET** | Jump a knob or fader to a value. |
| **RAMP ↓ / RAMP ↑** | Move a knob or fader smoothly over some bars. |
| **CLIPS** | One chip per Prerecorded Clip; **Browse** finds more. |

**3 · Setlist** — choose, rename, add or delete a Setlist.

**4 · Song list** — your Songs in order, each with its tempo and how it hands
over to the next one. Drag the handle to reorder. **+** adds a Song.

**5 · Song settings** (for the selected Song)
- **Capture click** — when the metronome sounds: *Lead-in only*, *Lead-in +
  first record* (the default), *Lead-in + all records*, *Always*, or *Off*.
- **Transition** — what happens at the end: *Wait for Continue*,
  *Automatic*, or *Automatic after Part*.
- **Key** — root and scale. Live's scale setting follows it, and so does
  Push's pad layout.
- **BPM.**

**6 · Parts** — one tab per Part, plus **Full Song**, a read-only view of the
whole Song with repeats laid out. **+** adds a Part. For each Part you set
**Bars**, **Repeats**, an optional **Key** of its own, and **Hold at end**
(the Song waits there until you continue).

**7 · The Part grid** — bars across the top, one lane per Source, then *Master*,
*Performer cues*, *Capture click* and one lane per Clip Lane in use. Drag a
chip onto a lane. Drag a block to move it, drag its edge to change its
length, click it to see its settings in the inspector below the grid.

Handy keys: arrow keys move between blocks, **Delete** removes one,
**⌘D** duplicates, **⌥-drag** copies.

**8 · Song Lane Assignments** — which Sources this Song uses, and which
**Input** each one plays through. **Song Clips** lists the prerecorded clips this
Song uses.

**9 · Inputs** and **10 · Prerecorded Clips** — the inputs of your rig, one line each
(section 8), and what is on the Clip Lanes (section 9). These belong to the whole Live Set, not to
one Song.

### 11 · Preflight

Preflight compares your plan with the Live Set and tells you, in plain
words, what would go wrong: a Source with no input chosen, a missing clip, a
PLAY block before anything was recorded. Fix what it lists. Pressing START
runs it for you if you have not.

## 7. Build your own Song

Start from the **Starter** template, and use **File → Save Live Set As…** to
save your own copy outside the `template` folder.

A worked example: record four bars of guitar, loop it, and solo over it.

1. In the editor, select the placeholder Song and give it a name and BPM.
2. In **Song Lane Assignments**, add a lane on **Audio Source 1** and name
   it *Guitar*.
3. Make a Part called *Intro*, 4 bars. Drag **REC 4 BARS** onto the Guitar
   lane at bar 1. The take is called *Take A*.
4. Make a Part called *Groove*, 8 bars, Repeats 2. Drag **PLAY** onto the
   Guitar lane at bar 1, choose *Take A*, and stretch it to 8 bars.
5. On the same Part, drag **MONITOR** onto the Guitar lane and stretch it
   to 8 bars, so your live guitar is heard over the loop for the solo.
6. Add a **CUE** on the Performer cues lane two bars before the solo:
   "SOLO".
7. Press **Preflight**, fix anything it reports, then **Perform** and
   **START**.

Tips

- A PLAY block must be a whole number of loop lengths: a 4-bar take plays
  for 4, 8, 12 bars.
- Leave the first bar of a Song for the count-in to land you in; the
  default click gives you a lead-in bar before the first recording.
- To record a different version later in the Song, use a new take name
  (Take B) in a different Part.

## 8. Set up your instruments and inputs

The template has twelve **Inputs**: four audio and eight MIDI. Each is an
ordinary Live track (`ARR-S1-Audio`, `ARR-S1-MIDI`, and so on).

**Audio (guitar, voice, anything with a cable)**
1. In the editor, under **Inputs**, pick where it records **From**: usually *Ext. In* and the input number
   of your interface.
2. Put any effects you want on that Source's track in Live. Your live sound
   and your loops both pass through them.

**MIDI (synths, drums, plugins)**
1. Put an instrument on the Source's track in Live, as you normally would.
2. Pick where it plays **From**: *All Ins*, or *FromPush* if you play it
   from Push's pads.

An Input's Status says **Ready** (green dot) when it is set up and
**Needs an input** when it is not. The **Name** you type there is what Song
lanes show; leave it blank and the loaded sound's name is used.

Leave the `ARR-` tracks' names, order, routing and monitor buttons alone.
The Arranger manages them. You can add your own tracks to the Set for
anything else.

**A different sound for each Song.** An Input can hold several sounds at
once and let each Song choose one, with nothing loading during the show:

1. In Live, put an **Instrument Rack** (or a Drum Rack) on the Input's track
   and add one chain per sound: Piano, Organ, Strings. Give each chain a
   clear name.
2. In the editor, open the Song and find that Input's card under **Song
   Lane Assignments**. Its **Sound** menu lists the chains. Pick one for
   this Song.

When the Song starts, the Arranger switches to that chain. Every sound in
the Rack stays loaded in memory, so keep Racks modest on an older Mac.
[Racks and kits](racks-and-kits.md) has the technical detail, including
drum kits that switch by macro variations.

## 9. Prerecorded Clips

1. Drag an audio or MIDI clip from Live's browser into a slot on one of the
   **Clip Lane** tracks (`ARR-A1` to `ARR-A8`), in the first eight rows.
2. In the editor, press **Browse** under **CLIPS** in the chips. The clip appears as
   a chip.
3. Drag the chip into a Part, like any other block.

Clips that play one after another can share a lane. Clips that play at the
same time need separate lanes. The Arranger never deletes or moves your
prepared clips.

## 10. Performing: the performer screen

![Numbered areas of the performer screen](media/performer-labelled.png)

Open it with **Perform** in the editor. Make it full screen and put it where
you can see it while you play.

**1 · The big panel** is the one thing you need to hit. What it says is what it
does:

| It says | What a press does |
|---|---|
| **START** | Tap: start the Song from bar 1. |
| **STOP · HOLD** | **Press and hold** to stop. A tap does nothing, so a stray touch cannot end your Song. |
| **CONTINUE** | Tap: carry on, when the Song is waiting for you. |
| **RESTART SONG** | Tap: clear this Song's takes and get ready to start it again. |
| **RESTART SET** | Press and hold: clear everything and go back to Song 1. |

**2 · Next to it**
- The bar counter (for example `6/8`: bar 6 of an 8-bar Part), tempo and
  time signature.
- The cue: what is happening **now** (RECORDING GUITAR, in red) and what is
  **next**.

**3 · The small buttons along the top**

| Button | What it does |
|---|---|
| ↻ **Restart Set** | Press and hold: clear all takes, back to Song 1. |
| ⏭ **Next Song** / ⏮ **Last Song** | Stop and move to the neighbouring Song. It waits for START. |
| ⏸ **Pause** | Stop where you are; press again to resume from the same place. |
| ▶ **Hear take** | Appears when a Song has ended: plays back the recording of the Song you just performed. |
| ✋ **Hold Section** | Stay in the current Part instead of moving on; CONTINUE releases it. |
| **Edit Set** | Back to the editor. |

**4 · The monitor buttons** (under MIDI and AUDIO at the right, plus ALL ON)
switch your live inputs on and off by hand. One MIDI Source at a time is live, so your keyboard or
Push plays one instrument; any number of audio Sources can be on.

**5 · The timeline** below shows the whole Song: Parts, the click, a lane for
each Source and each Prerecorded Clip. Red is recording, green is playing, blue is a
prepared clip.

**6 · The set list** shows your Songs. Tap one to jump to it when stopped.

### When something goes wrong on stage

- **Missed the recording?** Let the Song run, or tap RESTART SONG and START
  again. Only that Song's loops are cleared.
- **Need more time before the next section?** Hold Section, then CONTINUE.
- **Everything is confused.** Press and hold Restart Set. You are back at
  the top of the show with empty loops, and Live is still running.

Nothing the performer screen does can delete your plan, your prepared clips
or your Live Set.

## 11. Push and other controllers

The device shows its controls to **Push** as ordinary device banks. Select
the Arranger device on Push; if you only see knobs, press the display button
above the device name to open its banks. The transport controls (Start,
Pause, Restart, Previous and Next Song) and the performance controls are
there as buttons, along with Open Editor.

**Any other controller:** the same controls can be MIDI-mapped. In Live,
press **⌘M**, click a control on the Arranger device, press a button on your
controller, press ⌘M again. A footswitch on START/CONTINUE is a good first
mapping.

Push keeps working as a normal Push. When a Song records a MIDI Source, play
its pads as usual.

## 12. Saving, backing up and moving a Set

- Your plan is **saved inside the Live Set**, with the device. Save the Set
  (⌘S) and the plan is saved.
- **Advanced → Export JSON** writes a readable backup of the plan. Keep one
  before a gig.
- The `ARR-Print` track records each Song's full mix as you perform it, so
  you have a recording of the show. The files are in the project's
  `Samples/Recorded` folder.
- Recorded takes are scratch material. They are cleared at every restart
  and are not meant to travel.
- **To move a Set to another Mac**, install the device there (section 3)
  and copy the Live Set's project folder. If Live reports missing recorded
  files, close the dialog; pressing START or Restart Set clears them.
- **Do not** use *Collect All and Save* with **User Library = Yes**. That
  copies the device into the project, and the Set then ignores later device
  updates. Use User Library = No.

## 13. Updating

Download the new release, quit Live, and replace the one file from
section 3. Every Set made from the templates picks up the new device the
next time it opens. Read the release notes first; they say if a plan needs
attention.

## 14. Troubleshooting

| Problem | Try this |
|---|---|
| Live says the device is missing | The file must be at `User Library/Max for Live Devices/Arranger/Arranger.amxd`, in the User Library Live is set to use (section 3). |
| **Open Editor** does nothing | Wait a few seconds after the Set loads and try again. Check that a default browser is set in macOS. |
| The editor says it is not connected | The page belongs to an earlier session. Close the tab and press **Open Editor** again. |
| An Input says "Needs an input" | Choose one in its **From** column under Inputs (section 8). |
| My loop recorded silence | Check the input number, the level on your interface, and that the Input says "Ready". Try the Demo's first Song with the same input. |
| The loop is late or early | Set your audio interface's buffer size low (128 or 256 samples) and turn on **Reduced Latency When Monitoring** in Live's Options menu. |
| I cannot hear my live instrument | Turn its monitor button on (right side of the performer screen) or add a MONITOR block. |
| No click | Check the Song's **Capture click** setting, and that Live's metronome has a volume. |
| START says the Song is not ready | Run **Preflight** in the editor and fix what it lists. |
| Live shows missing files after opening a Set | Old recorded takes. Close the dialog and press START or Restart Set. |
| Push shows only two knobs for the device | Press the display button above the device name to open its banks. |

Still stuck? See section 17.

## 15. Limits

- Recordings are 1, 2 or 4 bars.
- One recording at a time.
- One tempo and one time signature per Song.
- Overdub works on MIDI loops only.
- The standard rig is four audio Sources, eight MIDI Sources and eight
  Clip Lanes. That number is fixed before the show; the Arranger never
  creates tracks or loads plugins while you perform.
- Tested up to 180 BPM.
- macOS only so far, and tested on few machines. Not yet tried: a Mac with
  the macOS firewall turned on. Please report what you find.
- No installer, no automatic updates.

## 16. Privacy and safety

- The editor and performer screen are served on your own Mac only
  (`127.0.0.1`). Other devices on the network cannot reach them.
- Nothing is uploaded. There is no account, no telemetry and no update
  check.
- The device keeps a small diagnostic journal in `~/arranger-harness/` to
  help with bug reports. It holds timing events, not audio. You can delete
  it at any time.

## 17. Getting help

- **A question or an idea:** start a Discussion on the project's GitHub
  page.
- **A bug:** open an Issue. Say which versions of macOS, Live and the
  Arranger you have, what you did, what you expected and what happened. The
  newest file in `~/arranger-harness/hud-journal/` helps a great deal.
- This is a spare-time project. Answers may take a while.
