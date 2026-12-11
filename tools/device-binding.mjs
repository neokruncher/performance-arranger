// G2 (2026-09-16): what a human sign-off is actually about. Since 2026-12-09
// there are no sign-off files (the maintainer's rig walk is recorded in the commit it
// covers); gate-stamps.mjs uses this module to judge a stamp by the runtime
// and bridge a container carries. The history below explains why.
//
// V1c bound every sign-off to `device/Arranger.amxd`'s sha256, because on
// 2026-09-06 `verify:release` exited 0 with G2/G3/G4 all "accepted" while the
// records were two days old and certified a device they had never seen. That
// binding was right and it stays. What it was too coarse to say is WHICH
// change invalidates a walk.
//
// A frozen container carries three things: the patcher Max draws, the server
// runtime, and the v8 bridge. When the maintainer walks the rig he is judging the code —
// whether his playing was recorded, whether Panic left him audible, whether
// the latency was playable. None of that is a property of the patcher's box
// positions or of the freeze's own metadata. But any of those moves the
// container's hash, and a moved hash demanded a fresh rig session: the maintainer,
// 2026-09-15, "over an hour of gates per modification".
//
// So the container hash stays as PROVENANCE — the exact artifact the walk
// happened on — and the binding that matters is the runtime and
// the bridge inside it. A repack that moves neither keeps the sign-off. A
// changed runtime or bridge stales it exactly as before.
//
// Nothing here is hand-typed, and that is deliberate (the V8 rule: a
// machine-judged verdict is never recorded by a human). The sign-off records
// only the container hash, as it always has. The runtime and bridge hashes are
// read out of the container the sign-off names, recovered from this
// repository's own git history — a record nobody edits by hand at 6pm. A
// sign-off naming a container this repository has never committed is refused,
// which is stricter than what it replaced.
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { entryBytes, parseContainer } from './amxd-container.mjs';

const execFileAsync = promisify(execFile);
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export class DeviceBindingError extends Error {
  constructor(message) {
    super(`device binding: ${message}`);
    this.name = 'DeviceBindingError';
  }
}

export function sha256(buffer) {
  return createHash('sha256').update(buffer).digest('hex');
}

/**
 * The code a frozen container carries, by role.
 *
 * Roles are decided by entry type and extension, never by position: the
 * patcher is the single JSON entry, the runtime the single `.mjs` TEXT entry,
 * the bridge the single other `.js` TEXT entry — which is exactly what
 * `tools/build-shell-runtime.mjs` writes into the freeze patcher's
 * dependency_cache. Anything else refuses rather than guesses, because a
 * guessed role would bind a sign-off to the wrong bytes.
 */
export function readDeviceBinding(buffer) {
  const parsed = parseContainer(buffer);
  const payloads = parsed.entries.map((entry) => ({
    name: entry.name,
    type: entry.type,
    sha256: sha256(entryBytes(buffer, parsed, entry)),
  }));
  const patcher = payloads.filter(({ type }) => type === 'JSON');
  const text = payloads.filter(({ type }) => type === 'TEXT');
  const runtime = text.filter(({ name }) => name.endsWith('.mjs'));
  const bridge = text.filter(({ name }) => name.endsWith('.js') && !name.endsWith('.mjs'));
  const named = (role, matches) => {
    if (matches.length !== 1) {
      throw new DeviceBindingError(
        `expected exactly one ${role} entry, found ${matches.length}`
        + ` (entries: ${payloads.map(({ type, name }) => `${type} ${name}`).join(', ')})`,
      );
    }
    return { name: matches[0].name, sha256: matches[0].sha256 };
  };
  return {
    sha256: sha256(buffer),
    patcher: named('patcher', patcher),
    runtime: named('runtime', runtime),
    bridge: named('bridge', bridge),
  };
}

/**
 * The binding of a container on disk, or null when it cannot be read.
 *
 * Null is not a pass. It means the caller falls back to comparing container
 * hashes, which is exactly the rule V1c shipped — the strictest of the two.
 * An unreadable container must never widen what a sign-off may claim.
 */
export async function deviceBindingOfFile(file) {
  try {
    return readDeviceBinding(await readFile(file));
  } catch {
    return null;
  }
}

