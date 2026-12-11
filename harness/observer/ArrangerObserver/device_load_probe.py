"""Cold-load the production Arranger shell onto one disposable audio track."""

import os
import shutil
import time
import traceback
from urllib.parse import unquote, urlparse

import Live


TRACK_NAME = "ARR-Control"
DEVICE_NAME = "Arranger"
TIMEOUT_TICKS = 300
MAX_BROWSER_DEPTH = 12
STAGING_SUFFIX = "/Max for Live Devices/Arranger/Arranger.amxd"


class DeviceLoadProbe(object):

    def __init__(self, owner, command):
        self._owner = owner
        self._song = owner._c_instance.song()
        self._command_id = str(command.get("commandId", ""))
        requested_path = os.path.realpath(
            os.path.expanduser(str(command.get("args", {}).get("devicePath", "")))
        )
        raw_index = command.get("args", {}).get("trackIndex", None)
        if raw_index is None:
            self._track_index = None
        else:
            if not isinstance(raw_index, int) or raw_index < 0:
                raise ValueError("trackIndex must be a non-negative integer")
            self._track_index = raw_index
        normalized_requested = requested_path.replace("\\", "/")
        if not normalized_requested.endswith(STAGING_SUFFIX):
            raise ValueError("devicePath is not the exact Arranger staging file")
        if not os.path.isfile(requested_path):
            raise ValueError("Arranger staging file does not exist")
        self._staging_path = requested_path
        self._state = "setup"
        self._ticks = 0
        self._track = None
        self._result = {
            "ok": True,
            "commandId": self._command_id,
            "operation": "load_device",
            "observerBuild": owner.build,
            "startedAtUnixMs": int(time.time() * 1000),
            "trackName": TRACK_NAME,
            "deviceName": DEVICE_NAME,
            "devicePath": self._staging_path,
        }

    def advance(self):
        try:
            self._ticks += 1
            getattr(self, "_do_" + self._state)()
        except Exception:
            self.finish(traceback.format_exc(limit=8))

    def _do_setup(self):
        if any(str(track.name) == TRACK_NAME for track in list(self._song.tracks)):
            raise RuntimeError("disposable shell track already exists")
        browser = Live.Application.get_application().browser
        matches = []
        browser_root = None
        # 2026-10-01: the User Library root first — its item trails carry the
        # folder path, so the staged device under Max for Live Devices/Arranger
        # is told apart from a stray copy elsewhere in the library (a root-level
        # Arranger.amxd Live kept indexing after it was moved). The Max for
        # Live root flattens every copy to the same trail and hands out opaque
        # FileId URIs, which the staging check cannot read.
        for root_name in ("user_library", "max_for_live", "audio_effects"):
            root_matches = []
            root = getattr(browser, root_name, None)
            if root is None:
                continue
            self._walk_browser(root, [root_name], root_matches, depth=0)
            if root_matches:
                matches = root_matches
                browser_root = root_name
                break
        staged_trail = [
            match for match in matches
            if "/Max for Live Devices/Arranger/" in ("/" + match[0] + "/")
        ]
        if staged_trail:
            matches = staged_trail
        staging_matches = [
            match for match in matches if self._is_staging_uri(match[2])
        ]
        if staging_matches:
            matches = self._dedupe_uri_matches(staging_matches)
        else:
            matches = self._dedupe_uri_matches(matches)
        if len(matches) != 1:
            raise RuntimeError(
                "expected one loadable Arranger browser item, found %d: %s"
                % (
                    len(matches),
                    [
                        {
                            "path": match[0],
                            "uriPresent": bool(match[2]),
                            "stagingUri": self._is_staging_uri(match[2]),
                            "uri": match[2],
                        }
                        for match in matches
                    ],
                )
            )
        self._browser_path, self._browser_item, browser_uri = matches[0]
        self._result["browserRoot"] = browser_root
        self._result["browserUriMatchedStaging"] = self._is_staging_uri(browser_uri)
        self._sync_requested_bytes_to_browser_target(browser_uri)
        index = len(self._song.tracks) if self._track_index is None else min(
            self._track_index, len(self._song.tracks)
        )
        self._song.create_audio_track(index)
        self._track = self._song.tracks[index]
        self._track.name = TRACK_NAME
        self._track.mute = True
        self._song.view.selected_track = self._track
        Live.Application.get_application().browser.load_item(self._browser_item)
        self._result["browserPath"] = self._browser_path
        self._ticks = 0
        self._state = "wait_device"

    def _do_wait_device(self):
        devices = list(self._track.devices)
        if devices:
            self._result["devices"] = [
                {
                    "name": str(getattr(device, "name", "")),
                    "className": str(getattr(device, "class_name", "")),
                    "classDisplayName": str(
                        getattr(device, "class_display_name", "")
                    ),
                }
                for device in devices
            ]
            self.finish()
            return
        if self._ticks > TIMEOUT_TICKS:
            raise RuntimeError("Arranger device did not appear on the test track")

    def _walk_browser(self, node, trail, matches, depth):
        if depth > MAX_BROWSER_DEPTH:
            return
        try:
            children = list(node.children)
        except Exception:
            return
        for child in children:
            try:
                name = str(child.name)
            except Exception:
                continue
            child_trail = trail + [name]
            normalized = name[:-5] if name.lower().endswith(".amxd") else name
            if normalized == DEVICE_NAME and bool(
                getattr(child, "is_loadable", False)
            ):
                matches.append(
                    (
                        "/".join(child_trail),
                        child,
                        str(getattr(child, "uri", "") or ""),
                    )
                )
            if getattr(child, "children", None):
                self._walk_browser(child, child_trail, matches, depth + 1)

    def _sync_requested_bytes_to_browser_target(self, uri):
        """Copy the validated requested staging file onto the indexed file.

        Live loads the browser item's own indexed file, not the requested
        devicePath, so a caller staging into a differently rooted User
        Library would otherwise silently load stale bytes. The indexed
        library is derived from this Remote Script's own install location
        (its User Library's ``Remote Scripts`` folder). Only the exact
        Arranger staging file may be replaced, and the write is an atomic
        temp-file replace of the same filename.
        """
        script_dir = os.path.dirname(os.path.abspath(__file__))
        remote_scripts = os.path.dirname(script_dir)
        if os.path.basename(remote_scripts) != "Remote Scripts":
            self._result["stagedToBrowserPath"] = False
            return
        indexed = os.path.join(
            os.path.dirname(remote_scripts),
            "Max for Live Devices",
            "Arranger",
            "Arranger.amxd",
        )
        if not os.path.isfile(indexed):
            self._result["stagedToBrowserPath"] = False
            return
        real_target = os.path.realpath(indexed)
        if real_target == self._staging_path:
            self._result["stagedToBrowserPath"] = False
            return
        if not real_target.replace("\\", "/").endswith(STAGING_SUFFIX):
            raise ValueError("indexed device is not the exact Arranger staging file")
        temporary = real_target + ".arranger-load-sync.tmp"
        shutil.copyfile(self._staging_path, temporary)
        os.replace(temporary, real_target)
        self._result["stagedToBrowserPath"] = real_target

    def _is_staging_uri(self, uri):
        if not uri:
            return False
        decoded = unquote(str(uri)).replace("\\", "/")
        parsed_path = unquote(urlparse(str(uri)).path).replace("\\", "/")
        # 2026-10-01: Live 12.4 hands the browser item a query URI
        # (query:UserLibrary#Max%20for%20Live%20Devices:Arranger:Arranger.amxd),
        # colon-separated, so the suffix check below never matched and the
        # filter only ever mattered when a second Arranger appeared in the
        # index (a stray copy at the User Library root). Read that form too.
        query_form = decoded.split("#", 1)[1].replace(":", "/") if "#" in decoded else ""
        expected = os.path.normcase(os.path.normpath(self._staging_path))
        for candidate in (decoded, parsed_path, "/" + query_form):
            if not candidate:
                continue
            normalized = os.path.normcase(os.path.normpath(candidate))
            if normalized == expected or normalized.endswith(STAGING_SUFFIX):
                return True
        return False

    @staticmethod
    def _dedupe_uri_matches(matches):
        unique = {}
        for match in matches:
            unique.setdefault(match[2], match)
        return list(unique.values())

    def finish(self, error=None):
        try:
            self._result["finishedAtUnixMs"] = int(time.time() * 1000)
            if error:
                self._result["ok"] = False
                self._result["error"] = error
                self._cleanup_failed_track()
            self._owner._write_result(self._command_id, self._result)
        finally:
            self._owner._active = None

    def _cleanup_failed_track(self):
        for index in range(len(self._song.tracks) - 1, -1, -1):
            current = self._song.tracks[index]
            if str(current.name) == TRACK_NAME and str(current.name).startswith("ARR-"):
                self._song.delete_track(index)
                return
