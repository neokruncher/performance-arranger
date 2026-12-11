// 2026-09-16 (maintainer, after the Series E post-mortem): "start caffeinate at the
// start of all testing."
//
// `caffeinate.mjs` is the task-scoped guard AGENTS.md asks for before GUI
// automation: one supervisor, one `/usr/bin/caffeinate -dimsu` child, a state
// file naming both, SIGTERM to stop. It was a step a person ran by hand, and
// on 2026-09-01 it was not run and an idle lock cost a release refresh. Every
// test runner now starts it itself and stops it when it is done, so the rule
// cannot be forgotten. Nesting is fine: the inner runner sees the outer's
// guard already running and simply does not own one.
import { spawn } from 'node:child_process';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const CAFFEINATE_SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), 'caffeinate.mjs');
const START_TIMEOUT_MS = 5_000;
const STOP_TIMEOUT_MS = 5_000;

/**
 * Start the guard, or find it already running.
 *
 * Resolves to a handle with `stop()` when this call owns the guard, and to
 * null when one is already up (the supervisor refuses a second with
 * "already running" and exits non-zero). Any other failure to start is thrown:
 * a test run that thinks it is caffeinated and is not is the 2026-09-01 case.
 */
export async function startCaffeinate({ label = 'testing', log = (line) => process.stderr.write(line) } = {}) {
  const child = spawn(process.execPath, [CAFFEINATE_SCRIPT, 'run'], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk) => { stdout += chunk; });
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  const exited = new Promise((resolve) => child.once('exit', (code, signal) => resolve({ code, signal })));

  const started = await new Promise((resolve) => {
    const deadline = setTimeout(() => resolve({ timedOut: true }), START_TIMEOUT_MS);
    const poll = () => {
      if (/"running":\s*true/u.test(stdout)) {
        clearTimeout(deadline);
        resolve({ running: true });
      }
    };
    child.stdout.on('data', poll);
    exited.then((result) => {
      clearTimeout(deadline);
      resolve({ exited: result });
    });
  });

  if (started.running) {
    log(`caffeinate: guard up for ${label} (supervisor ${child.pid})\n`);
    return {
      pid: child.pid,
      async stop() {
        if (child.exitCode !== null || child.signalCode !== null) return;
        child.kill('SIGTERM');
        const result = await Promise.race([
          exited,
          new Promise((resolve) => setTimeout(() => resolve({ timedOut: true }), STOP_TIMEOUT_MS)),
        ]);
        if (result.timedOut) {
          log('caffeinate: supervisor did not stop after SIGTERM; leaving it for `caffeinate.mjs stop`\n');
        }
      },
    };
  }
  if (started.exited && /already running/u.test(stderr)) {
    log(`caffeinate: a guard is already up; ${label} runs under it\n`);
    return null;
  }
  child.kill('SIGTERM');
  const why = started.timedOut ? 'did not report running in time' : (stderr.trim() || `exited ${started.exited?.code ?? started.exited?.signal}`);
  throw new Error(`BLOCKED: the caffeinate guard could not start for ${label}: ${why}`);
}

/** Run `body` under the guard, stopping it however `body` ends, if this call owned it. */
export async function withCaffeinate(label, body) {
  // On CI nothing sleeps and `caffeinate` may not exist (Linux runners).
  if (process.env.CI) return body();
  const owned = await startCaffeinate({ label });
  try {
    return await body();
  } finally {
    if (owned) await owned.stop();
  }
}
