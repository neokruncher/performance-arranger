"""Production safety observer and trigger-file worker for the Arranger harness.

The observer authorizes the harness to reuse a running Live process only by
publishing a fresh heartbeat containing the exact open Set path, Live version,
and this source build. Mutating commands additionally validate those
same fields, consume their trigger before execution, and touch only ARR tracks.
"""

import json
import os
import time
import traceback

import Live

from .device_load_probe import DeviceLoadProbe
from .device_reload_probe import DeviceReloadProbe
from .handover_timing_probe import HandoverTimingProbe
from .library_load import LibraryLoad
from .preset_load import PresetLoad
from .tempo_sample_probe import TempoSampleProbe


BUILD = "kr-observer-5"
OUT_DIR = os.path.expanduser("~/arranger-harness")
HEARTBEAT_FILE = os.path.join(OUT_DIR, "observer.json")
LOG_FILE = os.path.join(OUT_DIR, "observer.log")
COMMANDS_DIR = os.path.join(OUT_DIR, "cmd")
RESULTS_DIR = os.path.join(OUT_DIR, "res")
TICKS_BETWEEN_HEARTBEATS = 5


def create_instance(c_instance):
    return ArrangerObserver(c_instance)


# The wording harness callers match on to decide a retry is warranted. A
# reloaded surface is an environmental event, not a failed operation.
SURFACE_RELOADED_ERROR = "observer surface reloaded during %s"


