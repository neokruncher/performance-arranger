import { randomUUID } from 'node:crypto';
import { mkdir, open, readFile, rename, unlink } from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { assertAllowedTestSet, OBSERVER_DIR, TEST_SET } from './config.mjs';
import { getLivePreflight } from './preflight.mjs';

const COMMANDS_DIR = path.join(OBSERVER_DIR, 'cmd');
const RESULTS_DIR = path.join(OBSERVER_DIR, 'res');
const RESULT_TIMEOUT_MS = 45_000;
const RESET_RESULT_TIMEOUT_MS = 180_000;
const READY_TIMEOUT_MS = 30_000;

function delay(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

async function writePrivateJson(file, value) {
  const temporary = `${file}.tmp-${process.pid}`;
  const handle = await open(temporary, 'w', 0o600);
  try {
    await handle.writeFile(`${JSON.stringify(value)}\n`, 'utf8');
  } finally {
    await handle.close();
  }
  await rename(temporary, file);
}

export async function sendObserverCommand(operation, args = {}, expectedSetPath = TEST_SET, { resultTimeoutMs: requestedTimeoutMs } = {}) {
  const approvedSetPath = assertAllowedTestSet(expectedSetPath);
  const readyDeadline = Date.now() + READY_TIMEOUT_MS;
  let preflight;
  while (Date.now() < readyDeadline) {
    preflight = await getLivePreflight(approvedSetPath);
    if (preflight.authorized) break;
    const onlyStartupReason = preflight.reasons.every((reason) => (
      reason === 'observer heartbeat is stale' || reason === 'observer heartbeat is missing'
    ));
    if (!onlyStartupReason) break;
    await delay(250);
  }
  if (!preflight.authorized) {
    throw new Error(`BLOCKED: ${preflight.reasons.join('; ')}`);
  }

  await mkdir(COMMANDS_DIR, { recursive: true, mode: 0o700 });
  await mkdir(RESULTS_DIR, { recursive: true, mode: 0o700 });
  const commandId = randomUUID();
  const commandFile = path.join(COMMANDS_DIR, `${commandId}.json`);
  const resultFile = path.join(RESULTS_DIR, `${commandId}.json`);
  await writePrivateJson(commandFile, {
    schemaVersion: 1,
    commandId,
    operation,
    args,
    expectedBuild: preflight.heartbeatBuild,
    expectedSetPath: approvedSetPath,
  });

  const resultTimeoutMs = requestedTimeoutMs ?? (operation === 'reset'
    ? RESET_RESULT_TIMEOUT_MS
    : RESULT_TIMEOUT_MS);
  const deadline = Date.now() + resultTimeoutMs;
  while (Date.now() < deadline) {
    try {
      const result = JSON.parse(await readFile(resultFile, 'utf8'));
      await unlink(resultFile);
      if (!result.ok) {
        const failure = new Error(`observer ${operation} failed: ${result.error}`);
        failure.result = result;
        throw failure;
      }
      return result;
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
    }
    await delay(100);
  }
  throw new Error(`observer ${operation} timed out`);
}

if (process.argv[1] === new URL(import.meta.url).pathname) {
  try {
    const result = await sendObserverCommand(process.argv[2] || 'dump');
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } catch (error) {
    if (error.result) {
      process.stderr.write(`${JSON.stringify(error.result, null, 2)}\n`);
    } else {
      process.stderr.write(`${error.message}\n`);
    }
    process.exitCode = 2;
  }
}
