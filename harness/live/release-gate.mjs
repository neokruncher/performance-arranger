import { spawn } from 'node:child_process';
import process from 'node:process';
import { REPO_ROOT } from './config.mjs';
import { INCONCLUSIVE_LIVE_GATE_EXIT_CODE } from './live-gate-outcome.mjs';

export function runReleaseLiveGate({ spawnProcess = spawn } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawnProcess('npm', ['run', 'test:live'], {
      cwd: REPO_ROOT,
      stdio: 'inherit',
      env: process.env,
    });
    child.on('exit', (code) => {
      const childExitCode = code ?? 1;
      if (childExitCode === 0) {
        resolve({ exitCode: 0 });
        return;
      }
      const message = childExitCode === INCONCLUSIVE_LIVE_GATE_EXIT_CODE
        ? `inconclusive: test:live reported adapter stalls (exit ${childExitCode})`
        : `BLOCKED: test:live gate failed with exit ${childExitCode}`;
      const error = new Error(message);
      error.childExitCode = childExitCode;
      error.exitCode = 2;
      reject(error);
    });
    child.on('error', reject);
  });
}
