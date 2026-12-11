# Observer

`ArrangerObserver` is the independent Remote Script witness whose fresh
heartbeat is the sole authority for reusing Live. Build `c10-observer-1` uses
consume-first private command files and tick-driven operations confined to the
exact canonical or persistence harness Set. Its command surface is `dump`,
`load_device`, `reload_device`, `delete_tracks_with_prefix`, narrowly scoped
`rename`, `sample_tempo`, and `reset`. The read-only tempo probe samples tempo,
song time, and transport state every 100 ms on observer ticks. Reload deletes
and undo-restores only the unique
`Arranger` Max device on the freshly re-resolved `ARR-Control` track, preserving
its parameter-backed instance state while recreating the device runtime.

The observer re-resolves every track and checks its current name immediately
before deletion or rename; only names beginning `ARR-` are eligible. Rename
requires exact unique old/new names and independently reads back the result.
Results and logs are
atomic and redact runtime secrets. Install only its exact repository symlink
with `tools/install-observer.sh` while Live is stopped.
