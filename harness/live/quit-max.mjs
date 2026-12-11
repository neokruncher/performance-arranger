import { execFile, spawn } from 'node:child_process';
import path from 'node:path';
import { promisify } from 'node:util';
import { MAX_APP } from './config.mjs';
import { liveIsRunning, maxIsRunning } from './process.mjs';

const QUIT_TIMEOUT_MS = 60_000;
const POLL_MS = 100;
const DETACHED_BROKER_GRACE_MS = 2_000;
const MAX_EXECUTABLE = path.join(MAX_APP, 'Contents', 'MacOS', 'Max');
const execFileAsync = promisify(execFile);

function delay(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

function requestNativeQuit() {
  const script = `
tell application "System Events"
  if not (exists process "Max") then return "stopped"
  tell process "Max"
    set frontmost to true
    try
      if exists menu bar 1 then
        set maxMenu to menu 1 of menu bar item "Max" of menu bar 1
        if exists menu item "Quit Max" of maxMenu then
          perform action "AXPress" of menu item "Quit Max" of maxMenu
          return "pressed"
        end if
      end if
    end try
  end tell
end tell
return "missing"`;
  const child = spawn('osascript', ['-e', script], { stdio: ['ignore', 'ignore', 'pipe'] });
  let stderr = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  const completed = new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', (code, signal) => resolve({ code, signal, stderr }));
  });
  return { child, completed };
}

async function maxProcessRecords() {
  let stdout;
  try {
    ({ stdout } = await execFileAsync('pgrep', ['-f', MAX_EXECUTABLE]));
  } catch (error) {
    if (error?.code === 1) return [];
    throw error;
  }
  const records = [];
  for (const value of stdout.trim().split(/\s+/u).filter(Boolean)) {
    const pid = Number(value);
    if (!Number.isInteger(pid) || pid <= 1) continue;
    try {
      const process = await execFileAsync('ps', [
        '-p', String(pid), '-o', 'ppid=', '-o', 'command=',
      ]);
      const match = process.stdout.trim().match(/^(\d+)\s+(.+)$/u);
      if (match) records.push({ pid, parentPid: Number(match[1]), command: match[2] });
    } catch (error) {
      if (error?.code !== 1) throw error;
    }
  }
  return records;
}

async function terminateDetachedBroker() {
  if (await liveIsRunning()) {
    throw new Error('BLOCKED: Live must be stopped before terminating a detached Max broker');
  }
  const records = await maxProcessRecords();
  if (records.length === 0) return { stopped: true, alreadyStopped: true };
  const expectedCommand = `${MAX_EXECUTABLE} --mfl`;
  if (!records.every(({ parentPid, command }) => parentPid === 1 && command === expectedCommand)) {
    throw new Error('BLOCKED: remaining Max process is not an exact detached Live 12 --mfl broker');
  }
  for (const { pid } of records) process.kill(pid, 'SIGTERM');
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline && await maxIsRunning()) await delay(POLL_MS);
  if (await maxIsRunning()) {
    throw new Error('BLOCKED: detached Max broker ignored SIGTERM; no force termination attempted');
  }
  return { stopped: true, alreadyStopped: false, detachedBrokerTerminated: true };
}

export async function quitVerifiedMax() {
  if (await liveIsRunning()) {
    throw new Error('BLOCKED: Live must be stopped before quitting its Max helper');
  }
  if (!(await maxIsRunning())) return { stopped: true, alreadyStopped: true };

  const quit = requestNativeQuit();
  const deadline = Date.now() + QUIT_TIMEOUT_MS;
  const nativeStartedAt = Date.now();
  let detachedBrokerTerminated = false;
  try {
    while (Date.now() < deadline && await maxIsRunning()) {
      if (Date.now() - nativeStartedAt >= DETACHED_BROKER_GRACE_MS) {
        try {
          const detached = await terminateDetachedBroker();
          detachedBrokerTerminated = detached.detachedBrokerTerminated === true;
          if (detached.stopped) break;
        } catch (error) {
          if (!error?.message?.includes('not an exact detached')) throw error;
        }
      }
      await delay(POLL_MS);
    }
    if (await maxIsRunning()) {
      throw new Error('BLOCKED: graceful Max quit timed out; no force-quit attempted');
    }
    const appleEvent = await Promise.race([
      quit.completed,
      delay(5_000).then(() => ({ code: null, signal: null, stderr: 'AppleEvent did not return' })),
    ]);
    if (appleEvent.code !== 0) {
      return {
        stopped: true,
        alreadyStopped: false,
        appleEventWarning: appleEvent.stderr.trim(),
      };
    }
    return {
      stopped: true,
      alreadyStopped: false,
      ...(detachedBrokerTerminated ? { detachedBrokerTerminated: true } : {}),
    };
  } finally {
    if (quit.child.exitCode === null && quit.child.signalCode === null) quit.child.kill('SIGTERM');
  }
}

if (process.argv[1] === new URL(import.meta.url).pathname) {
  try {
    process.stdout.write(`${JSON.stringify(await quitVerifiedMax(), null, 2)}\n`);
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 2;
  }
}
