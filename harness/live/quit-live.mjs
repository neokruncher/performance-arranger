import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { access, readFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import process from 'node:process';
import {
  assertAllowedTestSet,
  LIVE_APP,
  PERSISTENCE_TEST_SET,
  TEST_SET,
} from './config.mjs';
import { sendObserverCommand } from './observer-command.mjs';
import { getLivePreflight } from './preflight.mjs';
import { assertAssistiveAccess, assertScreenUnlocked, liveIsRunning } from './process.mjs';
import { quitVerifiedMax } from './quit-max.mjs';
import { RUNTIME_HANDOFF, removeStaleRuntimeHandoff, shutdownShellRuntime } from './shell-runtime.mjs';

const execFileAsync = promisify(execFile);
const QUIT_TIMEOUT_MS = 90_000;
// PFR housekeeping (2026-09-09): twice today a native Quit pressed 3-7 s after
// the Don't-Save reopen did nothing: Live logged a silently cancelled message
// box (MessageBox.cpp:679) at the press and sat idle with Quit still enabled,
// while every press within ~1 s of the reopen quit cleanly. The cause is not
// proved (both stalls fell after "Push 2 identified"); what a person does is
// press Quit again, so the wait re-presses when Live has not begun exiting.
const QUIT_REPRESS_AFTER_MS = 8_000;
const QUIT_MAX_REPRESSES = 3;
const REOPEN_TIMEOUT_MS = 45_000;
const CLEAN_REOPEN_GRACE_MS = 2_000;
const POLL_MS = 100;

function delay(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

async function runAppleScript(source) {
  return execFileAsync('osascript', ['-e', source], {
    encoding: 'utf8',
    maxBuffer: 1024 * 1024,
  });
}

async function assertCleanHarnessSurface(expectedSetPath) {
  await assertRuntimeAbsent();
  const dump = await sendObserverCommand('dump', {}, expectedSetPath);
  if (dump.song?.isPlaying !== false) throw new Error('BLOCKED: stop Live transport before quitting');
  const arrangerTracks = (dump.song?.tracks ?? [])
    .map(({ name }) => name)
    .filter((name) => name.startsWith('ARR-'));
  if (arrangerTracks.length) {
    throw new Error(`BLOCKED: reset disposable Arranger tracks before quitting: ${arrangerTracks.join(', ')}`);
  }
}

async function assertRuntimeAbsent() {
  try {
    await access(RUNTIME_HANDOFF);
    throw new Error('BLOCKED: shut down the Arranger runtime and remove its handoff before quitting Live');
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
  }
}

async function waitForAuthorizedPreflight(expectedSetPath, expectedBuild, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    if (!(await liveIsRunning())) throw new Error('BLOCKED: Live stopped before cleanup authorization');
    last = await getLivePreflight(expectedSetPath, expectedBuild);
    if (last.authorized) return last;
    await delay(POLL_MS);
  }
  throw new Error(`BLOCKED: ${last?.reasons?.join('; ')}`);
}

async function requestExactSetReopen(expectedSetPath) {
  await execFileAsync('open', ['-a', LIVE_APP, expectedSetPath], {
    encoding: 'utf8',
    maxBuffer: 1024 * 1024,
  });
}

async function pressDontSave() {
  const { stdout } = await runAppleScript(`
tell application "System Events"
  if not (exists process "Live") then return "stopped"
  tell process "Live"
    repeat with w in windows
      try
        set g to group 1 of w
        repeat with b in buttons of g
          try
            if (description of b as text) is "Don’t Save" then
              perform action "AXPress" of b
              return "pressed"
            end if
          end try
        end repeat
      end try
    end repeat
  end tell
end tell
return "missing"
`);
  return stdout.trim();
}

async function waitForReopenedSet(expectedSetPath, expectedBuild, previousHeartbeat) {
  const deadline = Date.now() + REOPEN_TIMEOUT_MS;
  const requestedAtUnixMs = Date.now();
  let pressed = false;
  let last;
  while (Date.now() < deadline) {
    if (!(await liveIsRunning())) throw new Error('BLOCKED: Live stopped while discarding harness changes');
    if (!pressed) pressed = await pressDontSave() === 'pressed';
    last = await getLivePreflight(expectedSetPath, expectedBuild);
    const freshExactHeartbeat = (
      last.authorized
      && last.heartbeatObservedAtUnixMs > previousHeartbeat
    );
    if (freshExactHeartbeat && pressed) {
      return { ...last, reopenDecision: 'dont-save' };
    }
    if (
      freshExactHeartbeat
      && Date.now() - requestedAtUnixMs >= CLEAN_REOPEN_GRACE_MS
    ) {
      // An already-clean exact Set reopens without a save dialog. The caller
      // has already proved a stopped transport, no runtime handoff, and no
      // disposable ARR- tracks, so it is safe to continue to native Quit.
      return { ...last, reopenDecision: 'already-clean' };
    }
    await delay(POLL_MS);
  }
  throw new Error(
    `BLOCKED: exact harness Set did not reopen after native Don't Save: ${last?.reasons?.join('; ')}`,
  );
}

async function pressNativeQuitOnce() {
  const { stdout } = await runAppleScript(`
tell application "System Events"
  if not (exists process "Live") then return "stopped"
  tell process "Live"
    set frontmost to true
    try
      if exists menu bar 1 then
        set liveMenu to menu 1 of menu bar item "Live" of menu bar 1
        if exists menu item "Quit Live" of liveMenu then
          if not (enabled of menu item "Quit Live" of liveMenu) then return "disabled"
          perform action "AXPress" of menu item "Quit Live" of liveMenu
          return "pressed"
        end if
      end if
    end try
  end tell
end tell
return "missing"
`);
  return stdout.trim();
}

async function pressNativeQuit() {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    const result = await pressNativeQuitOnce();
    if (result === 'pressed' || result === 'stopped') return result;
    await delay(POLL_MS);
  }
  // The menu is "missing" inside the script's own try whenever Accessibility
  // is denied; say that, when it is that, instead of this.
  await assertAssistiveAccess('the native Live quit');
  throw new Error('BLOCKED: native Live Quit menu item did not become available');
}

