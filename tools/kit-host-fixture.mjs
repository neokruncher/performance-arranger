import { KIT_HOST_TRACK } from '../core/adapter/kit-host-variations.js';

// K1 (2026-09-15): the canonical Set carries `Kit Host`, a Live-saved copy of
// the Drum Machine Selector Kit. The conformance block recalls its nine
// variations against KIT_HOST_VARIATIONS, so those values must be the Set's
// own, never typed by hand.
export function kitHostSnapshots(xml, trackName = KIT_HOST_TRACK) {
  const nameAt = xml.indexOf(`<EffectiveName Value="${trackName}" />`);
  if (nameAt < 0) return null;
  const trackStart = xml.lastIndexOf('<MidiTrack ', nameAt);
  const trackEnd = xml.indexOf('</MidiTrack>', nameAt);
  const track = xml.slice(trackStart, trackEnd);
  const deviceAt = track.search(/<(DrumGroupDevice|InstrumentGroupDevice) Id=/u);
  const className = track.slice(deviceAt + 1).match(/^\w+/u)[0];
  const snapshotsStart = track.indexOf('<MacroSnapshots>', deviceAt);
  const snapshotsEnd = track.indexOf('</MacroSnapshots>', snapshotsStart);
  const snapshots = [...track.slice(snapshotsStart, snapshotsEnd).matchAll(/<MacroSnapshot Id="\d+">([\s\S]*?)<\/MacroSnapshot>/gu)]
    .map(([, body]) => ({
      name: body.match(/<SnapshotName Value="([^"]*)"/u)[1],
      macroValues: [...body.matchAll(/<MacroValues\.(\d+) Value="([^"]*)"/gu)]
        .sort((left, right) => Number(left[1]) - Number(right[1]))
        .map(([, , value]) => Number(value)),
    }));
  return { className, snapshots, track };
}
