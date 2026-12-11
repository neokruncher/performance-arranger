#!/bin/sh
set -eu

lom_violations="$({
  rg -n \
    --glob '*.js' \
    --glob '*.mjs' \
    --glob '*.cjs' \
    --glob '*.maxpat' \
    --glob '!device/build/**' \
    --glob '!harness/out/**' \
    'LiveAPI|live\.(path|object|observer|remote~)' \
    core device hud harness 2>/dev/null || true
} | rg -v '^device/src/lom-bridge/' || true)"

if [ -n "$lom_violations" ]; then
  echo 'LOM access is only allowed under device/src/lom-bridge/:' >&2
  echo "$lom_violations" >&2
  exit 1
fi

core_import_violations="$(
  rg -n \
    --glob '*.js' \
    --glob '*.mjs' \
    --glob '*.cjs' \
    "(from[[:space:]]+['\"][^'\"]*(device|hud|harness)|import\\(['\"][^'\"]*(device|hud|harness)|require\\(['\"][^'\"]*(device|hud|harness))" \
    core 2>/dev/null || true
)"

if [ -n "$core_import_violations" ]; then
  echo 'core/ must not import from device/, hud/, or harness/:' >&2
  echo "$core_import_violations" >&2
  exit 1
fi

if rg -n 'laneIds' tools/gen-show.mjs >/dev/null; then
  echo 'the release hardening Show must exercise automatic Loop Lane allocation' >&2
  exit 1
fi

if rg -n 'ARRANGER_R7|r7-rehearsal|R7 hardening' harness/live/hardening.test.mjs >/dev/null; then
  echo 'the release hardening entry point still contains superseded R7 identifiers' >&2
  exit 1
fi

node tools/check-live-suites.mjs
