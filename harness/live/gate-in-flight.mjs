// H5: a gate says while it is running, so a reading taken mid-run is not
// mistaken for a fault.
//
// On 2026-09-08 a `doctor` read taken during a ten-song run reported
// "installed device is the TEST build — a staging run did not restore" as a
// PROBLEM, and that reading was relayed as a real staging fault. It was
// transient by design: the live suites stage the TEST container deliberately
// and restore production when they finish. Nothing was wrong, and a few minutes
// were spent establishing that.
//
// The marker carries the pid, so a crashed gate cannot leave a permanent excuse
// behind: if the process is gone, so is the claim.
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { REPO_ROOT } from './config.mjs';

export const GATE_IN_FLIGHT_FILE = path.join(REPO_ROOT, 'harness', 'out', 'gate-in-flight.json');

export async function markGateInFlight(gate, { file = GATE_IN_FLIGHT_FILE, pid = process.pid } = {}) {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, `${JSON.stringify({ gate, pid, startedAt: new Date().toISOString() })}\n`);
  return { gate, pid };
}

export async function clearGateInFlight({ file = GATE_IN_FLIGHT_FILE } = {}) {
  await rm(file, { force: true });
}

/**
 * The gate currently running, or null. A marker whose process has exited is
 * stale and reports null — a crashed gate must not excuse a real mismatch
 * forever.
 */
export async function gateInFlight({
  file = GATE_IN_FLIGHT_FILE,
  isAlive = (pid) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch (error) {
      return error?.code === 'EPERM';
    }
  },
} = {}) {
  let record;
  try {
    record = JSON.parse(await readFile(file, 'utf8'));
  } catch {
    return null;
  }
  if (!record?.gate || !Number.isInteger(record.pid)) return null;
  return isAlive(record.pid) ? record : null;
}

/** Run `body` with the marker set, clearing it however `body` ends. */
export async function whileGateInFlight(gate, body) {
  await markGateInFlight(gate);
  try {
    return await body();
  } finally {
    await clearGateInFlight();
  }
}
