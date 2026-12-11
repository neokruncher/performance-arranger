import { execFile } from 'node:child_process';
import { stat } from 'node:fs/promises';
import { promisify } from 'node:util';
import { PERSISTENCE_TEST_SET } from './config.mjs';
import { getLivePreflight } from './preflight.mjs';
import { liveIsRunning } from './process.mjs';

const execFileAsync = promisify(execFile);
const SAVE_TIMEOUT_MS = 90_000;
const AUTH_TIMEOUT_MS = 10_000;
const POLL_MS = 100;

function delay(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

async function waitForAuthorizedPreflight(expectedSetPath, expectedBuild) {
  const deadline = Date.now() + AUTH_TIMEOUT_MS;
  let last;
  while (Date.now() < deadline) {
    if (!(await liveIsRunning())) throw new Error('BLOCKED: Live stopped before save authorization');
    last = await getLivePreflight(expectedSetPath, expectedBuild);
    if (last.authorized) return last;
    await delay(POLL_MS);
  }
  throw new Error(`BLOCKED: ${last?.reasons?.join('; ')}`);
}

async function pressNativeSave() {
  const { stdout } = await execFileAsync('osascript', ['-e', `
tell application "System Events"
  if not (exists process "Live") then return "stopped"
  tell process "Live"
    set frontmost to true
    try
      perform action "AXPress" of menu item "Save Live Set" of menu 1 of menu bar item "File" of menu bar 1
      return "pressed"
    on error
      return "missing"
    end try
  end tell
end tell
`], {
    encoding: 'utf8',
    maxBuffer: 1024 * 1024,
  });
  return stdout.trim();
}

export async function savePersistenceScratchSet({
  expectedLoadedBuild,
  expectedSetPath = PERSISTENCE_TEST_SET,
  timeoutMs = SAVE_TIMEOUT_MS,
} = {}) {
  if (expectedSetPath !== PERSISTENCE_TEST_SET) {
    throw new Error('BLOCKED: native harness save is restricted to the persistence scratch Set');
  }
  await waitForAuthorizedPreflight(expectedSetPath, expectedLoadedBuild);
  // Live's save is an atomic swap (temp write, old file to Backup/, rename):
  // the path transiently vanishes mid-swap, so tolerate a brief ENOENT.
  let before;
  for (let attempt = 0; ; attempt += 1) {
    try {
      before = await stat(expectedSetPath);
      break;
    } catch (error) {
      // A heavy Set's atomic save can leave the path absent for several
      // seconds (observed >5 s on the ten-song rig, 2026-09-01).
      if (error?.code !== 'ENOENT' || attempt >= 60) throw error;
      await delay(500);
    }
  }
  const pressed = await pressNativeSave();
  if (pressed !== 'pressed') {
    throw new Error(`BLOCKED: native Save Live Set menu item was ${pressed}`);
  }
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    let saved;
    try {
      saved = await stat(expectedSetPath);
    } catch (error) {
      // Mid-swap the path is absent — that IS the save in progress
      // (observed >5 s on the ten-song rig, 2026-09-01); keep polling.
      if (error?.code !== 'ENOENT') throw error;
      await delay(POLL_MS);
      continue;
    }
    if (saved.mtimeMs > before.mtimeMs) {
      await waitForAuthorizedPreflight(expectedSetPath, expectedLoadedBuild);
      return {
        saved: true,
        expectedSetPath,
        savedAtUnixMs: saved.mtimeMs,
        method: 'native-file-menu',
      };
    }
    await delay(POLL_MS);
  }
  throw new Error('BLOCKED: persistence scratch Set modification time did not advance after Save');
}
