#!/bin/sh
set -eu

repo_root="$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd -P)"
source_path="$repo_root/device"
user_library="$(node "$repo_root/harness/live/user-library.mjs")"
target_path="$user_library/Max for Live Devices/Arranger"

if pgrep -f '/Ableton Live 12 Suite.app/Contents/MacOS/Live' >/dev/null 2>&1; then
  echo "BLOCKED: Live must be stopped before refreshing Arranger staging files" >&2
  exit 2
fi
ARRANGER_BUILD_OUT= npm --prefix "$repo_root" run build:device
bundle="$source_path/build/arranger.bundle.mjs"
bridge="$source_path/src/lom-bridge/spike-v8.js"
if [ ! -f "$bundle" ] || [ ! -f "$bridge" ]; then
  echo "Bundled Arranger runtime or bridge is missing" >&2
  exit 1
fi

if [ -L "$target_path" ]; then
  existing="$(readlink "$target_path")"
  if [ "$existing" != "$source_path" ]; then
    echo "BLOCKED: existing Arranger symlink points elsewhere: $existing" >&2
    exit 2
  fi
  unlink "$target_path"
elif [ -e "$target_path" ] && [ ! -d "$target_path" ]; then
  echo "BLOCKED: existing Arranger target is not a directory: $target_path" >&2
  exit 2
fi
mkdir -p "$target_path/src/lom-bridge"

install_copy() {
  source_file="$1"
  target_file="$2"
  legacy_source="$3"
  if [ -L "$target_file" ]; then
    existing="$(readlink "$target_file")"
    if [ "$existing" != "$legacy_source" ]; then
      echo "BLOCKED: existing staging symlink points elsewhere: $target_file -> $existing" >&2
      exit 2
    fi
    unlink "$target_file"
  elif [ -e "$target_file" ] && [ ! -f "$target_file" ]; then
    echo "BLOCKED: staging target is not a regular file: $target_file" >&2
    exit 2
  fi
  cp "$source_file" "$target_file"
}

install_copy \
  "$source_path/Arranger.amxd" \
  "$target_path/Arranger.amxd" \
  "$source_path/Arranger.amxd"
install_copy \
  "$bundle" \
  "$target_path/src/server-runtime.mjs" \
  "$source_path/src/server-runtime.mjs"
install_copy \
  "$bridge" \
  "$target_path/src/lom-bridge/spike-v8.js" \
  "$bridge"

echo "Installed three Arranger staging files in $target_path"
