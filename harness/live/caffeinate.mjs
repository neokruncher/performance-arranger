#!/usr/bin/env node

import { execFile, spawn } from 'node:child_process';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

const execFileAsync = promisify(execFile);
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const STATE_FILE = path.join(REPO_ROOT, 'harness', 'out', 'caffeinate-guard.json');
const CAFFEINATE_BIN = '/usr/bin/caffeinate';
const COMMAND = process.argv[2] ?? 'run';

function validPid(value) {
  return Number.isInteger(value) && value > 1;
}

function processExists(pid) {
  if (!validPid(pid)) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error?.code === 'ESRCH') return false;
    if (error?.code === 'EPERM') return true;
    throw error;
  }
}

async function readState() {
  try {
    const state = JSON.parse(await readFile(STATE_FILE, 'utf8'));
    if (!validPid(state?.supervisorPid) || !validPid(state?.childPid)) {
      throw new Error('BLOCKED: caffeinate guard state is invalid');
    }
    return state;
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw error;
  }
}

async function commandForPid(pid) {
  const { stdout } = await execFileAsync('/bin/ps', ['-p', String(pid), '-o', 'command=']);
  return stdout.trim();
}

async function writeState(state) {
  await mkdir(path.dirname(STATE_FILE), { recursive: true });
  const temporary = `${STATE_FILE}.${process.pid}.tmp`;
  await writeFile(temporary, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
  await rename(temporary, STATE_FILE);
}

async function removeOwnedState(supervisorPid) {
  const state = await readState();
  if (state?.supervisorPid === supervisorPid) await rm(STATE_FILE, { force: true });
}

async function status() {
  const state = await readState();
  const result = state
    ? {
        ...state,
        supervisorRunning: processExists(state.supervisorPid),
        childRunning: processExists(state.childPid),
      }
    : { running: false };
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
}

async function stop() {
  const state = await readState();
  if (!state) {
    process.stdout.write(`${JSON.stringify({ stopped: false, reason: 'not_running' })}\n`);
    return;
  }
  if (!processExists(state.supervisorPid)) {
    await rm(STATE_FILE, { force: true });
    process.stdout.write(`${JSON.stringify({ stopped: false, reason: 'stale_state_removed' })}\n`);
    return;
  }
  const command = await commandForPid(state.supervisorPid);
  if (!command.includes('harness/live/caffeinate.mjs run')) {
    throw new Error('BLOCKED: caffeinate state does not identify the guarded supervisor');
  }
  process.kill(state.supervisorPid, 'SIGTERM');
  const deadline = Date.now() + 5_000;
  while (processExists(state.supervisorPid) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  if (processExists(state.supervisorPid)) {
    throw new Error('BLOCKED: caffeinate supervisor did not stop after SIGTERM');
  }
  process.stdout.write(`${JSON.stringify({ stopped: true })}\n`);
}

async function run() {
  const prior = await readState();
  if (prior && (processExists(prior.supervisorPid) || processExists(prior.childPid))) {
    throw new Error('BLOCKED: a task-scoped caffeinate guard is already running');
  }
  if (prior) await rm(STATE_FILE, { force: true });

  const child = spawn(CAFFEINATE_BIN, ['-dimsu'], { stdio: 'ignore' });
  let stopping = false;
  const childExit = new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', (code, signal) => resolve({ code, signal }));
  });
  await new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('spawn', resolve);
  });
  await writeState({
    schemaVersion: 1,
    supervisorPid: process.pid,
    childPid: child.pid,
    startedAtUnixMs: Date.now(),
    arguments: ['-dimsu'],
  });
  process.stdout.write(`${JSON.stringify({ running: true, supervisorPid: process.pid, childPid: child.pid })}\n`);

  const shutdown = () => {
    if (stopping) return;
    stopping = true;
    if (processExists(child.pid)) child.kill('SIGTERM');
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
  process.once('SIGHUP', shutdown);

  const result = await childExit;
  await removeOwnedState(process.pid);
  if (!stopping) {
    throw new Error(`BLOCKED: caffeinate exited unexpectedly (${result.code ?? result.signal})`);
  }
}

if (COMMAND === 'run') await run();
else if (COMMAND === 'status') await status();
else if (COMMAND === 'stop') await stop();
else throw new Error('usage: node harness/live/caffeinate.mjs [run|status|stop]');