async function cancelUnexpectedQuitDialog() {
  await runAppleScript(`
tell application "System Events"
  if not (exists process "Live") then return
  tell process "Live"
    repeat with w in windows
      try
        set g to group 1 of w
        repeat with b in buttons of g
          try
            if (description of b as text) is "Cancel" then
              perform action "AXPress" of b
              return
            end if
          end try
        end repeat
      end try
    end repeat
  end tell
end tell
`);
}

// What is Live showing? Read before cancelling, so a stalled quit reports the
// dialog it met instead of leaving an idle-looking Live and no evidence. On
// 2026-09-02 the quit timed out twice in ten minutes on a loaded machine and
// both times the retry succeeded; nobody knows which dialog was cancelled.
async function describeLiveWindows() {
  try {
    const { stdout } = await runAppleScript(`
tell application "System Events"
  if not (exists process "Live") then return "stopped"
  set out to ""
  tell process "Live"
    repeat with w in windows
      set out to out & "window[" & (name of w as text) & "|" & (subrole of w as text) & "]"
      try
        repeat with t in (every static text of w)
          set out to out & " text:" & (value of t as text)
        end repeat
      end try
      try
        repeat with b in (every button of w)
          set out to out & " button:" & (name of b as text)
        end repeat
      end try
      try
        repeat with sh in (every sheet of w)
          set out to out & " sheet["
          repeat with t in (every static text of sh)
            set out to out & " text:" & (value of t as text)
          end repeat
          repeat with b in (every button of sh)
            set out to out & " button:" & (name of b as text)
          end repeat
          set out to out & "]"
        end repeat
      end try
      try
        set g to group 1 of w
        repeat with t in (every static text of g)
          set out to out & " gtext:" & (value of t as text)
        end repeat
        repeat with b in (every button of g)
          set out to out & " gbutton:" & (description of b as text)
        end repeat
      end try
      set out to out & "; "
    end repeat
  end tell
  return out
end tell
`);
    return stdout.trim().slice(0, 1_000);
  } catch (error) {
    return `(window description failed: ${error?.message})`;
  }
}

// Live 12.4 answers Quit with "This action will stop audio. Proceed?"
// (Cancel / OK) when its audio engine is up, which is always the case here.
// On 2026-09-02 this dialog timed out the guarded quit three times (90s wait,
// then Cancel, Live left idle); the maintainer identified it and approved pressing OK
// on this exact text and nothing else. Any other dialog still times out and
// is described in the error.
const STOP_AUDIO_DIALOG_TEXT = 'This action will stop audio';
const DIALOG_POLL_MS = 1_000;

