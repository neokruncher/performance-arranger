import {
  preparePersistenceRoundTrip,
  resumePersistenceRoundTripPreparation,
} from './persist-roundtrip.mjs';

try {
  const resume = process.argv.includes('--resume');
  const state = resume
    ? await resumePersistenceRoundTripPreparation()
    : await preparePersistenceRoundTrip();
  process.stdout.write(`${JSON.stringify({
    ok: true,
    phase: state.phase,
    scratchSet: state.scratchSet,
    resumedAfterVerifiedPut: state.resumedAfterVerifiedPut ?? false,
    deviceReload: state.deviceReload,
    next: 'Save the scratch Set; then run finish-persist-save.mjs before human quit.',
  }, null, 2)}\n`);
} catch (error) {
  process.stderr.write(`${error.stack ?? error.message}\n`);
  process.exitCode = 2;
}
