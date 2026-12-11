// Screenshots and a video of the Demo's Two-Five Vamp on the performer screen
// and in the editor, for the user guide (maintainer, 2026-12-11: "just the browser
// window and not the other tabs").
//
//   node tools/capture-demo-media.mjs
//
// No Live: the recorded rehearsal stream of the Demo show
// (hud/test/rehearsal/demo.stream.json, the real engine on FakeLive) is
// replayed into the real performer page at the Song's own tempo, in a headless
// browser, so the pictures hold the page and nothing else. Writes docs/media/.
// The video needs ffmpeg for the .mp4 and .gif; without it the .webm is kept.
import { execFile } from 'node:child_process';
import { mkdir, readFile, readdir, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { chromium } from 'playwright';
import { templateDemoShow } from '../core/fixtures/demo-template.js';
import { createHudView } from '../hud/event-contract.js';
import { startFakeEventServer } from '../hud/test/fake-event-server.mjs';
import { rehearsalGoldenUrl } from '../hud/test/rehearsal/record-stream.mjs';

const run = promisify(execFile);
const OUT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'docs', 'media');
const SONG_ID = 'two-five-vamp';
const SIZE = { width: 1280, height: 720 };
// Stills: a name and the Song beat (0 = the count-in's first beat) to take it at.
const STILLS = [
  ['vamp-1-count-in', 2],
  ['vamp-2-recording-drums', 7],
  ['vamp-3-recording-bass', 23],
  ['vamp-4-recording-keys', 39],
  ['vamp-5-guitar-solo', 58],
];
const EPS = 1e-7;
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// The runtime follows every event with a hudState frame built from the live
// performance (runtime-main performanceHudState): which Song and tempo, and
// the Part with the playhead's anchors. Rebuild those fields from the stream
// and the plan; without the tempo the page's beat clock does not run.
function hudStates(plan) {
  let map = null;
  let song = null;
  let firstPartBeat = null;
  let partId = null;
  return (event) => {
    if (event.type === 'songMap') {
      map = event.songMap;
      song = plan.songs.find(({ id }) => id === map.songId) ?? null;
      firstPartBeat = null;
      partId = null;
    }
    if (!map || !song) return null;
    const barBeats = map.barBeats > 0 ? map.barBeats : 4;
    if (event.type === 'state' && event.state === 'CountIn') {
      firstPartBeat = (Math.ceil(event.beat / barBeats - EPS) + (event.countInBars ?? 1)) * barBeats;
      partId = map.parts[0]?.id ?? null;
    }
    if (event.type === 'position') partId = event.partId;
    if (event.type === 'state' && event.state === 'Running' && event.partId) partId = event.partId;
    const index = Math.max(0, map.parts.findIndex(({ id }) => id === partId));
    const part = map.parts[index];
    const next = map.parts[index + 1];
    const startBeat = Number.isFinite(firstPartBeat) ? firstPartBeat + (part.startBar - 1) * barBeats : null;
    return {
      type: 'hudState',
      beat: event.beat,
      state: {
        show: {
          index: plan.songs.indexOf(song) + 1, total: plan.songs.length,
          song: song.name, songId: song.id, bpm: song.bpm,
        },
        part: {
          name: part.name,
          bars: part.bars,
          bar: startBeat === null || event.beat < startBeat
            ? 0 : Math.min(part.bars, Math.floor((event.beat - startBeat) / barBeats) + 1),
          index,
          startBeat,
          nextName: next?.name ?? null,
          nextBars: next?.bars ?? null,
        },
      },
    };
  };
}

const show = templateDemoShow();
const song = show.songs.find(({ id }) => id === SONG_ID);
const { events } = JSON.parse(await readFile(rehearsalGoldenUrl('demo'), 'utf8'));
const first = events.findIndex((event) => event.type === 'showState' && event.to === SONG_ID);
const last = events.findIndex((event, index) => index > first && event.type === 'showState' && event.state === 'Holding');
if (first < 0 || last < 0) throw new Error(`the Demo recording does not hold ${SONG_ID}`);
const startBeat = events[first].beat;
const msPerBeat = 60_000 / song.bpm;

await rm(OUT, { recursive: true, force: true });
await mkdir(OUT, { recursive: true });
const eventServer = await startFakeEventServer({ plan: show, catalogueFromPlan: true });
const browser = await chromium.launch();
try {
  // The editor, on this Song.
  const editor = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  await editor.goto(eventServer.editorBootstrapUrl);
  await editor.locator('[data-testid="editor-connection"][data-connected="true"]').waitFor();
  await editor.getByText(song.name, { exact: true }).first().click();
  await editor.getByTestId(`part-tab-${song.parts.at(-1).id}`).click();
  await delay(400);
  await editor.screenshot({ path: path.join(OUT, 'vamp-editor.png') });
  await editor.close();

  // The performer screen, recorded while the Song plays.
  const context = await browser.newContext({ viewport: SIZE, recordVideo: { dir: OUT, size: SIZE } });
  const page = await context.newPage();
  await page.goto(eventServer.bootstrapUrl);
  await page.locator('[data-testid="connection"][data-connected="true"]').waitFor();
  const supplement = hudStates(show);
  const publish = (event) => {
    eventServer.publishHud(event);
    const frame = supplement(event);
    if (frame) eventServer.publishHud(frame);
  };
  publish({ type: 'hudState', beat: 0, state: createHudView() });
  for (const event of events.slice(0, first)) publish(event);
  await delay(300);

  const startedAt = Date.now();
  // A steady transport clock, as Live's own is: the page interpolates between samples.
  eventServer.publishTransportClock({ beat: startBeat, discontinuity: 'capture start' });
  const clock = setInterval(() => eventServer.publishTransportClock({
    beat: startBeat + (Date.now() - startedAt) / msPerBeat,
  }), 250);
  const stills = [...STILLS];
  const until = async (beat) => {
    const wait = startedAt + (beat - startBeat) * msPerBeat - Date.now();
    if (wait > 0) await delay(wait);
  };
  for (const event of events.slice(first, last + 1)) {
    while (stills.length && startBeat + stills[0][1] <= event.beat) {
      const [name, beat] = stills.shift();
      await until(startBeat + beat);
      await page.screenshot({ path: path.join(OUT, `${name}.png`) });
    }
    await until(event.beat);
    publish(event);
  }
  clearInterval(clock);
  await delay(1_500);
  await page.screenshot({ path: path.join(OUT, 'vamp-6-continue.png') });
  const seconds = (Date.now() - startedAt) / 1000;
  await context.close();

  const webm = (await readdir(OUT)).find((name) => name.endsWith('.webm'));
  const video = path.join(OUT, 'vamp.webm');
  await rename(path.join(OUT, webm), video);
  try {
    await run('ffmpeg', ['-y', '-i', video, '-an', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-crf', '26',
      '-movflags', '+faststart', path.join(OUT, 'vamp.mp4')]);
    await run('ffmpeg', ['-y', '-i', video, '-vf',
      'fps=6,scale=720:-1:flags=lanczos,split[a][b];[a]palettegen=max_colors=64[p];[b][p]paletteuse=dither=none',
      path.join(OUT, 'vamp.gif')]);
    await rm(video);
  } catch (error) {
    console.error(`ffmpeg did not run (${error.code ?? error.message}); kept vamp.webm`);
  }
  console.log(`${song.name}: ${seconds.toFixed(1)} s recorded; wrote ${(await readdir(OUT)).sort().join(', ')}`);
} finally {
  await browser.close();
  await eventServer.close();
}
