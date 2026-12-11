"""KR handover timing: when do input-routing and selection changes land on Live?

The maintainer at the rig (2026-09-15): a MIDI Source's input opens a bar early because
a gate write through Node -> Max -> Live took about a quarter second, so two
kits sound for that bar. This probe is the stopwatch inside Live. For its whole
duration it
  - logs every display tick (wall clock and song beat), so the Remote Script's
    own wake-up interval is measured;
  - listens to input_routing_type on the named ARR- tracks and to the selected
    track, stamping each change with song beat and wall clock the moment Live
    reports it (the Max bridge's writes land here too);
  - performs its own scheduled changes from inside Live: at the last tick
    before each target beat (`predict`) or the first tick at or after it.

Only ARR- tracks are touched: their input routing (All Ins / No Input) and the
song's selected track.
"""

import time
import traceback


MAX_DURATION_MS = 240000
INPUT_VALUES = ("All Ins", "No Input")


class HandoverTimingProbe(object):

    def __init__(self, owner, command):
        self._owner = owner
        self._song = owner._c_instance.song()
        self._command_id = str(command.get("commandId", ""))
        args = command.get("args", {})
        names = [str(name) for name in args.get("tracks", [])]
        if len(names) < 2 or any(not name.startswith("ARR-") for name in names):
            raise ValueError("handover timing needs at least two ARR- tracks")
        self._duration_ms = int(args.get("durationMs", 0))
        if self._duration_ms < 1000 or self._duration_ms > MAX_DURATION_MS:
            raise ValueError("handover timing duration must be between 1000 and %d ms" % MAX_DURATION_MS)
        self._predict = bool(args.get("predict", True))
        self._tracks = {}
        for name in names:
            matches = [track for track in list(self._song.tracks) if str(track.name) == name]
            if len(matches) != 1:
                raise ValueError("handover timing track %r matched %d tracks" % (name, len(matches)))
            self._tracks[name] = matches[0]
        self._schedule = []
        for item in args.get("schedule", []):
            kind = str(item.get("kind", ""))
            track = str(item.get("track", ""))
            if track not in self._tracks:
                raise ValueError("scheduled change names an unwatched track %r" % track)
            if kind == "input" and str(item.get("value", "")) not in INPUT_VALUES:
                raise ValueError("scheduled input value must be All Ins or No Input")
            if kind not in ("input", "select"):
                raise ValueError("scheduled change kind must be input or select")
            self._schedule.append({
                "id": str(item.get("id", "")),
                "kind": kind,
                "track": track,
                "value": str(item.get("value", track)),
                "beat": float(item.get("beat")),
            })
        self._schedule.sort(key=lambda item: item["beat"])
        self._ticks = []
        self._events = []
        self._performed = []
        self._listeners = []
        for name, track in self._tracks.items():
            callback = self._input_listener(name, track)
            track.add_input_routing_type_listener(callback)
            self._listeners.append(("input", track, callback))
        select_callback = self._select_listener
        self._song.view.add_selected_track_listener(select_callback)
        self._listeners.append(("select", self._song.view, select_callback))
        self._started_monotonic = time.monotonic()
        self._result = {
            "ok": True,
            "commandId": self._command_id,
            "operation": "handover_timing",
            "observerBuild": owner.build,
            "startedAtUnixMs": time.time() * 1000.0,
            "startedAtBeat": float(self._song.current_song_time),
            "tempo": float(self._song.tempo),
            "predict": self._predict,
            "tracks": names,
        }

    def _stamp(self):
        return {
            "unixMs": time.time() * 1000.0,
            "beat": float(self._song.current_song_time),
        }

    def _input_listener(self, name, track):
        def callback():
            try:
                event = self._stamp()
                event.update({
                    "kind": "input",
                    "track": name,
                    "value": str(track.input_routing_type.display_name),
                })
                self._events.append(event)
            except Exception:
                self._result.setdefault("listenerErrors", []).append(traceback.format_exc(limit=4))
        return callback

    def _select_listener(self):
        try:
            event = self._stamp()
            selected = self._song.view.selected_track
            event.update({"kind": "select", "track": str(selected.name), "value": str(selected.name)})
            self._events.append(event)
        except Exception:
            self._result.setdefault("listenerErrors", []).append(traceback.format_exc(limit=4))

    def _tick_beats(self):
        deltas = [
            later["beat"] - earlier["beat"]
            for earlier, later in zip(self._ticks[-21:], self._ticks[-20:])
            if later["beat"] > earlier["beat"]
        ]
        if not deltas:
            return 0.0
        deltas.sort()
        return deltas[len(deltas) // 2]

    def _perform(self, item, tick):
        track = self._tracks[item["track"]]
        if item["kind"] == "input":
            choices = [
                routing for routing in list(track.available_input_routing_types)
                if str(routing.display_name) == item["value"]
            ]
            if len(choices) != 1:
                raise RuntimeError("input routing %r matched %d choices" % (item["value"], len(choices)))
            track.input_routing_type = choices[0]
        else:
            self._song.view.selected_track = track
        performed = self._stamp()
        performed.update({"id": item["id"], "tickBeat": tick["beat"], "targetBeat": item["beat"]})
        self._performed.append(performed)

    def advance(self):
        try:
            tick = self._stamp()
            self._ticks.append(tick)
            lead = self._tick_beats() if self._predict else 0.0
            while self._schedule and tick["beat"] + lead >= self._schedule[0]["beat"]:
                self._perform(self._schedule.pop(0), tick)
            if (time.monotonic() - self._started_monotonic) * 1000.0 >= self._duration_ms:
                self.finish()
        except Exception:
            self.finish(traceback.format_exc(limit=8))

    def finish(self, error=None):
        try:
            for kind, subject, callback in self._listeners:
                try:
                    if kind == "input" and subject.input_routing_type_has_listener(callback):
                        subject.remove_input_routing_type_listener(callback)
                    if kind == "select" and subject.selected_track_has_listener(callback):
                        subject.remove_selected_track_listener(callback)
                except Exception:
                    pass
            self._result["finishedAtUnixMs"] = time.time() * 1000.0
            self._result["ticks"] = self._ticks
            self._result["events"] = self._events
            self._result["performed"] = self._performed
            self._result["unperformed"] = self._schedule
            if error:
                self._result["ok"] = False
                self._result["error"] = error
            self._owner._write_result(self._command_id, self._result)
        finally:
            self._owner._active = None
