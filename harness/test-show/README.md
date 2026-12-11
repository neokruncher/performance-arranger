# Test Show

`test-show.als` is the dedicated blank Live 12.4.3 fixture used by normal
automation. Its M0A SHA-256 is
`29d88d4595ef34302be19b3475f6d962b4bb38d29c0962de95bdf83e477d2e6b`.
No user performance Set belongs here, and the harness never saves this file.

Fixture contents (beyond the blank M0A Set), each proved by a boot before its
commit and hashed in `harness/live/config.mjs` (`TEST_SET_SHA256`):

- **2026-09-09, PF5 housekeeping:** group track `Folded`, folded, holding the
  non-ARR audio track `Folded Member`. Preflight's unfold is asserted on it.
- **2026-09-09, S2b gate:** MIDI track `Rack Host` carrying an empty
  **Instrument Rack** with two empty chains named `Keys` and `Pad`. The maintainer
  built it in Live and saved it (Live refuses to save outside a Project
  folder, so the file was copied in); the host track was renamed from
  `ARR-S1-MIDI` by XML edit because every gate asserts the fixture holds no
  `ARR-` track at baseline and cleanups delete them. Chain enumeration is
  read from this track; the chain-selector write is proved on a Rack the
  bridge inserts on a provisioned Source.

- **2026-09-15, K1:** non-ARR MIDI track `Kit Host`, last in the Set, holding a
  Live-saved copy of the **Drum Machine Selector Kit** (a `DrumGroupDevice`
  with nine macro variations `909 … ER` and sixteen mapped macros), loaded
  from the maintainer's disposable User Library copy by the observer's `load_preset` in
  a persistence scratch Project and saved by Live
  (`harness/live/author-kit-host.mjs`). The script renamed `ARR-Kit-Host` to
  `Kit Host`, blanked the three absolute preset-origin paths inside the track,
  and put back the canonical `RelativePath`s outside it that the deeper
  scratch location had rewritten. The Set was saved by Live 12.4.6.

The fixture references no user library device. Since K1 it references 218
**Core Library** multisamples by pack-relative reference (type 5): a machine
without Core Library opens the Set with `Kit Host`'s samples missing.
