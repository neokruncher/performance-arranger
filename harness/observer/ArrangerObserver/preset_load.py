"""K1: load the one preset the harness copies into its Sets onto a new ARR- MIDI track.

The browser trail is fixed: The maintainer's disposable copy of the factory Drum Machine
Selector Kit in the User Library (2026-09-15). Nothing else may be loaded, and
nothing on the loaded device is touched.
"""

import time
import traceback

import Live


PRESET_TRAIL = ("Presets", "Instruments", "Drum Rack", "Drum Machine Selector Kit.adg")
LOAD_TIMEOUT_TICKS = 300


class PresetLoad(object):

    def __init__(self, owner, command):
        self._owner = owner
        self._song = owner._c_instance.song()
        self._command_id = str(command.get("commandId", ""))
        track_name = str(command.get("args", {}).get("trackName", ""))
        if not track_name.startswith("ARR-"):
            raise ValueError("preset track name must begin ARR-")
        self._track_name = track_name
        self._state = "setup"
        self._ticks = 0
        self._track = None
        self._result = {
            "ok": True,
            "commandId": self._command_id,
            "operation": "load_preset",
            "observerBuild": owner.build,
            "startedAtUnixMs": int(time.time() * 1000),
            "trackName": track_name,
            "presetTrail": list(PRESET_TRAIL),
        }

    def advance(self):
        try:
            self._ticks += 1
            getattr(self, "_do_" + self._state)()
        except Exception:
            self.finish(traceback.format_exc(limit=8))

    def _do_setup(self):
        if any(str(track.name) == self._track_name for track in list(self._song.tracks)):
            raise RuntimeError("preset track already exists")
        browser = Live.Application.get_application().browser
        node = browser.user_library
        for name in PRESET_TRAIL:
            children = list(node.children)
            match = [child for child in children if str(child.name) == name]
            if len(match) != 1:
                raise RuntimeError("browser has %d items named %r" % (len(match), name))
            node = match[0]
        if not bool(getattr(node, "is_loadable", False)):
            raise RuntimeError("preset browser item is not loadable")
        index = len(self._song.tracks)
        self._song.create_midi_track(index)
        self._track = self._song.tracks[index]
        self._track.name = self._track_name
        self._song.view.selected_track = self._track
        browser.load_item(node)
        self._ticks = 0
        self._state = "wait_device"

    def _do_wait_device(self):
        devices = list(self._track.devices)
        if devices:
            device = devices[0]
            self._result["device"] = {
                "name": str(device.name),
                "className": str(device.class_name),
                "variationCount": int(device.variation_count),
            }
            self._result["trackIndex"] = list(self._song.tracks).index(self._track)
            self.finish()
            return
        if self._ticks > LOAD_TIMEOUT_TICKS:
            raise RuntimeError("preset did not appear on the track")

    def finish(self, error=None):
        try:
            self._result["finishedAtUnixMs"] = int(time.time() * 1000)
            if error:
                self._result["ok"] = False
                self._result["error"] = error
            self._owner._write_result(self._command_id, self._result)
        finally:
            self._owner._active = None