async function pressStopAudioOk() {
  try {
    const { stdout } = await runAppleScript(`
tell application "System Events"
  if not (exists process "Live") then return "stopped"
  tell process "Live"
    repeat with w in windows
      try
        set g to group 1 of w
        set matched to false
        repeat with t in (every static text of g)
          if (value of t as text) contains "${STOP_AUDIO_DIALOG_TEXT}" then set matched to true
        end repeat
        if matched then
          repeat with b in buttons of g
            if (description of b as text) is "OK" then
              perform action "AXPress" of b
              return "pressed"
            end if
          end repeat
        end if
      end try
    end repeat
  end tell
end tell
return "absent"
`);
    return stdout.trim();
  } catch {
    return 'error';
  }
}

// S4b (2026-09-14): a template Set carries the Arranger, whose runtime
// prepares on open (T1) and so dirties the Set again after the Don't-Save
// reopen; Quit then meets "Save changes to …?" and timed out. Only on the
// verified-scratch discard path — the persistence scratch Set, its on-disk
// bytes already hash-checked, so what is discarded is in-memory churn — the
// wait presses Don't Save on a dialog naming exactly that Set. Any other
// dialog, and this one on any other path, still times out and is described.
export const SCRATCH_SAVE_DIALOG_TEXT = `Save changes to "${path.basename(PERSISTENCE_TEST_SET, '.als')}" before closing?`;

async function pressScratchDontSave() {
  try {
    const { stdout } = await runAppleScript(`
tell application "System Events"
  if not (exists process "Live") then return "stopped"
  tell process "Live"
    repeat with w in windows
      try
        set g to group 1 of w
        set matched to false
        repeat with t in (every static text of g)
          if (value of t as text) is "${SCRATCH_SAVE_DIALOG_TEXT.replaceAll('"', '\\"')}" then set matched to true
        end repeat
        if matched then
          repeat with b in buttons of g
            if (description of b as text) is "Don’t Save" then
              perform action "AXPress" of b
              return "pressed"
            end if
          end repeat
        end if
      end try
    end repeat
  end tell
end tell
return "absent"
`);
    return stdout.trim();
  } catch {
    return 'error';
  }
}

// 2026-09-16 (the maintainer): during testing, ANY save prompt is answered Don't Save,
// and the prompt's own text says which Set was discarded. Only the approved
// testing quit below passes `discardAnyAtQuit`; the verified paths above it
// keep their exact-text matches.
async function pressAnyDontSave() {
  try {
    const { stdout } = await runAppleScript(`
tell application "System Events"
  if not (exists process "Live") then return "stopped"
  tell process "Live"
    repeat with w in windows
      try
        set g to group 1 of w
        set prompt to ""
        repeat with t in (every static text of g)
          if (value of t as text) starts with "Save changes to " then set prompt to (value of t as text)
        end repeat
        if prompt is not "" then
          repeat with b in buttons of g
            if (description of b as text) is "Don’t Save" then
              perform action "AXPress" of b
              return "pressed|" & prompt
            end if
          end repeat
        end if
      end try
    end repeat
  end tell
end tell
return "absent"
`);
    return stdout.trim();
  } catch {
    return 'error';
  }
}

