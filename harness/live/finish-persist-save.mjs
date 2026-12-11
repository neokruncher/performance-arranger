import { finishSavedPersistenceGate } from './persist-roundtrip.mjs';

try {
  const state = await finishSavedPersistenceGate();
  process.stdout.write(`${JSON.stringify({
    ok: true,
    phase: state.phase,
    scratchSet: state.scratchSet,
    next: 'Human: quit Live without saving the disposable-device removal.',
  }, null, 2)}\n`);
} catch (error) {
  process.stderr.write(`${error.stack ?? error.message}\n`);
  process.exitCode = 2;
}
