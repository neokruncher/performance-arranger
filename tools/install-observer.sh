#!/bin/sh
set -eu

repo_root="$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd -P)"
source_path="$repo_root/harness/observer/ArrangerObserver"
user_library="$(node "$repo_root/harness/live/user-library.mjs")"
target_path="$user_library/Remote Scripts/ArrangerObserver"

if pgrep -f '/Ableton Live 12 Suite.app/Contents/MacOS/Live' >/dev/null 2>&1; then
  echo "BLOCKED: Live must be stopped before installing ArrangerObserver" >&2
  exit 2
fi
if [ ! -f "$source_path/__init__.py" ]; then
  echo "Observer source is missing: $source_path" >&2
  exit 1
fi
mkdir -p "$(dirname "$target_path")"

if [ -L "$target_path" ]; then
  existing="$(readlink "$target_path")"
  if [ "$target_path" -ef "$source_path" ]; then
    echo "ArrangerObserver symlink already installed in $user_library"
    exit 0
  fi
  echo "BLOCKED: existing ArrangerObserver symlink points elsewhere: $existing" >&2
  exit 2
fi
if [ -e "$target_path" ]; then
  echo "BLOCKED: existing non-symlink observer target will not be replaced: $target_path" >&2
  exit 2
fi

ln -s "$source_path" "$target_path"
echo "Installed ArrangerObserver symlink: $target_path -> $source_path"