async function waitForLiveStop({ discardScratchAtQuit = false, discardAnyAtQuit = false } = {}) {
  const deadline = Date.now() + QUIT_TIMEOUT_MS;
  let nextDialogCheck = 0;
  let pressedStopAudioOk = false;
  let pressedScratchDontSave = false;
  let lastPressAt = Date.now();
  let represses = 0;
  while (Date.now() < deadline && await liveIsRunning()) {
    if (discardScratchAtQuit && !pressedScratchDontSave && Date.now() >= nextDialogCheck) {
      pressedScratchDontSave = (await pressScratchDontSave()) === 'pressed';
      if (pressedScratchDontSave) {
        process.stderr.write(`quit-live: pressed Don't Save on "${SCRATCH_SAVE_DIALOG_TEXT}"\n`);
      }
    }
    if (discardAnyAtQuit && Date.now() >= nextDialogCheck) {
      const answered = await pressAnyDontSave();
      if (answered.startsWith('pressed|')) {
        process.stderr.write(`quit-live: pressed Don't Save on "${answered.slice('pressed|'.length)}" (approved testing quit)\n`);
      }
    }
    if (!pressedStopAudioOk && Date.now() >= nextDialogCheck) {
      pressedStopAudioOk = (await pressStopAudioOk()) === 'pressed';
      if (pressedStopAudioOk) {
        process.stderr.write('quit-live: pressed OK on Live\'s "This action will stop audio" dialog\n');
      }
      nextDialogCheck = Date.now() + DIALOG_POLL_MS;
    }
    if (
      !pressedStopAudioOk
      && represses < QUIT_MAX_REPRESSES
      && Date.now() - lastPressAt >= QUIT_REPRESS_AFTER_MS
    ) {
      // Only an idle Live with its menu enabled is re-pressed: a modal sheet
      // (Save, stop-audio) disables the menu, and a quit in progress removes
      // the process. Both read as not "pressed" and leave the wait alone.
      const result = await pressNativeQuitOnce();
      lastPressAt = Date.now();
      if (result === 'pressed') {
        represses += 1;
        process.stderr.write(`quit-live: Live had not begun exiting ${QUIT_REPRESS_AFTER_MS / 1000}s after Quit; pressed Quit again (${represses}/${QUIT_MAX_REPRESSES})\n`);
      }
    }
    await delay(POLL_MS);
  }
  if (await liveIsRunning()) {
    await assertAssistiveAccess('the native Live quit');
    const windows = await describeLiveWindows();
    await cancelUnexpectedQuitDialog();
    throw new Error(`BLOCKED: native Live quit timed out; no force-quit attempted. Live showed: ${windows}`);
  }
}

async function frontWindowName() {
  try {
    const { stdout } = await runAppleScript(`
tell application "System Events"
  if not (exists process "Live") then return "stopped"
  tell process "Live"
    try
      return name of front window
    end try
  end tell
end tell
return ""`);
    return stdout.trim();
  } catch {
    return '';
  }
}

/**
 * 2026-09-16 (maintainer, after the Series E post-mortem): "you have permission to
 * quit live anytime you want during testing."
 *
 * The verified quit below refuses a Live that is not on an approved harness
 * Set, by construction, and that is right for it: its reopen-and-discard
 * would raise a save prompt on whatever Set is open and press Don't Save on
 * it. Until today the only way past that was a question and a one-off script,
 * which cost ~30 minutes of a session. This is that path, sanctioned: native
 * menu only, the runtime shut down first, any save prompt answered Don't Save
 * WITH THE SET'S NAME PUT ON THE RECORD, and no force-quit ever. It never
 * opens a Set and never saves one. Test runners call it when Live is in the
 * way; nothing else should.
 */
export async function quitLiveForTesting({ reason = 'a test run needs Live' } = {}) {
  if (!(await liveIsRunning())) return { stopped: true, alreadyStopped: true };
  await assertScreenUnlocked('the approved testing quit');
  await assertAssistiveAccess('the approved testing quit');
  const openSet = await frontWindowName();
  process.stderr.write(
    `quit-live: quitting Live for testing (${reason}); open Set "${openSet || 'unknown'}", `
    + 'unsaved changes will be discarded\n',
  );
  try {
    await access(RUNTIME_HANDOFF);
    try {
      await shutdownShellRuntime();
    } catch (error) {
      if (error?.code !== 'ECONNREFUSED') throw error;
      await removeStaleRuntimeHandoff();
    }
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
  }
  await pressNativeQuit();
  await waitForLiveStop({ discardAnyAtQuit: true });
  const max = await quitVerifiedMax();
  return {
    stopped: true,
    openSet,
    reason,
    quitPath: 'native-live-menu',
    discardPath: 'approved-testing-dont-save',
    maxStopped: max.stopped,
  };
}

