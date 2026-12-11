// S4c (2026-09-14): does a downloaded Arranger.amxd still run?
//
// Hypothesis. A browser download marks the file `com.apple.quarantine`, and
// a Finder copy into the User Library keeps the mark. With that mark on the
// installed device, the committed Demo template still loads the Arranger, and
// its embedded Node runtime starts and answers /provenance with the staged
// runtime's hash. Nothing offline answers it: whether Live, Max or Gatekeeper
// treats a quarantined device, or the payload Max extracts from it, any
// differently is undocumented.
//
// Why the installed file and not a copy: the observer's load_device copies
// the requested bytes onto the indexed file, and a copy does not carry
// extended attributes, so loading a quarantined copy would test nothing. The
// mark is added to the installed file (its bytes, and so doctor's hashes, do
// not change) and removed in a finally, whatever happens.
//
// usage: node harness/live/quarantine-probe.mjs
//   Requires stopped Live and an unlocked screen. Writes
//   harness/out/s4c-quarantine.json; exits 0 when the quarantined device ran,
//   1 when it did not, 2 when the run itself failed.
import { execFile } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { promisify } from 'node:util';
import { REPO_ROOT } from './config.mjs';
import { assertScreenUnlocked, liveIsRunning } from './process.mjs';
import { CASES, openCase } from './template-portability-probe.mjs';
import { arrangerStagingPaths, resolveUserLibrary } from './user-library.mjs';

const run = promisify(execFile);
export const ARTIFACT = path.join(REPO_ROOT, 'harness', 'out', 's4c-quarantine.json');
const QUARANTINE = 'com.apple.quarantine';

/** The value Safari writes: flags;hex seconds;agent;event id. */
export function quarantineValue(unixSeconds = Math.floor(Date.now() / 1000)) {
  return `0083;${unixSeconds.toString(16)};Safari;`;
}

async function readQuarantine(file) {
  try {
    return (await run('xattr', ['-p', QUARANTINE, file])).stdout.trim();
  } catch {
    return null;
  }
}

async function firewall() {
  try {
    return (await run('/usr/libexec/ApplicationFirewall/socketfilterfw', ['--getglobalstate'])).stdout.trim();
  } catch (error) {
    return `unreadable: ${error?.message ?? error}`;
  }
}

export async function runQuarantineProbe() {
  await assertScreenUnlocked('the quarantine probe');
  if (await liveIsRunning()) throw new Error('BLOCKED: the quarantine probe requires stopped Live');
  const { device } = arrangerStagingPaths(await resolveUserLibrary());
  if (await readQuarantine(device) !== null) {
    throw new Error(`BLOCKED: the installed device is already quarantined: ${device}`);
  }
  const demo = CASES.find(({ id }) => id === 'demo');
  const artifact = {
    schemaVersion: 1,
    artifact: 'S4c-quarantine',
    producedAt: new Date().toISOString(),
    commit: (await run('git', ['rev-parse', 'HEAD'], { cwd: REPO_ROOT })).stdout.trim(),
    device,
    firewall: await firewall(),
  };
  await run('xattr', ['-w', QUARANTINE, quarantineValue(), device]);
  try {
    artifact.markedWith = await readQuarantine(device);
    if (!artifact.markedWith) throw new Error('BLOCKED: the quarantine mark did not stick');
    artifact.result = await openCase(demo, {
      // Does the payload Max extracted from the quarantined device carry it?
      beforeQuit: async ({ evidence }) => ({
        extractedModuleQuarantine: evidence.provenance?.module
          ? await readQuarantine(evidence.provenance.module)
          : null,
        installedStillMarked: await readQuarantine(device),
      }),
    });
  } finally {
    await run('xattr', ['-d', QUARANTINE, device]).catch(() => {});
    artifact.unmarked = await readQuarantine(device) === null;
  }
  artifact.ok = Boolean(artifact.result?.ok && artifact.unmarked);
  await mkdir(path.dirname(ARTIFACT), { recursive: true });
  await writeFile(ARTIFACT, `${JSON.stringify(artifact, null, 2)}\n`);
  return artifact;
}

if (process.argv[1] === new URL(import.meta.url).pathname) {
  try {
    const artifact = await runQuarantineProbe();
    process.stdout.write(`${artifact.ok ? 'ok' : 'FAIL'} | marked ${artifact.markedWith} | runtime `
      + `${artifact.result?.evidence?.provenance?.sha256?.slice(0, 16) ?? 'none'} | `
      + `${artifact.result?.reasons?.join('; ') || 'no reasons'} | unmarked ${artifact.unmarked}\n`
      + `artifact: ${path.relative(REPO_ROOT, ARTIFACT)}\n`);
    if (!artifact.ok) process.exitCode = 1;
  } catch (error) {
    process.stderr.write(`${error?.stack ?? error}\n`);
    process.exitCode = 2;
  }
}
