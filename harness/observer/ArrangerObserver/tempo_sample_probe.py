"""Sample Live tempo independently on Remote Script display ticks."""

import time
import traceback


class TempoSampleProbe(object):

    def __init__(self, owner, command):
        self._owner = owner
        self._song = owner._c_instance.song()
        self._command_id = str(command.get("commandId", ""))
        args = command.get("args", {})
        self._interval_ms = int(args.get("intervalMs", 100))
        self._duration_ms = int(args.get("durationMs", 10000))
        if self._interval_ms != 100:
            raise ValueError("tempo sampling interval must be exactly 100 ms")
        if self._duration_ms < 100 or self._duration_ms > 40000:
            raise ValueError("tempo sampling duration must be between 100 and 40000 ms")
        self._started_monotonic = time.monotonic()
        self._next_sample = self._started_monotonic
        self._samples = []
        self._result = {
            "ok": True,
            "commandId": self._command_id,
            "operation": "sample_tempo",
            "observerBuild": owner.build,
            "intervalMs": self._interval_ms,
            "durationMs": self._duration_ms,
            "startedAtUnixMs": int(time.time() * 1000),
        }

    def advance(self):
        try:
            now = time.monotonic()
            if now >= self._next_sample:
                self._samples.append({
                    "observedAtUnixMs": int(time.time() * 1000),
                    "tempo": float(self._song.tempo),
                    "songTimeBeats": float(self._song.current_song_time),
                    "isPlaying": bool(self._song.is_playing),
                })
                self._next_sample = now + self._interval_ms / 1000.0
            elapsed_ms = (now - self._started_monotonic) * 1000.0
            if elapsed_ms >= self._duration_ms:
                self.finish()
        except Exception:
            self.finish(traceback.format_exc(limit=8))

    def finish(self, error=None):
        try:
            self._result["finishedAtUnixMs"] = int(time.time() * 1000)
            self._result["samples"] = self._samples
            if error:
                self._result["ok"] = False
                self._result["error"] = error
            self._owner._write_result(self._command_id, self._result)
        finally:
            self._owner._active = None
