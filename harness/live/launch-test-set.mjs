import { access } from 'node:fs/promises';
import process from 'node:process';
import { assertAllowedTestSet, LIVE_APP, TEST_SET } from './config.mjs';
import { archiveJournals } from './archive-journals.mjs';
import { admitMachineConditions } from './machine-quiet.mjs';
import { getLivePreflight } from './preflight.mjs';
import { assertAssistiveAccess, assertScreenUnlocked, liveIsRunning, requestOpenTestSet } from './process.mjs';
import { quitLiveForTesting } from './quit-live.mjs';

const READY_TIMEOUT_MS = 90_000;
const POLL_MS = 500;

function delay(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

export async function launchTestSet(expectedSetPath = TEST_SET) {
  const approvedSetPath = assertAllowedTestSet(expectedSetPath);
  // Fail here rather than after Live is up and the guarded quit cannot run.
  await assertScreenUnlocked('a live harness run');
  await assertAssistiveAccess('a live harness run');
  // 2026-09-16 (the maintainer): a Live already running is quit, not refused. The
  // harness still never launches INTO a running instance: it ends that one
  // first, discarding its unsaved changes with the Set's name on the record,
  // and only then opens the approved fixture into a fresh Live.
  if (await liveIsRunning()) {
    await quitLiveForTesting({ reason: `launching ${approvedSetPath}` });
  }
  await admitMachineConditions();
  // Booting the runtime evicts all but the newest three HUD journals. Take a
  // copy first — a failed-smoke journal is the only evidence we get.
  await archiveJournals();
  await access(approvedSetPath);

  await requestOpenTestSet(approvedSetPath, LIVE_APP);
  const deadline = Date.now() + READY_TIMEOUT_MS;
  let last;
  let firstAuthorizedHeartbeat;
  while (Date.now() < deadline) {
    last = await getLivePreflight(approvedSetPath);
    if (last.authorized) {
      if (
        firstAuthorizedHeartbeat !== undefined
        && last.heartbeatObservedAtUnixMs > firstAuthorizedHeartbeat
      ) {
        return last;
      }
      firstAuthorizedHeartbeat = last.heartbeatObservedAtUnixMs;
    }
    await delay(POLL_MS);
  }
  throw new Error(`BLOCKED: Live did not reach an authorized exact-Set heartbeat: ${last?.reasons?.join('; ')}`);
}

export async function launchCanonicalTestSet() {
  return launchTestSet(TEST_SET);
}

if (process.argv[1] === new URL(import.meta.url).pathname) {
  try {
    const result = await launchTestSet(process.argv[2] || TEST_SET);
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 2;
  }
}
