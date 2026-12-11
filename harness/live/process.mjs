import process from 'node:process';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const LIVE_PROCESS_PATTERN = '/Ableton Live 12 Suite.app/Contents/MacOS/Live';
const MAX_PROCESS_PATTERN = '/Ableton Live 12 Suite.app/Contents/App-Resources/Max/Max.app/Contents/MacOS/Max';

async function processIsRunning(pattern) {
  try {
    const { stdout } = await execFileAsync('pgrep', ['-f', pattern]);
    return stdout.trim().length > 0;
  } catch (error) {
    if (error?.code === 1) return false;
    throw error;
  }
}

export function liveIsRunning() {
  return processIsRunning(LIVE_PROCESS_PATTERN);
}

export function maxIsRunning() {
  return processIsRunning(MAX_PROCESS_PATTERN);
}

/**
 * Is the login session's screen locked?
 *
 * Every native Live step the harness drives — the Quit menu item, the
 * Save/Don't Save prompt, the exact-Set reopen — runs through System Events
 * UI scripting, and macOS blocks that on a locked session. On 2026-09-01 an
 * unattended release refresh lost a full run to it: the screen locked
 * mid-gate and the guarded quit surfaced only `BLOCKED: native Live quit
 * timed out` ninety seconds later, with no hint of the real cause. Callers
 * check this FIRST and say so plainly.
 *
 * Returns false when the state cannot be read — never block a run on an
 * unreadable ioreg.
 */
export function parseScreenLocked(ioregOutput) {
  return /<key>CGSSessionScreenIsLocked<\/key>\s*<true\/>/u.test(String(ioregOutput ?? ''));
}

export async function screenIsLocked() {
  try {
    const { stdout } = await execFileAsync('ioreg', ['-n', 'Root', '-d1', '-a']);
    return parseScreenLocked(stdout);
  } catch {
    return false;
  }
}

/**
 * 2026-09-16, and the real cause, found the hard way. What looked like macOS
 * revoking Accessibility for `osascript` - for minutes at a time, from every
 * spawn path, then allowing it again - was the System Events helper holding a
 * STALE connection to Live's accessibility tree. Every AX client goes through
 * System Events; once its link to one target app breaks it keeps answering
 * "not allowed assistive access" for THAT app (-25211, or -1719 / -1728 for
 * the very same query) while Finder and iTerm2 still answer fine, until it is
 * relaunched - which it does by itself after a few idle minutes, hence
 * "cleared on its own". Relaunching it is routine (`killall "System Events"`;
 * it restarts on the next Apple event) and touches nothing of Live's. Live's
 * own menu bar is the probe, because Live is the app the harness must drive;
 * Finder answering proves nothing. On 2026-09-15 this cost ~20 minutes and a
 * wrong "revoked" note in a ledger; on 2026-09-16 a whole Live chain.
 */
export async function liveAccessibilityDenied() {
  if (!(await liveIsRunning())) return false;
  try {
    await execFileAsync('osascript', [
      '-e', 'tell application "System Events" to tell process "Live" to return name of menu bar item 1 of menu bar 1',
    ]);
    return false;
  } catch (error) {
    return /assistive access|-25211|-1719|-1728/u.test(String(error?.stderr ?? error?.message ?? ''));
  }
}

export async function restartSystemEvents() {
  try {
    await execFileAsync('killall', ['System Events']);
  } catch {
    // Not running: it will start on the next Apple event, which is the point.
  }
  await new Promise((resolve) => setTimeout(resolve, 2_000));
}

/** Heal the one known cause once, then say what is left in plain words. */
export async function assertAssistiveAccess(action, { log = (line) => process.stderr.write(line) } = {}) {
  if (!(await liveAccessibilityDenied())) return;
  log(`accessibility: System Events cannot read Live's UI; relaunching System Events before ${action}\n`);
  await restartSystemEvents();
  if (!(await liveAccessibilityDenied())) return;
  throw new Error(
    `BLOCKED: System Events cannot read Live's UI (-25211) even after a relaunch, so ${action} cannot `
    + "drive Live's menus. Check that System Settings → Privacy & Security → Accessibility lists the "
    + 'terminal this harness runs from (iTerm2 here), and whether Live itself is responsive.',
  );
}

/** Throw a plain-language BLOCKED when UI scripting cannot possibly work. */
export async function assertScreenUnlocked(action) {
  if (!(await screenIsLocked())) return;
  throw new Error(
    `BLOCKED: the screen is locked, so ${action} cannot run — macOS blocks the `
    + 'System Events UI scripting it needs. Unlock the macOS session and retry. '
    + 'The Live test runners start their own sleep guard.',
  );
}

export async function requestOpenTestSet(testSetPath, liveApplicationPath) {
  if (await liveIsRunning()) throw new Error('BLOCKED: Live is already running');
  if (await maxIsRunning()) throw new Error('BLOCKED: stale Live 12 Max helper is still running');
  await new Promise((resolve, reject) => {
    const child = spawn('open', ['-a', liveApplicationPath, testSetPath], {
      detached: true,
      stdio: 'ignore',
    });
    child.once('error', reject);
    child.once('spawn', () => {
      child.unref();
      resolve();
    });
  });
}
