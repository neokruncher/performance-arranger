export const LOOKAHEAD_BEATS = 2;
export const EPSILON_BEATS = 1e-9;
// Series OD (2026-09-30): the session-record switch is an immediate write, so
// it is thrown this far ahead of the bar line (10 ms at 120 BPM) — the
// downbeat note is in, and a note on the window's last downbeat belongs to
// the loop's next cycle, which the on-write already caught.
export const OVERDUB_SWITCH_LEAD_BEATS = 0.02;