export async function quitVerifiedLive({
  expectedLoadedBuild,
  expectedSetPath = TEST_SET,
  decision = 'dont_save',
  recoverAfterResetFailure = false,
  discardVerifiedScratchSha256 = null,
} = {}) {
  if (!expectedLoadedBuild) throw new Error('expected loaded observer build is required');
  // Every step below drives Live's native menus through System Events; a
  // locked screen makes that impossible and used to surface only as a
  // 90-second quit timeout (2026-09-01, lost release refresh).
  await assertScreenUnlocked('the guarded native Live quit');
  await assertAssistiveAccess('the guarded native Live quit');
  const approvedSetPath = assertAllowedTestSet(expectedSetPath);
  if (discardVerifiedScratchSha256 && approvedSetPath !== PERSISTENCE_TEST_SET) {
    throw new Error('BLOCKED: verified-scratch discard is restricted to the persistence scratch Set');
  }
  if (!['dont_save', 'save'].includes(decision)) throw new Error('invalid save-dialog decision');
  if (decision === 'save') {
    if (approvedSetPath !== PERSISTENCE_TEST_SET) {
      throw new Error('BLOCKED: saving is restricted to the persistence scratch Set');
    }
    throw new Error('BLOCKED: save the persistence scratch Set explicitly before native cleanup');
  }
  let reopened;
  if (discardVerifiedScratchSha256) {
    // Template authoring: the scratch Set's rig tracks and groups ARE the
    // committed artifact, and the observer loaded in this Live session may
    // predate the group-track dump/delete fixes — the dump-based surface
    // check cannot run and a reset is neither possible nor wanted. The gate
    // is instead exact content: the on-disk scratch Set must hash to the
    // verified saved bytes, proving anything discarded by the native
    // Don't Save reopen is only unsaved in-memory churn.
    await assertRuntimeAbsent();
    const onDisk = createHash('sha256')
      .update(await readFile(approvedSetPath))
      .digest('hex');
    if (onDisk !== discardVerifiedScratchSha256) {
      throw new Error('BLOCKED: on-disk scratch Set does not match the verified saved bytes');
    }
    const preflight = await waitForAuthorizedPreflight(approvedSetPath, expectedLoadedBuild);
    await requestExactSetReopen(approvedSetPath);
    reopened = await waitForReopenedSet(
      approvedSetPath,
      expectedLoadedBuild,
      preflight.heartbeatObservedAtUnixMs,
    );
  } else if (recoverAfterResetFailure) {
    if (approvedSetPath !== TEST_SET || decision !== 'dont_save') {
      throw new Error('BLOCKED: dirty-reset recovery is restricted to discarding the canonical harness Set');
    }
    await assertRuntimeAbsent();
    const preflight = await waitForAuthorizedPreflight(approvedSetPath, expectedLoadedBuild);
    await requestExactSetReopen(approvedSetPath);
    reopened = await waitForReopenedSet(
      approvedSetPath,
      expectedLoadedBuild,
      preflight.heartbeatObservedAtUnixMs,
    );
  } else {
    reopened = await discardHarnessChangesAndReopen({
      expectedLoadedBuild,
      expectedSetPath: approvedSetPath,
    });
  }
  await pressNativeQuit();
  await waitForLiveStop({ discardScratchAtQuit: Boolean(discardVerifiedScratchSha256) });
  const max = await quitVerifiedMax();
  return {
    stopped: true,
    expectedLoadedBuild,
    expectedSetPath: approvedSetPath,
    decision,
    discardPath: recoverAfterResetFailure
      ? 'exact-set-reset-failure-recovery-native-dont-save'
      : reopened.reopenDecision === 'dont-save'
        ? 'exact-set-reopen-native-dont-save'
        : 'exact-set-reopen-already-clean',
    quitPath: 'native-live-menu',
    reopenedHeartbeatObservedAtUnixMs: reopened.heartbeatObservedAtUnixMs,
    maxStopped: max.stopped,
    ...(max.appleEventWarning ? { maxQuitWarning: max.appleEventWarning } : {}),
  };
}

export async function discardHarnessChangesAndReopen({
  expectedLoadedBuild,
  expectedSetPath = TEST_SET,
} = {}) {
  if (!expectedLoadedBuild) throw new Error('expected loaded observer build is required');
  const approvedSetPath = assertAllowedTestSet(expectedSetPath);
  const preflight = await waitForAuthorizedPreflight(approvedSetPath, expectedLoadedBuild);
  await assertCleanHarnessSurface(approvedSetPath);

  // Reopening the exact authorized Set through Live's document path produces
  // the native three-button Save/Don't Save/Cancel prompt. Discarding there
  // clears the document-dirty state before invoking Live's native Quit item.
  await requestExactSetReopen(approvedSetPath);
  return waitForReopenedSet(
    approvedSetPath,
    expectedLoadedBuild,
    preflight.heartbeatObservedAtUnixMs,
  );
}

if (process.argv[1] === new URL(import.meta.url).pathname) {
  try {
    const result = await quitVerifiedLive({
      expectedLoadedBuild: process.argv[2],
      expectedSetPath: process.argv[3] || TEST_SET,
      decision: process.argv[4] || 'dont_save',
      recoverAfterResetFailure: process.argv[5] === 'recover-reset-failure',
    });
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 2;
  }
}
