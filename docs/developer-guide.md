# Developer guide

For people who want to change the code. Musicians who only want to use the
Arranger should read the [user guide](user-guide.md) instead. Read
[CONTRIBUTING.md](../CONTRIBUTING.md) first for the rules of a pull request;
[AGENTS.md](../AGENTS.md) is the full rulebook, written for both people and AI
coding agents.

## The parts

```
core/      The engine: plan model, compiler, scheduler, show logic.
           Pure JavaScript, no Live. Tested against a fake Live.
device/    The Max for Live device: the patcher, the Node runtime that
           serves the pages, and the only code allowed to touch Live
           (device/src/lom-bridge/).
hud/       The two web pages: the performer screen (hud/) and the Set
           Editor (hud/edit/), and their browser tests (hud/test/).
harness/   Test equipment that drives a real Ableton Live.
template/  The Starter and Demo Live Sets that ship in a Release.
tools/     Build, lint and test runners.
docs/      User guide, this guide, the design note and reference notes.
```

How a performance flows: the editor saves a **plan** (Setlist → Song → Part
→ blocks) inside the device. `core/compile` turns a Song into scheduled
actions, `core/sched` fires them on bar lines through the **adapter**
(`core/adapter`), and the adapter's real implementation calls Live through
the bridge. Every setter reads its value back from Live or throws.
[The design note](design-note.md) is the specification.

## Work without Live

Most changes need no Live at all.

```bash
npm ci
npx playwright install chromium
npm run lint && npm test     # unit tests, about half a minute
npm run test:ui              # browser tests of both pages
```

To see and click the pages yourself, start them on a fake server:

```bash
node hud/test/demo.mjs --editor
```

That opens the Set Editor on the Demo show in your browser; **Perform**
takes you to the performer screen. Nothing you do there reaches Live.

`npm run media:demo` regenerates the screenshots and video in `docs/media/`
from a simulated run of the Demo.

`npm run build:device` builds `device/Arranger.amxd` from source in under a
second, with Live and Max closed. It is not tracked in git; tests build it
first.

## Which checks a change needs

| You changed | Run |
|---|---|
| `docs/`, `tools/`, tests | `npm run lint && npm test` |
| `hud/` | the above, plus `npm run test:ui` |
| `device/src/`, `harness/live/`, `core/adapter`, `core/assets`, `core/compile`, `core/model`, `core/setup` | the above, plus `npm run test:live:semantics` on a real Live |

`npm run gates:stamps` tells you which checks your working tree has made
stale. CI runs lint, the unit tests and the browser tests on every pull
request. CI has no Live, so the last row is run by you or by the maintainer.

## Checks that use a real Live

> **These quit Ableton Live without saving and write into your User
> Library.** Save your work and close Live first.

They need macOS, Live 12.4 with Max for Live, an unlocked screen, and
Accessibility permission for your terminal (the harness drives Live's
menus).

One-time setup, with Live closed: `sh tools/install-observer.sh` links the
test Remote Script (`harness/observer/ArrangerObserver`) into your User
Library. Start Live once and choose **ArrangerObserver** as a Control
Surface in **Settings → Link, Tempo & MIDI**. `npm run doctor` shows which
copies of the device and script this machine has and whether they match
your checkout. The script is test equipment only; it is not part of a
user's install.

- `npm run test:live:semantics` boots Live on the test Set, checks that the
  real adapter behaves as the fake one does, and quits. About 90 seconds.
- `npm run test:live` is the ten-song release check, about 20 minutes. Only
  the maintainer needs it, before a release.

The harness opens only its own test Set (`harness/test-show/`) and scratch
copies under `harness/out/`, and deletes only tracks whose names begin
`ARR-`. [harness/live/README.md](../harness/live/README.md) describes each
piece; [device/README.md](../device/README.md) covers building test devices.

## Diagnostics

**The journal.** The runtime writes every event it sends to the performer
screen as one JSON line, to `~/arranger-harness/hud-journal/` in a normal
install and to `harness/out/hud-journal/` when run from the harness. Files
rotate at 1 MiB; the newest three sessions are kept.
`node tools/stream-diff.mjs` and `node tools/journal-cycles.mjs <folder>`
read them. A user's journal is the most useful attachment on a bug report.

**Take traces.** Off by default. Starting Live with
`ARRANGER_TAKE_TRACES=on` in its environment adds a read of every capture
lane each bar, for diagnosing a recording that went wrong
(`launchctl setenv ARRANGER_TAKE_TRACES on`, restart Live; `launchctl
unsetenv` to stop). They cost bridge time on every bar, so leave them off
for a show. `node tools/take-timeline.mjs` prints what a traced take did.

## Reference notes

- [Platform capabilities](platform-capabilities.md): what Live and Max were
  measured to do and not do, by version. Check it before assuming.
- [Racks and kits](racks-and-kits.md): how instrument switching works.
- [Editor UI spec](show-editor-ui-spec.md): the editor's intended behaviour.
- [Maintainer guide](maintainer-guide.md): how the project is run.

Older comments cite milestone codes (S3b, PF6, K7) and "the maintainer's
private notes". Those are the project's development history; the comment
itself should tell you what you need.
