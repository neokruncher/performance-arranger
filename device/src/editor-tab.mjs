// S3R walk (maintainer, 2026-09-11: "reopening the editor creates series of dead
// windows in chrome"): Open Editor points an Arranger editor tab Chrome
// already has at the new session and brings it forward, closing any other
// editor tabs (each belongs to a session that has ended). It never launches
// Chrome and never touches a tab that is not the editor; with no editor tab,
// or another browser, it answers false and the patcher opens one as before.
import { execFile } from 'node:child_process';
import process from 'node:process';

const quoted = (text) => `"${String(text).replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`;

export function chromeEditorTabScript(url) {
  return `
if application "Google Chrome" is not running then return "none"
tell application "Google Chrome"
  set reused to false
  repeat with w in windows
    set tabCount to count of tabs of w
    repeat with i from tabCount to 1 by -1
      set t to tab i of w
      set u to URL of t
      if u contains "://127.0.0.1:" and u contains "/editor/" then
        if reused then
          close t
        else
          set URL of t to ${quoted(url)}
          set active tab index of w to i
          set index of w to 1
          set reused to true
        end if
      end if
    end repeat
  end repeat
  if reused then
    activate
    return "reused"
  end if
end tell
return "none"`;
}

export function reuseChromeEditorTab(url, { platform = process.platform, run = execFile } = {}) {
  if (platform !== 'darwin') return Promise.resolve(false);
  return new Promise((resolve) => {
    run('osascript', ['-e', chromeEditorTabScript(url)], { timeout: 3_000 }, (error, stdout) => {
      resolve(!error && String(stdout).trim() === 'reused');
    });
  });
}
