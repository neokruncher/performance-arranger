"""Load one factory browser item onto an existing, empty ARR- MIDI track.

Demo authoring (2026-12-11) gives the Demo's drums a Core Library kit and its
bass and keys a Drift sound. The item is found by walking a fixed root of
Live's browser ("drums" or "instruments") down an exact trail of names; a
name matches with or without its file extension. Only an ARR- track is
touched, and only when it holds no device yet.
"""

import time
import traceback

import Live


ROOTS = ("drums", "instruments")
LOAD_TIMEOUT_TICKS = 300


def _stem(name):
    return name.rsplit(".", 1)[0] if "." in name else name


class LibraryLoad(object):

    def __init__(self, owner, command):
        self._owner = owner
        self._song = owner._c_instance.song()
        self._command_id = str(command.get("commandId", ""))
        args = command.get("args", {})
        track_name = str(args.get("trackName", ""))
        root = str(args.get("root", ""))
        trail = [str(name) for name in args.get("trail", [])]
        if not track_name.startswith("ARR-"):
            raise ValueError("library track name must begin ARR-")
        if root not in ROOTS:
            raise ValueError("library root must be one of %s" % (ROOTS,))
        if not trail or not all(trail):
            raise ValueError("library trail must name at least one item")
        self._track_name = track_name
        self._root = root
        self._trail = trail
        self._state = "setup"
        self._ticks = 0
        self._track = None
        self._result = {
            "ok": True,
            "commandId": self._command_id,
            "operation": "load_library_item",
            "observerBuild": owner.build,
            "startedAtUnixMs": int(time.time() * 1000),
            "trackName": track_name,
            "root": root,
            "trail": list(trail),
        }

    def advance(self):
        try:
            self._ticks += 1
            getattr(self, "_do_" + self._state)()
        except Exception:
            self.finish(traceback.format_exc(limit=8))

    def _do_setup(self):
        tracks = [track for track in list(self._song.tracks) if str(track.name) == self._track_name]
        if len(tracks) != 1:
            raise RuntimeError("Set has %d tracks named %r" % (len(tracks), self._track_name))
        track = tracks[0]
        if not bool(track.has_midi_input):
            raise RuntimeError("library track is not a MIDI track")
        if list(track.devices):
            raise RuntimeError("library track already holds a device")
        node = getattr(Live.Application.get_application().browser, self._root)
        for name in self._trail:
            children = list(node.children)
            match = [child for child in children if _stem(str(child.name)) == _stem(name)]
            if len(match) != 1:
                raise RuntimeError("browser has %d items named %r under %r; found %r" % (
                    len(match), name, str(node.name), [str(child.name) for child in children][:40]))
            node = match[0]
        if not bool(getattr(node, "is_loadable", False)):
            raise RuntimeError("library browser item is not loadable")
        self._result["itemName"] = str(node.name)
        self._track = track
        self._song.view.selected_track = track
        Live.Application.get_application().browser.load_item(node)
        self._ticks = 0
        self._state = "wait_device"

    def _do_wait_device(self):
        devices = list(self._track.devices)
        if devices:
            device = devices[0]
            self._result["device"] = {
                "name": str(device.name),
                "className": str(device.class_name),
                "classDisplayName": str(device.class_display_name),
            }
            self._result["deviceCount"] = len(devices)
            self.finish()
            return
        if self._ticks > LOAD_TIMEOUT_TICKS:
            raise RuntimeError("library item did not appear on the track")

    def finish(self, error=None):
        try:
            self._result["finishedAtUnixMs"] = int(time.time() * 1000)
            if error:
                self._result["ok"] = False
                self._result["error"] = error
            self._owner._write_result(self._command_id, self._result)
        finally:
            self._owner._active = None
