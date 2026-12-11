import { keyLabel } from '../model/key.js';

const LABELS = Object.freeze({
  recordLoop: 'RECORD',
  playLoop: 'PLAY',
  overdubLoop: 'OVERDUB',
  stopLoop: 'STOP',
  monitorOn: 'MONITOR ON',
  monitorOff: 'MONITOR OFF',
  launchClip: 'LAUNCH',
  stopAsset: 'STOP ASSET',
  triggerOneShot: 'TRIGGER',
  setParam: 'SET',
  rampParam: 'RAMP',
  cue: 'CUE',
  setKey: 'KEY',
  holdAtEnd: 'HOLD',
  continueToNext: 'CONTINUE',
  metronome: 'CLICK',
});

function eventTarget(event) {
  if (event.key) return keyLabel(event.key);
  return event.loop ?? event.asset ?? event.target ?? event.source ?? event.text ?? '';
}

export function compileWarnings(parts) {
  return parts.flatMap((part) => part.events.map((event) => {
    const requestedBar = event.songBar - event.warningBars;
    const clamped = requestedBar < 1;
    return {
      bar: Math.max(1, requestedBar),
      text: `${LABELS[event.kind]} ${eventTarget(event)}`.trim(),
      partId: part.id,
      actionId: event.actionId,
      clamped,
    };
  }));
}
