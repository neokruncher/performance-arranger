"""Reload the exact disposable Arranger device through Live's undo history."""

import time
import traceback


TRACK_NAME = "ARR-Control"
DEVICE_NAME = "Arranger"
TIMEOUT_TICKS = 300


class DeviceReloadProbe(object):
    """Delete and undo-restore one verified Arranger instance.

    Undo restoration recreates the Max device while retaining its Set-local
    parameter state. Every mutating step re-resolves the disposable track and
    checks its current ARR-prefixed name immediately before acting.
    """

    def __init__(self, owner, command):
        self._owner = owner
        self._song = owner._c_instance.song()
        self._command_id = str(command.get("commandId", ""))
        self._state = "delete"
        self._ticks = 0
        self._track_index = None
        self._result = {
            "ok": True,
            "commandId": self._command_id,
            "operation": "reload_device",
            "observerBuild": owner.build,
            "startedAtUnixMs": int(time.time() * 1000),
            "trackName": TRACK_NAME,
            "deviceName": DEVICE_NAME,
            "method": "delete-undo-restore",
        }

    def advance(self):
        try:
            self._ticks += 1
            getattr(self, "_do_" + self._state)()
        except Exception:
            self.finish(traceback.format_exc(limit=8))

    def _resolve_track(self):
        matches = [
            index
            for index, track in enumerate(list(self._song.tracks))
            if str(getattr(track, "name", "")) == TRACK_NAME
        ]
        if len(matches) != 1:
            raise RuntimeError("expected exactly one ARR-Control track")
        index = matches[0]
        current = self._song.tracks[index]
        current_name = str(current.name)
        if current_name != TRACK_NAME or not current_name.startswith("ARR-"):
            raise RuntimeError("reload track identity changed before mutation")
        return index, current

    @staticmethod
    def _arranger_device_indices(track):
        return [
            index
            for index, device in enumerate(list(track.devices))
            if str(getattr(device, "name", "")) == DEVICE_NAME
            and str(getattr(device, "class_name", "")) == "MxDeviceAudioEffect"
        ]

    def _do_delete(self):
        self._track_index, track = self._resolve_track()
        matches = self._arranger_device_indices(track)
        if len(matches) != 1:
            raise RuntimeError("expected exactly one Arranger Max device")
        device_index = matches[0]

        # Re-resolve both the track and device immediately before deletion.
        self._track_index, track = self._resolve_track()
        current_device = track.devices[device_index]
        if (
            str(getattr(current_device, "name", "")) != DEVICE_NAME
            or str(getattr(current_device, "class_name", ""))
            != "MxDeviceAudioEffect"
        ):
            raise RuntimeError("reload device identity changed before deletion")
        self._song.begin_undo_step()
        try:
            track.delete_device(device_index)
        finally:
            self._song.end_undo_step()
        self._ticks = 0
        self._state = "wait_deleted"

    def _do_wait_deleted(self):
        _, track = self._resolve_track()
        if not self._arranger_device_indices(track):
            self._ticks = 0
            self._state = "undo"
            return
        if self._ticks > TIMEOUT_TICKS:
            raise RuntimeError("Arranger device did not unload")

    def _do_undo(self):
        self._track_index, _ = self._resolve_track()
        if not bool(getattr(self._song, "can_undo", False)):
            raise RuntimeError("Live cannot undo the verified device deletion")
        # Re-check the ARR track again immediately before the undo mutation.
        self._track_index, _ = self._resolve_track()
        self._song.undo()
        self._ticks = 0
        self._state = "wait_restored"

    def _do_wait_restored(self):
        index, track = self._resolve_track()
        matches = self._arranger_device_indices(track)
        if len(matches) == 1:
            self._result["trackIndex"] = index
            self._result["deviceIndex"] = matches[0]
            self.finish()
            return
        if len(matches) > 1:
            raise RuntimeError("device reload restored multiple Arranger devices")
        if self._ticks > TIMEOUT_TICKS:
            raise RuntimeError("Arranger device did not restore after undo")

    def finish(self, error=None):
        try:
            self._result["finishedAtUnixMs"] = int(time.time() * 1000)
            if error:
                self._result["ok"] = False
                self._result["error"] = error
            self._owner._write_result(self._command_id, self._result)
        finally:
            self._owner._active = None
