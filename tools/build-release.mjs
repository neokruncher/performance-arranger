// Builds the zip a musician downloads from a GitHub Release:
//
//   npm run release:zip      ->  harness/out/release/Performance-Arranger-vX.Y.Z.zip
//
// Holds the device built from this checkout, the template folder, the
// licence and third-party notices, and a short "read me first". Run it from
// a clean checkout of the tagged commit.
import { execFile } from 'node:child_process';
import { cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const run = promisify(execFile);
const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const { version } = JSON.parse(await readFile(path.join(ROOT, 'package.json'), 'utf8'));
const name = `Performance-Arranger-v${version}`;
const out = path.join(ROOT, 'harness', 'out', 'release');
const stage = path.join(out, name);

await run('npm', ['run', '-s', 'build:device'], { cwd: ROOT });
await rm(out, { recursive: true, force: true });
await mkdir(stage, { recursive: true });
await cp(path.join(ROOT, 'device', 'Arranger.amxd'), path.join(stage, 'Arranger.amxd'));
await cp(path.join(ROOT, 'LICENSE'), path.join(stage, 'LICENSE.txt'));
await cp(path.join(ROOT, 'THIRD_PARTY_NOTICES.md'), path.join(stage, 'THIRD_PARTY_NOTICES.md'));
// Tracked template files only: never a take recorded on this machine.
const { stdout } = await run('git', ['ls-files', '-z', 'template'], { cwd: ROOT });
for (const file of stdout.split('\0').filter(Boolean)) {
  const to = path.join(stage, file);
  await mkdir(path.dirname(to), { recursive: true });
  await cp(path.join(ROOT, file), to);
}
await writeFile(path.join(stage, 'READ ME FIRST.txt'), `Performance Arranger v${version}, for Ableton Live

1. In Live, open Settings > Library and note the "Location of User Library".
2. Put Arranger.amxd in that folder at:
     User Library/Max for Live Devices/Arranger/Arranger.amxd
3. Keep the "template" folder anywhere, and open
     template/Performance Arranger Demo.als

The full user guide:
https://github.com/neokruncher/performance-arranger/blob/main/docs/user-guide.md

Needs a Mac and Ableton Live 12.4 or later with Max for Live.
`);
await run('zip', ['-r', '-q', '-X', `${name}.zip`, name, '-x', '*.DS_Store', '*.gitkeep'], { cwd: out });
console.log(path.join(out, `${name}.zip`));
