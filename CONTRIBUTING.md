# Contributing

Thank you for wanting to help. This is a spare-time project with one
maintainer, so a few rules keep it manageable.

## Before you write code

- **A bug fix or a documentation fix:** just send it.
- **A new feature or a change in behaviour:** open an Issue or a Discussion
  first. It saves you building something that will not be merged.
- **A question:** use Discussions, not Issues.

## Set up

You need macOS, Node 22 or later, and [ripgrep](https://github.com/BurntSushi/ripgrep)
(`brew install ripgrep`). You do not need Ableton Live for most changes.

```bash
npm ci
npx playwright install chromium
npm run lint && npm test
npm run test:ui
```

The [developer guide](docs/developer-guide.md) explains the layout of the
code, how to try the editor and performer screen without Live, and how to
run the checks that do need Live.

## Rules for a pull request

1. **One change per pull request**, from a branch in your fork, to `main`.
2. **Tests with every change.** Keep them small: the smallest check that
   proves the thing works.
3. **`npm run lint && npm test` pass**, and `npm run test:ui` if you touched
   anything under `hud/`. CI runs all three.
4. **Respect the code boundaries** in [AGENTS.md](AGENTS.md): `core/` is pure
   and never touches Live; only `device/src/lom-bridge/` may.
5. **Never commit a built device or a Live Set** (`.amxd`, `.als`). CI refuses
   them. The maintainer rebuilds after merging.
6. **Say what you tested and what you did not.** If your change touches
   `device/src/`, `harness/live/` or `core/adapter|assets|compile|model|setup/`,
   CI cannot prove it, because CI has no Live. Either run
   `npm run test:live:semantics` yourself (read the warning below) and paste
   the result with your Live and Max versions, or say you could not; the
   maintainer will run it before merging.

> **Warning: the Live checks quit Ableton Live without saving.** Anything
> under `npm run test:live*` and `release:refresh` drives your real Live:
> it quits a running Live (choosing Don't Save), opens a test Set, and
> writes the device into your User Library. Save your own work and close
> Live first. Never run them during a session you care about.

## What happens next

On your first pull request, CI waits for the maintainer to approve the run.
Then your change is reviewed. It may be merged, sent back with questions, or
declined; a declined pull request is not a judgement of you. Merges are
squashed into one commit.

## Licence of contributions

The project is licensed GPL-3.0-or-later. By sending a pull request you
agree that your contribution is under the same licence, and that you have
the right to contribute it. The licence cannot later be changed to a looser
one without every contributor's agreement.

## Conduct

Be kind and assume good faith. See [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md).
