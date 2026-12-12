# Performance Arranger

**Planned live looping for Ableton Live.** A Max for Live device that presses
record and play for you, on the bar, while a big screen counts you in.

![The performer screen playing a two-chord vamp](docs/media/vamp.gif)

You plan a Song beforehand: when each loop is recorded, when it plays, when
it stops. On stage you watch the screen and play. One person can build a
whole band, one instrument at a time, and never touch the mouse.

- Record audio and MIDI loops of 1, 2 or 4 bars at planned bars.
- Play, stop, overdub and transpose them through a Song's sections.
- Launch prerecorded clips, switch your live input, move knobs.
- Run a whole setlist from one Live Set.

## See it

**Plan it** in the Set Editor: drag blocks onto a timeline, one lane per
instrument, one tab per section.

![The Set Editor with a Song laid out](docs/media/vamp-editor.png)

**Play it** from the performer screen: it counts you in, turns red while it
records, and shows what is next.

| Recording the bass | Soloing over three loops |
|---|---|
| ![The performer screen recording a bass loop](docs/media/vamp-3-recording-bass.png) | ![The performer screen during a guitar solo](docs/media/vamp-5-guitar-solo.png) |

[Watch the whole Song as a video](docs/media/vamp.mp4) (49 seconds, no sound).

**Hear it:** a real take, with sound (99 seconds). Drums, rhythm guitar and bass are recorded live, one at a time, then play back under two verses of lead guitar; a prerecorded drum loop joins for the second verse.

https://github.com/user-attachments/assets/90cec593-8cc8-48f8-b69e-169dc200d977

## Get it

1. Download the latest zip from
   [Releases](https://github.com/neokruncher/performance-arranger/releases).
2. Follow the [user guide](docs/user-guide.md): install takes five minutes,
   the built-in Demo takes ten.

**You need:** a Mac, and Ableton Live 12.4 or later with Max for Live (Live
Suite, or Standard with the add-on). No coding, no terminal.

## Documentation

| I want to | Read |
|---|---|
| Use it | [User guide](docs/user-guide.md), then [Racks and kits](docs/racks-and-kits.md) |
| Ask something or report a bug | [Discussions](https://github.com/neokruncher/performance-arranger/discussions) and [Issues](https://github.com/neokruncher/performance-arranger/issues) |
| Change the code | [CONTRIBUTING.md](CONTRIBUTING.md), then the [developer guide](docs/developer-guide.md) |
| Understand the design | [Design note](docs/design-note.md) |

## Status

Version 0.x: young, used on one performer's rig, macOS only. Plans saved by
one version may need attention in the next; the release notes say when.

This is a spare-time project. Questions, bug reports and pull requests are
welcome, and may take a while to get an answer.

## Licence

[GPL-3.0-or-later](LICENSE). You may use it freely to perform and record.
If you share a changed version, you share its source under the same licence.
Bundled third-party code is listed in
[THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).

Ableton, Live, Push and Max for Live are trademarks of Ableton AG. This
project is not affiliated with or endorsed by Ableton.
