import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { REPO_ROOT } from './config.mjs';

export const INCONCLUSIVE_LIVE_GATE_EXIT_CODE = 3;
export const LIVE_GATE_OUTCOME_FILE = path.join(
  REPO_ROOT,
  'harness',
  'out',
  'live-gate-outcome.json',
);
export const LIVE_GATE_OUTCOME_ENV = 'ARRANGER_LIVE_GATE_OUTCOME';

// H2's guardrail. An inconclusive run must be re-run, and a re-run that keeps
// landing on the SAME assertion is not a noisy machine - it is a defect in that
// assertion, and "rerun until green" would launder it. After this many, the
// gate stops calling it inconclusive and reports a failure.
export const INCONCLUSIVE_REPEAT_LIMIT = 3;
export const INCONCLUSIVE_HISTORY_FILE = path.join(
  REPO_ROOT,
  'harness',
  'out',
  'inconclusive-history.json',
);

/**
 * Group by the ASSERTION, not the message: the same budget failing twice
 * carries different numbers each time, so digits are normalised away.
 */
export function inconclusiveAssertionKey(message) {
  return String(message ?? '').replace(/\d+(?:\.\d+)?/gu, '#').trim();
}

async function readHistory(file) {
  try {
    const parsed = JSON.parse(await readFile(file, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
    return {};
  }
}

/** Count this inconclusive against its assertion and report the running total. */
export async function recordInconclusiveRepeat(message, {
  file = INCONCLUSIVE_HISTORY_FILE,
} = {}) {
  const key = inconclusiveAssertionKey(message);
  const history = await readHistory(file);
  const count = (Number(history[key]) || 0) + 1;
  history[key] = count;
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, `${JSON.stringify(history, null, 2)}\n`);
  return { key, count, exhausted: count >= INCONCLUSIVE_REPEAT_LIMIT };
}

// T2 (2026-09-10): a check that can land on a branch asserting nothing must
// count those landings, not print them. Per check: how often each outcome
// happened, and how many inconclusives in a row — at the repeat limit the
// check has stopped being evidence and the gate fails.
export const CHECK_OUTCOME_FILE = path.join(REPO_ROOT, 'harness', 'out', 'check-outcomes.json');

export async function recordCheckOutcome(check, outcome, {
  file = CHECK_OUTCOME_FILE,
  limit = INCONCLUSIVE_REPEAT_LIMIT,
} = {}) {
  const history = await readHistory(file);
  const entry = history[check] ?? { counts: {}, consecutiveInconclusive: 0 };
  entry.counts[outcome] = (Number(entry.counts[outcome]) || 0) + 1;
  entry.consecutiveInconclusive = outcome === 'inconclusive' ? entry.consecutiveInconclusive + 1 : 0;
  entry.last = outcome;
  history[check] = entry;
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, `${JSON.stringify(history, null, 2)}\n`);
  return { check, ...entry, exhausted: entry.consecutiveInconclusive >= limit };
}

/** A green run clears the record: the assertion is not persistently flaky now. */
export async function clearInconclusiveHistory({ file = INCONCLUSIVE_HISTORY_FILE } = {}) {
  await rm(file, { force: true });
}

export class TimingBudgetError extends Error {
  constructor(message, details = {}) {
    super(message);
    this.name = 'TimingBudgetError';
    this.code = 'live_gate.timing_budget';
    this.details = details;
  }
}

export function assertTimingBudget(condition, message, details = {}) {
  if (!condition) throw new TimingBudgetError(message, details);
}

export function isTimingBudgetFailure(error) {
  return error instanceof TimingBudgetError || error?.code === 'live_gate.timing_budget';
}

export function classifyLiveGateFailure(error, stalls = []) {
  if (!isTimingBudgetFailure(error) || stalls.length === 0) return error;
  const classified = new Error(`inconclusive: ${stalls.length} stalls — ${error.message}`, {
    cause: error,
  });
  classified.name = 'InconclusiveLiveGateError';
  classified.code = 'live_gate.inconclusive';
  classified.exitCode = INCONCLUSIVE_LIVE_GATE_EXIT_CODE;
  classified.details = { stalls, timingFailure: error.details ?? {} };
  return classified;
}

export async function clearLiveGateOutcome() {
  await rm(LIVE_GATE_OUTCOME_FILE, { force: true });
}

export async function recordLiveGateOutcome(error) {
  if (process.env[LIVE_GATE_OUTCOME_ENV] !== '1' || error?.code !== 'live_gate.inconclusive') {
    return false;
  }
  await mkdir(path.dirname(LIVE_GATE_OUTCOME_FILE), { recursive: true });
  await writeFile(LIVE_GATE_OUTCOME_FILE, `${JSON.stringify({
    code: error.code,
    message: error.message,
    stallCount: error.details?.stalls?.length ?? 0,
  })}\n`);
  return true;
}

export async function consumeLiveGateOutcome() {
  try {
    return JSON.parse(await readFile(LIVE_GATE_OUTCOME_FILE, 'utf8'));
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
    return null;
  } finally {
    await clearLiveGateOutcome();
  }
}