async function git(args, { repoRoot = REPO_ROOT, encoding = 'utf8' } = {}) {
  const { stdout } = await execFileAsync('git', args, {
    cwd: repoRoot,
    encoding,
    maxBuffer: 64 * 1024 * 1024,
  });
  return stdout;
}

// A raw log line is `:<oldmode> <newmode> <oldblob> <newblob> <status>\t<path>`,
// and `--abbrev=40` keeps the blob ids whole. The post-image blob is the
// version that commit left behind, which is what a sign-off could have named.
const RAW_DIFF_LINE = /^:\d+ \d+ [0-9a-f]{40} ([0-9a-f]{40}) /u;

/** Every distinct committed version of `file`, newest first, by blob id. */
async function committedBlobIds(file, repoRoot) {
  const log = await git(['log', '--format=%H', '--raw', '--abbrev=40', '--', file], { repoRoot });
  const seen = [];
  for (const line of log.split('\n')) {
    const match = RAW_DIFF_LINE.exec(line);
    // A delete leaves the all-zero post-image, which is not a version of it.
    if (match && match[1] !== '0'.repeat(40) && !seen.includes(match[1])) seen.push(match[1]);
  }
  return seen;
}

/**
 * The bytes of a container this repository once committed at `file`, by hash.
 *
 * Newest first and stops at the first match, so the usual case — a sign-off
 * naming the container from the last release — reads one or two blobs. git
 * history is the record here precisely because it is not a file anyone edits:
 * a fabricated container hash finds nothing and the sign-off is refused.
 */
export async function findCommittedDevice(wantedSha256, { file, repoRoot = REPO_ROOT } = {}) {
  if (typeof wantedSha256 !== 'string') return null;
  for (const objectName of await committedBlobIds(file, repoRoot)) {
    const bytes = await git(['cat-file', 'blob', objectName], { repoRoot, encoding: 'buffer' });
    if (sha256(bytes) === wantedSha256) return bytes;
  }
  return null;
}

/**
 * Does a sign-off naming `recorded` still describe the container in the repo?
 *
 * Four answers, and each one names what it is about:
 *   - it names this exact container: bound, as it always was;
 *   - it names an older container that carried the same runtime and bridge:
 *     bound, and the report says which container the walk happened on;
 *   - it names an older container whose runtime or bridge moved: refused, in
 *     V1c's words plus what moved;
 *   - it names a container this repository never held: refused. A hash nobody
 *     can produce a container for is not provenance.
 */
export async function bindingVerdict({
  recorded,
  current,
  file,
  repoRoot = REPO_ROOT,
  findCommitted = findCommittedDevice,
} = {}) {
  const short = (value) => String(value ?? '').slice(0, 16);
  if (!current) {
    throw new DeviceBindingError('bindingVerdict needs the current container\'s binding');
  }
  if (recorded === current.sha256) {
    return { ok: true, note: `names the container the repository holds (${short(recorded)})` };
  }
  const past = await findCommitted(recorded, { file, repoRoot });
  if (!past) {
    return {
      ok: false,
      error: `sign-off names device ${short(recorded)}, which this repository has never `
        + `committed at ${file}, so nothing can say what code it carried; re-sign this gate `
        + `against the current device (${short(current.sha256)})`,
    };
  }
  let pastBinding;
  try {
    pastBinding = readDeviceBinding(past);
  } catch (error) {
    return {
      ok: false,
      error: `sign-off names device ${short(recorded)} but the repository holds `
        + `${short(current.sha256)}; the older container could not be read (${error.message}), `
        + 're-sign this gate against the current device',
    };
  }
  const moved = ['runtime', 'bridge']
    .filter((role) => pastBinding[role].sha256 !== current[role].sha256);
  if (moved.length) {
    return {
      ok: false,
      error: `sign-off names device ${short(recorded)} but the repository holds `
        + `${short(current.sha256)}; re-sign this gate against the current device — `
        + `its ${moved.join(' and ')} changed `
        + `(${moved.map((role) => `${role} ${short(pastBinding[role].sha256)} -> ${short(current[role].sha256)}`).join(', ')})`,
    };
  }
  return {
    ok: true,
    note: `signed on container ${short(recorded)}; the repository now holds `
      + `${short(current.sha256)}, which carries the same runtime (${short(current.runtime.sha256)}) `
      + `and bridge (${short(current.bridge.sha256)}), so the walk still applies`,
  };
}
