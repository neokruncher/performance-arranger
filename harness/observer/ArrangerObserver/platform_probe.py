"""Disposable state machine for the M0A Live platform proof."""

import os
import time
import traceback

import Live


TRACK_A = "ARR-M0A-Record-A"
TRACK_B = "ARR-M0A-Record-B"
DUPLICATE = "ARR-M0A-Duplicate"
METERS = ((7, 8), (5, 4), (4, 4))
TIMEOUT_TICKS = 200


class PlatformProbe(object):

    def __init__(self, owner, command):
        self._owner = owner
        self._command = command
        self._song = owner._c_instance.song()
        self._command_id = str(command.get("commandId", ""))
        self._state = "setup"
        self._ticks = 0
        self._meter_index = 0
        self._tracks = []
        self._recording_files = []
        self._restore = {}
        self._result = {
            "ok": True,
            "commandId": self._command_id,
            "operation": "platform_probe",
            "observerBuild": owner.build,
            "startedAtUnixMs": int(time.time() * 1000),
            "capabilities": {},
        }

    def advance(self):
        try:
            self._ticks += 1
            method = getattr(self, "_do_" + self._state)
            method()
        except Exception:
            self.finish(traceback.format_exc(limit=8))

    def _do_setup(self):
        song = self._song
        self._restore = {
            "tempo": song.tempo,
            "signature_numerator": song.signature_numerator,
            "signature_denominator": song.signature_denominator,
            "clip_trigger_quantization": song.clip_trigger_quantization,
            "selected_track": song.view.selected_track,
            "arms": [(track, bool(track.arm)) for track in list(song.tracks)
                     if track.can_be_armed],
        }
        song.begin_undo_step()
        song.stop_playing()

        for name in (TRACK_A, TRACK_B):
            song.create_audio_track(len(song.tracks))
            track = song.tracks[-1]
            track.name = name
            track.mute = True
            self._tracks.append(track)

        self._ticks = 0
        self._state = "configure"

    def _do_configure(self):
        song = self._song
        if any(self._routing(track, "Resampling") is None for track in self._tracks):
            if self._ticks > TIMEOUT_TICKS:
                raise RuntimeError("new-track routing dictionaries did not become ready")
            return

        first = self._tracks[0]
        no_input = self._routing(first, "No Input")
        resampling = self._routing(first, "Resampling")
        if no_input is not None:
            first.input_routing_type = no_input
        before = int(first.current_monitoring_state)
        first.current_monitoring_state = 0
        monitor_in = int(first.current_monitoring_state)
        first.current_monitoring_state = 2
        monitor_off = int(first.current_monitoring_state)
        self._result["capabilities"]["monitoring"] = {
            "supported": monitor_in == 0 and monitor_off == 2,
            "initial": before,
            "monitorInReadback": monitor_in,
            "monitorOffReadback": monitor_off,
            "fallback": "dedicated muted Thru track remains mandatory",
        }

        if resampling is None:
            raise RuntimeError("Resampling input routing is unavailable")
        for track in self._tracks:
            routing = self._routing(track, "Resampling")
            if routing is None:
                raise RuntimeError("Resampling input routing disappeared")
            track.input_routing_type = routing
            track.current_monitoring_state = 2

        before_tracks = list(song.tracks)
        source_index = self._track_index(first)
        song.duplicate_track(source_index)
        created = [track for track in list(song.tracks) if track not in before_tracks]
        if len(created) != 1:
            raise RuntimeError("duplicate_track did not create exactly one track")
        duplicate = created[0]
        duplicate.name = DUPLICATE
        duplicate_index = self._track_index_by_exact_name(DUPLICATE)
        if duplicate_index is None:
            raise RuntimeError("duplicated track could not be resolved by name")
        song.delete_track(duplicate_index)
        self._result["capabilities"]["topology"] = {
            "flatNamedTracks": True,
            "duplicateTrack": True,
            "groupCreationSurface": "create_group_track" in dir(song),
            "selected": "flat-named",
        }

        for track in self._tracks:
            track.arm = True
        both_armed = all(bool(track.arm) for track in self._tracks)
        self._result["capabilities"]["concurrentArm"] = {
            "supported": both_armed,
            "exclusiveArmReadback": bool(song.exclusive_arm),
            "preferenceWritableThroughLom": False,
        }
        if not both_armed:
            raise RuntimeError("two test tracks could not remain armed")

        self._q_bar = Live.Song.Quantization.q_bar
        self._state = "start_meter"

    def _do_start_meter(self):
        numerator, denominator = METERS[self._meter_index]
        self._song.stop_playing()
        self._song.signature_numerator = numerator
        self._song.signature_denominator = denominator
        self._song.clip_trigger_quantization = self._q_bar
        length_beats = numerator * 4.0 / denominator
        for track in self._tracks:
            slot = track.clip_slots[0]
            if slot.has_clip:
                slot.delete_clip()
            track.arm = True
            slot.fire(length_beats, self._q_bar)
        self._meter = {
            "numerator": numerator,
            "denominator": denominator,
            "requestedLengthBeats": length_beats,
            "sawBothRecording": False,
        }
        self._ticks = 0
        self._state = "wait_meter"

    def _do_wait_meter(self):
        slots = [track.clip_slots[0] for track in self._tracks]
        if all(bool(slot.is_recording) for slot in slots):
            self._meter["sawBothRecording"] = True
        complete = all(slot.has_clip and not slot.is_recording for slot in slots)
        if complete:
            lengths = [float(slot.clip.length) for slot in slots]
            self._meter["observedLengthBeats"] = lengths
            self._meter["exactLength"] = all(
                abs(length - self._meter["requestedLengthBeats"]) < 0.01
                for length in lengths
            )
            self._meter["supported"] = (
                self._meter["exactLength"] and self._meter["sawBothRecording"]
            )
            for slot in slots:
                path = str(getattr(slot.clip, "file_path", "") or "")
                if path:
                    self._recording_files.append(path)
            self._result.setdefault("meters", []).append(self._meter)
            if not self._meter["supported"]:
                raise RuntimeError("fixed-length/concurrent record proof failed")
            if self._meter_index + 1 < len(METERS):
                for track in self._tracks:
                    track.stop_all_clips()
                    track.clip_slots[0].delete_clip()
                self._meter_index += 1
                self._state = "start_meter"
                self._ticks = 0
                return
            self._state = "queue_scheduled_stop"
            self._ticks = 0
            return
        if self._ticks > TIMEOUT_TICKS:
            raise RuntimeError("fixed-length record timed out")

    def _do_queue_scheduled_stop(self):
        if not all(track.clip_slots[0].is_playing for track in self._tracks):
            if self._ticks > TIMEOUT_TICKS:
                raise RuntimeError("recorded clips did not enter playing state")
            return
        for track in self._tracks:
            track.arm = False
        stop_slots = [track.clip_slots[1] for track in self._tracks]
        if not all(slot.has_stop_button and not slot.has_clip for slot in stop_slots):
            raise RuntimeError("empty Stop Button slots are unavailable")
        self._scheduled_call_beat = float(self._song.current_song_time)
        for slot in stop_slots:
            slot.fire(launch_quantization=self._q_bar)
        self._ticks = 0
        self._state = "wait_scheduled_stop"

    def _do_wait_scheduled_stop(self):
        if all(track.playing_slot_index < 0 for track in self._tracks):
            stopped_beat = float(self._song.current_song_time)
            bar = 4.0
            distance = min(stopped_beat % bar, bar - (stopped_beat % bar))
            self._result["capabilities"]["scheduledStop"] = {
                "supported": distance < 0.15,
                "callBeat": self._scheduled_call_beat,
                "stoppedBeat": stopped_beat,
                "distanceFromBarBeats": distance,
                "operation": "empty Stop Button ClipSlot.fire(q_bar)",
            }
            if distance >= 0.15:
                raise RuntimeError("scheduled stop missed the bar boundary")
            self._ticks = 0
            self._state = "start_immediate"
            return
        if self._ticks > TIMEOUT_TICKS:
            raise RuntimeError("scheduled stop timed out")

    def _do_start_immediate(self):
        slot = self._tracks[0].clip_slots[0]
        slot.fire()
        self._ticks = 0
        self._state = "wait_immediate_play"

    def _do_wait_immediate_play(self):
        slot = self._tracks[0].clip_slots[0]
        if slot.is_playing:
            self._immediate_call_beat = float(self._song.current_song_time)
            slot.stop()
            self._ticks = 0
            self._state = "wait_immediate_stop"
            return
        if self._ticks > TIMEOUT_TICKS:
            raise RuntimeError("clip did not restart for immediate-stop probe")

    def _do_wait_immediate_stop(self):
        track = self._tracks[0]
        slot = track.clip_slots[0]
        if not slot.is_playing:
            stopped_beat = float(self._song.current_song_time)
            latency = stopped_beat - self._immediate_call_beat
            self._result["capabilities"]["immediateStop"] = {
                "supported": latency < 0.5,
                "selectedOperation": "ClipSlot.stop",
                "callBeat": self._immediate_call_beat,
                "stoppedBeat": stopped_beat,
                "latencyBeats": latency,
                "playingSlotIndexReadback": int(track.playing_slot_index),
            }
            if latency >= 0.5:
                raise RuntimeError("immediate stop latency was too large")
            self.finish()
            return
        if self._ticks > 3:
            self._result["capabilities"]["clipSlotStop"] = {
                "supported": False,
                "slotIsPlaying": bool(slot.is_playing),
                "playingSlotIndex": int(track.playing_slot_index),
            }
            self._clip_stop_call_beat = float(self._song.current_song_time)
            slot.clip.stop()
            self._ticks = 0
            self._state = "wait_clip_stop"

    def _do_wait_clip_stop(self):
        track = self._tracks[0]
        slot = track.clip_slots[0]
        if not slot.is_playing:
            stopped_beat = float(self._song.current_song_time)
            latency = stopped_beat - self._clip_stop_call_beat
            self._result["capabilities"]["immediateStop"] = {
                "supported": latency < 0.5,
                "selectedOperation": "Clip.stop",
                "callBeat": self._clip_stop_call_beat,
                "stoppedBeat": stopped_beat,
                "latencyBeats": latency,
                "playingSlotIndexReadback": int(track.playing_slot_index),
            }
            if latency >= 0.5:
                raise RuntimeError("Clip.stop latency was too large")
            self.finish()
            return
        if self._ticks > 3:
            self._result["capabilities"]["clipStop"] = {
                "supported": False,
                "slotIsPlaying": bool(slot.is_playing),
                "playingSlotIndex": int(track.playing_slot_index),
            }
            self._track_stop_call_beat = float(self._song.current_song_time)
            track.stop_all_clips(False)
            self._ticks = 0
            self._state = "wait_track_stop"

    def _do_wait_track_stop(self):
        track = self._tracks[0]
        slot = track.clip_slots[0]
        if track.playing_slot_index < 0 or not slot.is_playing:
            stopped_beat = float(self._song.current_song_time)
            latency = stopped_beat - self._track_stop_call_beat
            self._result["capabilities"]["immediateStop"] = {
                "supported": latency < 0.5,
                "selectedOperation": "Track.stop_all_clips(False)",
                "callBeat": self._track_stop_call_beat,
                "stoppedBeat": stopped_beat,
                "latencyBeats": latency,
                "slotIsPlayingReadback": bool(slot.is_playing),
                "playingSlotIndexReadback": int(track.playing_slot_index),
            }
            if latency >= 0.5:
                raise RuntimeError("track immediate-stop latency was too large")
            self.finish()
            return
        if self._ticks > 10:
            raise RuntimeError("no tested immediate stop operation completed")

    def finish(self, error=None):
        try:
            try:
                self._cleanup()
            except Exception:
                cleanup_error = traceback.format_exc(limit=6)
                error = (error + "\n" + cleanup_error) if error else cleanup_error
            self._result["finishedAtUnixMs"] = int(time.time() * 1000)
            self._result["recordingFiles"] = list(dict.fromkeys(self._recording_files))
            if error:
                self._result["ok"] = False
                self._result["error"] = error
            self._owner._write_result(self._command_id, self._result)
        finally:
            self._owner._active = None

    def _cleanup(self):
        song = self._song
        try:
            song.stop_playing()
        except Exception:
            pass
        for name in (DUPLICATE, TRACK_B, TRACK_A):
            try:
                index = self._track_index_by_exact_name(name)
                if index is not None and str(song.tracks[index].name).startswith("ARR-"):
                    song.delete_track(index)
            except Exception:
                self._owner._log("cleanup could not remove %s" % name)
        for track, arm in self._restore.get("arms", []):
            try:
                track.arm = arm
            except Exception:
                pass
        for attribute in (
            "tempo",
            "signature_numerator",
            "signature_denominator",
            "clip_trigger_quantization",
        ):
            try:
                setattr(song, attribute, self._restore[attribute])
            except Exception:
                pass
        try:
            song.view.selected_track = self._restore["selected_track"]
        except Exception:
            pass
        try:
            song.end_undo_step()
        except Exception:
            pass
        for file_path in list(dict.fromkeys(self._recording_files)):
            try:
                if file_path and os.path.isfile(file_path):
                    os.remove(file_path)
            except Exception:
                self._owner._log("cleanup could not remove recording %r" % file_path)

    def _track_index(self, wanted):
        for index, track in enumerate(list(self._song.tracks)):
            if track == wanted:
                return index
        raise RuntimeError("test track identity disappeared")

    def _track_index_by_exact_name(self, name):
        matches = [
            index for index, track in enumerate(list(self._song.tracks))
            if str(track.name) == name
        ]
        if len(matches) > 1:
            raise RuntimeError("test track name is not unique: %s" % name)
        return matches[0] if matches else None

    @staticmethod
    def _routing(track, display_name):
        for routing in list(track.available_input_routing_types):
            if str(routing.display_name) == display_name:
                return routing
        return None
