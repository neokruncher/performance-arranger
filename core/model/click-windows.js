// Maintainer, 2026-09-18: where the capture click sounds, decided once. The runtime
// (core/sched/state-machine.js) drives Live's metronome from these windows in
// beats; the editor draws them on its "Capture click" lane and the HUD's song
// map on its Click row, both in bars. One function, so the three agree.
//
// A capture passage is a run of touching or overlapping RECs. The modes:
//   off          nothing;
//   leadIn       the bar before each passage, silent through the take;
//   firstRecord  the bar before the Song's first passage and through it, then
//                nothing — later takes are recorded over what already plays;
//   allRecords   the bar before every passage and through it;
//   always       the whole Song.
// A CLICK block (`forced`) adds its own bars whatever the mode says, exactly
// where it sits: no lead-in bar of its own.
//
// `records` carry `active`: a REC whose take is already stored, or that sits
// behind an unreleased hold, still counts for WHICH passage is the first, but
// a passage with nothing left to record opens no window.

function merged(intervals, epsilon) {
  const sorted = [...intervals].sort((left, right) => left.start - right.start || left.end - right.end);
  const out = [];
  for (const interval of sorted) {
    const previous = out.at(-1);
    if (previous && interval.start <= previous.end + epsilon) {
      previous.end = Math.max(previous.end, interval.end);
      previous.active = previous.active || interval.active;
    } else {
      out.push({ ...interval });
    }
  }
  return out;
}

/**
 * @param {object} input
 * @param {string} input.mode one of CAPTURE_METRONOME_MODES
 * @param {{ start: number, end: number, active?: boolean }[]} [input.records]
 *   each REC's own span, end exclusive, in bars or beats
 * @param {{ start: number, end: number }[]} [input.forced] CLICK blocks, same unit
 * @param {number} [input.leadIn] one bar, in that unit
 * @param {{ start: number, end: number }} [input.song] the whole Song, for `always`
 * @param {number} [input.epsilon] how close two spans must be to touch
 * @returns {{ start: number, end: number }[]} sorted, non-overlapping windows
 */
export function clickWindows({
  mode, records = [], forced = [], leadIn = 1, song, epsilon = 0,
}) {
  const passages = merged(records.map((record) => ({
    start: record.start, end: record.end, active: record.active !== false,
  })), epsilon);
  const windows = [];
  const open = (passage, through) => {
    if (!passage?.active) return;
    windows.push({ start: passage.start - leadIn, end: through ? passage.end : passage.start });
  };
  if (mode === 'leadIn') passages.forEach((passage) => open(passage, false));
  else if (mode === 'firstRecord') open(passages[0], true);
  else if (mode === 'allRecords') passages.forEach((passage) => open(passage, true));
  else if (mode === 'always' && song && song.end > song.start) windows.push({ ...song });
  for (const block of forced) {
    if (block.end > block.start) windows.push({ start: block.start, end: block.end });
  }
  return merged(windows.map((window) => ({ ...window, active: true })), epsilon)
    .map(({ start, end }) => ({ start, end }));
}
