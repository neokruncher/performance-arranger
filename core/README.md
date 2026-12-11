# Core

Pure ESM plan model, compiler, scheduler, state machine, and adapters. This directory has no Live, device, HUD, or harness dependency.

`model/` owns the canonical Show JSON document, normalization defaults, stable
serialization, and static validation. Logical aliases are the only targets;
Live object identity does not enter this layer.

`compile/` expands the arrangement into bar events, assigns playable voices and
clip slots, reserves rotating scratch voices, derives Part boundary state, and
emits clamped advance warnings. Its output is pure data.

`adapter/` defines the asynchronous read-back contract used by both FakeLive
and the later real Live bridge. FakeLive is a deterministic beat-controlled
oracle; its reusable conformance suite is also run against the real adapter.

`sched/` stages bar-quantized work inside the preceding bar, keeps timed
monitor/parameter work on an independent transport-tick path, and owns
performance state, boundary reconciliation, Hold/Continue/Skip offsets,
warnings, manual overrides, Cancel/re-record rotation, and Panic recovery.

`automation/` samples transport-synchronized linear ramps, owns manual override
lifetimes, and converts track-volume dB through the measured Live fader taper.

`assets/` binds prerecorded clips and one-shots to ordinary adapter slots.
Planned launches quantize to bars; manual launches use asset quantization and
never mutate scheduler progress.

`show/` owns the ordered setlist, current/next compiled-plan cache, song-bus
transition sequence, and optional whole-song Resampling reservations. Show
transitions keep their own state above the per-song performance engine.
