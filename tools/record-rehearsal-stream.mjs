import { writeFile } from 'node:fs/promises';
import process from 'node:process';
import {
  REHEARSAL_SHOW_NAMES,
  recordShowHudStream,
  rehearsalGoldenUrl,
} from '../hud/test/rehearsal/record-stream.mjs';

// Regenerates the committed golden HUD event streams for the shipped shows:
//   node tools/record-rehearsal-stream.mjs           (print summary only)
//   node tools/record-rehearsal-stream.mjs --write   (rewrite the fixtures)
// Only regenerate after an INTENDED behavior change, and review the diff —
// the goldens are the reference the rehearsal tests compare against.

const write = process.argv.includes('--write');
const requested = process.argv.filter((argument) => REHEARSAL_SHOW_NAMES.includes(argument));
const names = requested.length ? requested : REHEARSAL_SHOW_NAMES;

for (const name of names) {
  const stream = await recordShowHudStream(name);
  const counts = new Map();
  for (const event of stream.events) {
    counts.set(event.type, (counts.get(event.type) ?? 0) + 1);
  }
  const summary = [...counts.entries()].map(([type, count]) => `${type}×${count}`).join(' ');
  console.log(`${name}: ${stream.events.length} events, final beat ${
    stream.events.at(-1)?.beat} — ${summary}`);
  if (write) {
    await writeFile(rehearsalGoldenUrl(name), `${JSON.stringify(stream, null, 2)}\n`);
    console.log(`  wrote ${rehearsalGoldenUrl(name).pathname}`);
  }
}
if (!write) console.log('(dry run — pass --write to update the goldens)');