class ArrangerObserver(object):
    """Independent witness plus narrowly-scoped production trigger worker."""

    def __init__(self, c_instance):
        self._c_instance = c_instance
        self._ticks = 0
        self._active = None
        self.build = BUILD
        try:
            os.makedirs(COMMANDS_DIR, exist_ok=True)
            os.makedirs(RESULTS_DIR, exist_ok=True)
        except Exception:
            pass
        self._log("loaded BUILD=%s" % BUILD)
        self._write_heartbeat()

    def update_display(self):
        self._ticks += 1
        try:
            if not self._ticks % TICKS_BETWEEN_HEARTBEATS:
                self._write_heartbeat()
            self._poll_command()
        except Exception:
            self._log(traceback.format_exc())

    def disconnect(self):
        # Never let a caller time out blind on a teardown we knew about.
        #
        # Live reloads its control surfaces while a Max device initialises for
        # the first time in a session, which destroys this instance with a
        # probe still in flight. Until 2026-09-06 that probe was simply
        # orphaned: no result was ever written, and `sendObserverCommand` could
        # only give up after 45 seconds with nothing to say - even though the
        # device it was asked to load had loaded perfectly.
        #
        # Report it instead. Deliberately no Live API calls here: the surface
        # is being torn down, so this writes the result file and nothing else.
        active = self._active
        self._active = None
        if active is not None:
            probe_result = getattr(active, "_result", {})
            operation = probe_result.get("operation")
            try:
                self._write_result(str(getattr(active, "_command_id", "")), {
                    "ok": False,
                    "commandId": str(getattr(active, "_command_id", "")),
                    "operation": operation,
                    "observerBuild": BUILD,
                    "error": SURFACE_RELOADED_ERROR % operation,
                })
            except Exception:
                self._log(traceback.format_exc())
        self._log("disconnected build %s" % BUILD)

    def can_lock_to_devices(self):
        return False

    def connect_script_instances(self, instantiated_scripts):
        pass

    def suggest_input_port(self):
        return ""

    def suggest_output_port(self):
        return ""

    def request_rebuild_midi_map(self):
        pass

    def receive_midi(self, midi_bytes):
        pass

    def build_midi_map(self, midi_map_handle):
        pass

    def refresh_state(self):
        pass

    def _write_heartbeat(self):
        song = self._c_instance.song()
        app = Live.Application.get_application()
        payload = {
            "schemaVersion": 1,
            "build": BUILD,
            "liveVersion": "%s.%s.%s" % (
                app.get_major_version(),
                app.get_minor_version(),
                app.get_bugfix_version(),
            ),
            "setPath": str(getattr(song, "file_path", "") or ""),
            "observedAtUnixMs": int(time.time() * 1000),
            "authority": "exact-set",
            "operations": [
                "dump",
                "load_device",
                "reload_device",
                "sample_tempo",
                "handover_timing",
                "load_preset",
                "load_library_item",
                "fold_groups",
                "delete_tracks_with_prefix",
                "rename",
                "reset",
            ],
        }
        tmp = HEARTBEAT_FILE + ".tmp"
        with open(tmp, "w", encoding="utf-8") as handle:
            json.dump(payload, handle, indent=2, sort_keys=True)
            handle.write("\n")
        os.replace(tmp, HEARTBEAT_FILE)

    def _poll_command(self):
        if self._active is not None:
            active = self._active
            try:
                active.advance()
            except Exception:
                # A probe normally catches its own failures, but the command
                # worker must still terminate an unexpectedly escaping error.
                # Clear first so even a result-write failure cannot wedge later
                # commands behind the broken probe.
                self._active = None
                command_id = str(getattr(active, "_command_id", ""))
                probe_result = getattr(active, "_result", {})
                self._write_result(command_id, {
                    "ok": False,
                    "commandId": command_id,
                    "operation": probe_result.get("operation"),
                    "observerBuild": BUILD,
                    "error": traceback.format_exc(limit=4),
                })
            return
        names = sorted(
            name for name in os.listdir(COMMANDS_DIR) if name.endswith(".json")
        )
        if not names:
            return
        command_file = os.path.join(COMMANDS_DIR, names[0])
        file_command_id = os.path.splitext(os.path.basename(command_file))[0]
        command = None
        try:
            with open(command_file, "r", encoding="utf-8") as handle:
                command = json.load(handle)
        except Exception:
            self._write_result(file_command_id, {
                "ok": False,
                "commandId": file_command_id,
                "operation": None,
                "observerBuild": BUILD,
                "error": traceback.format_exc(limit=4),
            })
            return
        finally:
            # Consume first: a crash must never replay a mutation or probe.
            try:
                os.remove(command_file)
            except Exception:
                pass

        if not isinstance(command, dict):
            self._write_result(file_command_id, {
                "ok": False,
                "commandId": file_command_id,
                "operation": None,
                "observerBuild": BUILD,
                "error": "observer command must be a JSON object",
            })
            return

        command_id = str(command.get("commandId", ""))
        try:
            if command_id != file_command_id:
                raise ValueError("observer command id does not match its filename")
            self._validate_command(command)
            operation = command.get("operation")
            if operation == "load_device":
                self._active = DeviceLoadProbe(self, command)
                return
            if operation == "reload_device":
                self._active = DeviceReloadProbe(self, command)
                return
            if operation == "sample_tempo":
                self._active = TempoSampleProbe(self, command)
                return
            if operation == "load_preset":
                self._active = PresetLoad(self, command)
                return
            if operation == "load_library_item":
                self._active = LibraryLoad(self, command)
                return
            if operation == "handover_timing":
                self._active = HandoverTimingProbe(self, command)
                return
            if operation == "delete_tracks_with_prefix":
                result = self._delete_tracks_with_prefix(command.get("args", {}))
                result.update({
                    "ok": True,
                    "commandId": command_id,
                    "operation": operation,
                    "observerBuild": BUILD,
                })
                self._write_result(command_id, result)
                return
            if operation == "fold_groups":
                result = self._fold_groups(command.get("args", {}))
                result.update({
                    "ok": True,
                    "commandId": command_id,
                    "operation": operation,
                    "observerBuild": BUILD,
                })
                self._write_result(command_id, result)
                return
            if operation == "rename":
                result = self._rename(command.get("args", {}))
                result.update({
                    "ok": True,
                    "commandId": command_id,
                    "operation": operation,
                    "observerBuild": BUILD,
                })
                self._write_result(command_id, result)
                return
            if operation == "reset":
                result = self._reset()
                result.update({
                    "ok": True,
                    "commandId": command_id,
                    "operation": operation,
                    "observerBuild": BUILD,
                })
                self._write_result(command_id, result)
                return
            if operation != "dump":
                raise ValueError("unsupported observer operation")
            result = self._dump()
            result.update({
                "ok": True,
                "commandId": command_id,
                "operation": command.get("operation"),
                "observerBuild": BUILD,
            })
        except Exception:
            result = {
                "ok": False,
                "commandId": command_id,
                "operation": command.get("operation"),
                "observerBuild": BUILD,
                "error": traceback.format_exc(limit=4),
            }
        self._write_result(file_command_id, result)

    def _validate_command(self, command):
        if command.get("schemaVersion") != 1:
            raise ValueError("command schema is not version 1")
        if not command.get("commandId"):
            raise ValueError("command id is missing")
        if command.get("expectedBuild") != BUILD:
            raise ValueError("observer build mismatch")
        actual_path = str(getattr(self._c_instance.song(), "file_path", "") or "")
        if command.get("expectedSetPath") != actual_path:
            raise ValueError("open Set path mismatch")

    def _dump(self):
        song = self._c_instance.song()
        app = Live.Application.get_application()
        return {
            "observedAtUnixMs": int(time.time() * 1000),
            "liveVersion": "%s.%s.%s" % (
                app.get_major_version(),
                app.get_minor_version(),
                app.get_bugfix_version(),
            ),
            "setPath": str(getattr(song, "file_path", "") or ""),
            "applicationSurface": self._surface(app),
            "song": {
                "tempo": self._number(getattr(song, "tempo", None)),
                "signatureNumerator": getattr(song, "signature_numerator", None),
                "signatureDenominator": getattr(song, "signature_denominator", None),
                "isPlaying": bool(getattr(song, "is_playing", False)),
                "surface": self._surface(song),
                "tracks": [
                    self._track(track, index)
                    for index, track in enumerate(list(song.tracks))
                ],
            },
            "browser": self._browser(app),
        }

    def _delete_tracks_with_prefix(self, args):
        prefix = str(args.get("prefix", ""))
        if not prefix.startswith("ARR-"):
            raise ValueError("cleanup prefix must begin ARR-")
        song = self._c_instance.song()
        deleted = []
        for index in range(len(song.tracks) - 1, -1, -1):
            current = song.tracks[index]
            current_name = str(current.name)
            if current_name.startswith(prefix):
                # Re-read the current object and name immediately before delete.
                current = song.tracks[index]
                current_name = str(current.name)
                if not current_name.startswith(prefix):
                    raise RuntimeError("cleanup track name changed before deletion")
                song.delete_track(index)
                deleted.append(current_name)
        return {"prefix": prefix, "deletedTracks": deleted}

    def _fold_groups(self, args):
        """Collapse the named group tracks (template authoring, 2026-12-11)."""
        names = [str(name) for name in args.get("names", [])]
        if not names:
            raise ValueError("fold names are missing")
        song = self._c_instance.song()
        folded = []
        for name in names:
            matches = [
                track for track in list(song.tracks)
                if str(track.name) == name and bool(track.is_foldable)
            ]
            if len(matches) != 1:
                raise ValueError("fold name %r identifies %d group tracks" % (name, len(matches)))
            matches[0].fold_state = 1
            folded.append({"name": name, "foldState": int(matches[0].fold_state)})
        return {"folded": folded}

    def _rename(self, args):
        expected_name = str(args.get("expectedName", ""))
        new_name = str(args.get("newName", ""))
        if not expected_name.startswith("ARR-") or not new_name.startswith("ARR-"):
            raise ValueError("rename names must begin ARR-")
        song = self._c_instance.song()
        matches = [
            index
            for index, track in enumerate(list(song.tracks))
            if str(getattr(track, "name", "")) == expected_name
        ]
        if len(matches) != 1:
            raise ValueError("rename expected name must identify exactly one track")
        if any(
            str(getattr(track, "name", "")) == new_name
            for track in list(song.tracks)
        ):
            raise ValueError("rename target name already exists")
        index = matches[0]
        # Re-resolve and re-read immediately before mutating the exact ARR track.
        current = song.tracks[index]
        current_name = str(current.name)
        if current_name != expected_name or not current_name.startswith("ARR-"):
            raise RuntimeError("rename track identity changed before mutation")
        current.name = new_name
        readback = str(song.tracks[index].name)
        if readback != new_name:
            raise RuntimeError("rename read-back did not match requested name")
        return {
            "index": index,
            "expectedName": expected_name,
            "newName": readback,
        }

    def _reset(self):
        song = self._c_instance.song()
        if bool(getattr(song, "is_playing", False)):
            song.stop_playing()
        result = self._delete_tracks_with_prefix({"prefix": "ARR-"})
        result["transportStopped"] = not bool(getattr(song, "is_playing", False))
        return result

    def _track(self, track, index):
        try:
            armed = bool(track.arm)
        except RuntimeError:
            # Live exposes Arm on ordinary tracks but raises when a track-like
            # object has no arm state. A diagnostic dump must remain readable.
            armed = False
        record = {
            "index": index,
            "name": str(getattr(track, "name", "")),
            "canBeArmed": bool(getattr(track, "can_be_armed", False)),
            "isFrozen": bool(getattr(track, "is_frozen", False)),
            "arm": armed,
            "hasAudioInput": bool(getattr(track, "has_audio_input", False)),
            "hasMidiInput": bool(getattr(track, "has_midi_input", False)),
            "mute": bool(getattr(track, "mute", False)),
            "surface": self._surface(track),
            "devices": [
                {
                    "name": str(getattr(device, "name", "")),
                    "className": str(getattr(device, "class_name", "")),
                    "classDisplayName": str(
                        getattr(device, "class_display_name", "")
                    ),
                    "parameters": [
                        {
                            "name": str(getattr(parameter, "name", "")),
                            "originalName": str(
                                getattr(parameter, "original_name", "")
                            ),
                            "value": self._number(getattr(parameter, "value", None)),
                        }
                        for parameter in list(getattr(device, "parameters", []))
                    ],
                }
                for device in list(getattr(track, "devices", []))
            ],
            "clipSlots": [],
        }
        # Group/Main/Return tracks RAISE (not return False) from hasattr and
        # getattr on monitoring/routing properties; a diagnostic dump of a
        # grouped Set must remain readable (first observed at the F8c gate).
        try:
            has_monitoring = hasattr(track, "current_monitoring_state")
        except Exception:
            has_monitoring = False
        if has_monitoring:
            try:
                record["currentMonitoringState"] = int(track.current_monitoring_state)
            except Exception:
                record["currentMonitoringState"] = "unreadable"
        try:
            record["currentInputRouting"] = self._routing(
                getattr(track, "input_routing_type", None)
            )
        except Exception:
            record["currentInputRouting"] = "unreadable"
        try:
            record["currentOutputRouting"] = self._routing(
                getattr(track, "output_routing_type", None)
            )
        except Exception:
            record["currentOutputRouting"] = "unreadable"
        for attribute in (
            "available_input_routing_types",
            "available_output_routing_types",
        ):
            try:
                record[attribute] = [
                    {
                        "displayName": str(getattr(routing, "display_name", "")),
                        "identifier": str(getattr(routing, "identifier", "")),
                    }
                    for routing in list(getattr(track, attribute))
                ]
            except Exception:
                record[attribute] = []
        for slot in list(getattr(track, "clip_slots", [])):
            record["clipSlots"].append({
                "hasClip": bool(getattr(slot, "has_clip", False)),
                "hasStopButton": bool(getattr(slot, "has_stop_button", False)),
                "surface": self._surface(slot),
            })
        return record

    def _browser(self, app):
        try:
            browser = app.browser
            return {
                "surface": self._surface(browser),
                "instruments": self._browser_children(browser.instruments),
                "audioEffects": self._browser_children(browser.audio_effects),
                "midiEffects": self._browser_children(browser.midi_effects),
            }
        except Exception:
            return {"error": traceback.format_exc(limit=2)}

    def _browser_children(self, root):
        records = []
        for child in list(getattr(root, "children", []))[:200]:
            records.append({
                "name": str(getattr(child, "name", "")),
                "isLoadable": bool(getattr(child, "is_loadable", False)),
                "hasChildren": bool(getattr(child, "children", [])),
            })
        return records

    @staticmethod
    def _routing(value):
        return {
            "displayName": str(getattr(value, "display_name", "")),
            "identifier": str(getattr(value, "identifier", "")),
        }

    @staticmethod
    def _surface(value):
        return [name for name in sorted(dir(value)) if not name.startswith("_")]

    @staticmethod
    def _number(value):
        try:
            return float(value)
        except (TypeError, ValueError):
            return None

    @staticmethod
    def _write_result(command_id, result):
        if not command_id or "/" in command_id or "\\" in command_id:
            return
        result_file = os.path.join(RESULTS_DIR, command_id + ".json")
        tmp = result_file + ".tmp"
        with open(tmp, "w", encoding="utf-8") as handle:
            json.dump(result, handle, indent=2, sort_keys=True)
            handle.write("\n")
        os.replace(tmp, result_file)

    def _log(self, message):
        safe_message = str(message)
        for marker in ("Bearer ", "auth.", '"token":'):
            if marker in safe_message:
                safe_message = safe_message.split(marker, 1)[0] + marker + "[REDACTED]"
        safe = "ArrangerObserver: " + safe_message
        try:
            with open(LOG_FILE, "ab") as handle:
                handle.write((safe + "\n").encode("utf-8", "replace"))
        except Exception:
            pass
        try:
            self._c_instance.log_message(safe)
        except Exception:
            pass
