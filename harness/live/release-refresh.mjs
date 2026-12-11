// One-command release refresh (F8R runbook, automated):
//   build production from source -> refresh the native harness payloads
//   -> audit both devices -> re-baseline User Library staging
//   -> cold-load the exact production artifact
//   -> real-Live adapter semantics -> full ten-song test:live gate.
//
// usage: node harness/live/release-refresh.mjs [--skip-gate] [--offline]
//                                               [--skip-semantics]
//   --offline         stop after audits + staging re-baseline (no Live at all)
//   --skip-gate       run the provenance cold-load but skip the ten-song gate
//   --skip-semantics  skip the adapter-contract check (see the 2026-09-01
//                     stopTrackNow finding in the remediation ledger)
//
// Requires: stopped Live and a quiet machine. The replace-only repacker is
// tools/amxd-repack.mjs (moved into this repo 2026-12-10). Do NOT set ARRANGER_USER_LIBRARY: this header
// asked for it until 2026-09-06, contrary to AGENTS.md — the library is found
// by marker, and the override exists only to be refused when it disagrees.
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFile, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { promisify } from 'node:util';
import { REPO_ROOT, TEST_SET, assertAllowedTestSet } from './config.mjs';
import { resetHarnessSet } from './live.mjs';
import { withCaffeinate } from './caffeinate-guard.mjs';
import { proveStagedProduction } from './production-cold-load.mjs';
import { observedSetPath } from './preflight.mjs';
import { liveIsRunning } from './process.mjs';
import {
  admitMachineConditions,
  assessMachineQuiet,
  collectMachineQuietObservation,
} from './machine-quiet.mjs';
import { runReleaseLiveGate } from './release-gate.mjs';
import { runSemanticsGate } from './semantics-gate.mjs';
import { quitVerifiedLive } from './quit-live.mjs';
import { shutdownShellRuntime } from './shell-runtime.mjs';
import { arrangerStagingPaths, resolveUserLibrary } from './user-library.mjs';
import { gateStampStatus } from '../../tools/gate-stamps.mjs';
import { homeDirectoryPaths, normalizePatcherPaths } from '../../tools/amxd-normalize-paths.mjs';
import { frozenBankDrift, syncFrozenPatcher, unexplainedBoxDrift } from '../../tools/amxd-patcher-sync.mjs';

const execFileAsync = promisify(execFile);
const TOOLS = path.join(REPO_ROOT, 'tools');
const BUILD_DIR = path.join(REPO_ROOT, 'device', 'build');
const PRODUCTION_AMXD = path.join(REPO_ROOT, 'device', 'Arranger.amxd');
const TEST_AMXD = path.join(BUILD_DIR, 'Arranger-test.amxd');
const OBSERVER_BUILD = 'kr-observer-5';

const sha256 = async (file) => createHash('sha256').update(await readFile(file)).digest('hex');
const short = (hex) => hex.slice(0, 16);

async function run(command, args, options = {}) {
  const { stdout } = await execFileAsync(command, args, {
    cwd: REPO_ROOT,
    maxBuffer: 16 * 1024 * 1024,
    ...options,
  });
  return stdout;
}

async function auditDevice(file) {
  return JSON.parse(await run('node', [path.join(TOOLS, 'amxd-audit.mjs'), file]));
}

/** The absolute device/build paths the frozen box text executes (shadowing). */
async function shadowTargets(amxdFile) {
  const text = (await readFile(amxdFile)).toString('latin1');
  return [...new Set(text.match(/device\/build\/[\w.-]+\.(?:mjs|js)/g) ?? [])]
    .map((relative) => path.join(REPO_ROOT, relative.startsWith('device') ? relative : relative));
}

async function repackStalePayloads(amxdFile, desired) {
  const audit = await auditDevice(amxdFile);
  const steps = [];
  let current = amxdFile;
  for (const entry of audit.entries) {
    if (entry.type !== 'TEXT') continue;
    const source = desired(entry.name);
    if (!source) throw new Error(`BLOCKED: no desired source mapped for embedded dependency ${entry.name}`);
    const want = await sha256(source);
    if (entry.sha256 === want) continue;
    const out = `${amxdFile}.repack-${steps.length}.tmp`;
    await rm(out, { force: true });
    const result = JSON.parse(await run('node', [
      path.join(TOOLS, 'amxd-repack.mjs'),
      '--in', current,
      '--name', entry.name,
      '--expected-sha256', entry.sha256,
      '--payload', source,
      '--out', out,
    ]));
    if (current !== amxdFile) await rm(current, { force: true });
    current = out;
    steps.push({ name: entry.name, old: short(entry.sha256), new: short(result.replaced.newSha256) });
  }
  if (current !== amxdFile) {
    await rm(amxdFile, { force: true });
    await rename(current, amxdFile);
  }
  return { file: amxdFile, sha256: await sha256(amxdFile), replaced: steps };
}

/**
 * P2: no artifact may name the machine it was frozen on.
 *
 * A Max freeze writes the absolute path of each dependency into the `v8` and
 * `node.script` box texts, so the committed device carried
 * `/Users/performer/code/performance-arranger/device/build/...` and a freeze on any
 * other machine would rewrite them to that machine's and break the first. The
 * bare filename is what `tools/build-shell-runtime.mjs` already emits and what
 * the container's own `dependency_cache` declares.
 *
 * Runs after the repack and before the byte audit, so what gets audited and
 * staged is what gets committed. Idempotent: a device already normalised, or
 * frozen machine-neutrally, comes back byte-identical.
 */
async function normalizeDependencyPaths(amxdFile) {
  const original = await readFile(amxdFile);
  const { buffer, rewrites } = normalizePatcherPaths(original);
  if (rewrites.length) await writeFile(amxdFile, buffer);
  const remaining = homeDirectoryPaths(buffer);
  if (remaining.length) {
    throw new Error(
      `BLOCKED: ${path.basename(amxdFile)} still names a home directory after `
      + `normalisation: ${remaining.join(', ')}`,
    );
  }
  return { rewrites: rewrites.map(({ name, removed }) => `${name} <- ${removed}`) };
}

/**
 * Do not measure our own writeback.
 *
 * Steps 1-5 write about six megabytes — two rebuilt bundles and their frozen
 * copies, then three staging copies into the User Library — and step 6's
 * admission check samples the disk one to three seconds later. On 2026-09-06
 * that check refused the gate twice at 808 and 1,220 tps against a 300 tps
 * limit, on a machine whose idle floor measured 28-47 tps. The release path
 * was blocking on I/O it had just produced, and would do so on any machine.
 *
 * This lowers nothing: `admitMachineConditions` still runs, unchanged, and still
 * refuses a genuinely busy machine. It only declines to start sampling while
 * our own writes are still in flight.
 */
async function waitForDiskToSettle({ timeoutMs = 120_000 } = {}) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    const result = assessMachineQuiet(await collectMachineQuietObservation());
    const disk = result.blockers.find(({ signal }) => signal === 'disk0');
    if (!disk) return { settled: true, waitedMs: timeoutMs - (deadline - Date.now()) };
    last = disk.summary;
  }
  // Not a refusal of its own: hand the decision back to the real check, which
  // will refuse with its own wording and its own evidence.
  return { settled: false, last };
}

/**
 * A frozen patcher is a snapshot of `device/Arranger.maxpat` taken whenever
 * someone last opened Max, and until 2026-09-06 nothing ever compared it with
 * anything again.
 *
 * S10 (cec74d2) rewired the transport tick through the v8 bridge so it carries
 * a timestamp. The production container was refrozen; the harness one was not,
 * so it kept emitting the old single-argument `transport_tick`, the runtime
 * dropped every tick for want of a finite observedAtUnixMs, and
 * `npm run test:live:semantics` failed on `transport.tick_unavailable` — for
 * however long, silently, because a frozen patcher was write-only.
 *
 * Now the release path reads it back. Per-build boxes are exempt; anything
 * else that differs from source is brought into step, and any drift that
 * survives blocks the release rather than shipping.
 */
async function syncPatcherWiring(amxdFile, sourcePatcher) {
  const before = await readFile(amxdFile);
  const { buffer, rewrites } = syncFrozenPatcher(before, sourcePatcher);
  if (rewrites.length) await writeFile(amxdFile, buffer);
  const drift = [...unexplainedBoxDrift(buffer, sourcePatcher), ...frozenBankDrift(buffer, sourcePatcher)];
  if (drift.length) {
    throw new Error(
      `BLOCKED: ${path.basename(amxdFile)} patcher still differs from `
      + `device/Arranger.maxpat: ${drift.map(({ id }) => id).join(', ')}`,
    );
  }
  return rewrites.map(({ id, from, to }) => `${id}: ${from} -> ${to}`);
}

async function byteAudit(amxdFile, bundle, { expectCmd }) {
  const report = JSON.parse(await run('node', [
    path.join(REPO_ROOT, 'tools', 'audit-refreeze.mjs'),
    amxdFile,
    bundle,
    path.join(REPO_ROOT, 'device', 'src', 'lom-bridge', 'spike-v8.js'),
  ]));
  if (report.bundleOffset < 0) throw new Error(`BLOCKED: bundle bytes not embedded in ${amxdFile}`);
  if (report.bridgeOffset < 0) throw new Error(`BLOCKED: bridge bytes not embedded in ${amxdFile}`);
  if (report.cmdRoute !== expectCmd) {
    throw new Error(`BLOCKED: /cmd presence in ${amxdFile} is ${report.cmdRoute}, expected ${expectCmd}`);
  }
  return report;
}

const offline = process.argv.includes('--offline');
const skipGate = process.argv.includes('--skip-gate');
const skipSemantics = process.argv.includes('--skip-semantics');

try {
  if (await liveIsRunning()) {
    throw new Error('BLOCKED: release refresh requires stopped Live on a quiet machine');
  }
  if (!offline) await admitMachineConditions();

  console.log('1/8 build the production device from source and compile the harness bundle');
  await run('npm', ['run', 'build:device'], { env: { ...process.env, ARRANGER_BUILD_OUT: '' } });
  await run(process.execPath, [path.join('tools', 'build-shell-runtime.mjs'), '--test'], {
    env: { ...process.env, ARRANGER_BUILD_OUT: BUILD_DIR },
  });
  const productionBundle = path.join(BUILD_DIR, 'arranger.bundle.mjs');
  const testBundle = path.join(BUILD_DIR, 'arranger.test.bundle.mjs');
  const bridgeSource = path.join(REPO_ROOT, 'device', 'src', 'lom-bridge', 'spike-v8.js');

  console.log('2/8 refresh absolute-path shadows');
  const desiredShadowSource = (file) => {
    if (file.endsWith('.js')) return bridgeSource;
    return file.endsWith('-test.mjs') ? testBundle : productionBundle;
  };
  const shadows = await shadowTargets(TEST_AMXD);
  for (const file of shadows) {
    await copyFile(desiredShadowSource(file), file);
    console.log(`  shadow ${path.basename(file)} <- ${path.basename(desiredShadowSource(file))}`);
  }

  console.log('3/8 repack stale embedded payloads (C0A revision)');
  const desiredEmbedded = (bundle) => (name) => {
    if (name.endsWith('.js')) return bridgeSource;
    if (name.endsWith('.mjs')) return bundle;
    return null;
  };
  const test = await repackStalePayloads(TEST_AMXD, desiredEmbedded(testBundle));
  console.log(`  production ${short(await sha256(PRODUCTION_AMXD))} built from source`);
  console.log(`  test ${short(test.sha256)} replaced ${JSON.stringify(test.replaced)}`);

  console.log('3b/8 normalise frozen dependency paths (P2)');
  const { rewrites: paths } = await normalizeDependencyPaths(TEST_AMXD);
  console.log(`  harness: ${paths.length ? paths.join('; ') : 'already machine-neutral'}`);

  console.log('3c/8 sync frozen patcher wiring to device/Arranger.maxpat');
  const sourcePatcher = JSON.parse(
    await readFile(path.join(REPO_ROOT, 'device', 'Arranger.maxpat'), 'utf8'),
  ).patcher;
  const wiring = await syncPatcherWiring(TEST_AMXD, sourcePatcher);
  console.log(`  harness: ${wiring.length ? wiring.join('; ') : 'already in step'}`);

  console.log('4/8 repo byte audits');
  await byteAudit(PRODUCTION_AMXD, productionBundle, { expectCmd: false });
  await byteAudit(TEST_AMXD, testBundle, { expectCmd: true });

  console.log('5/8 re-baseline User Library staging');
  const staging = arrangerStagingPaths(await resolveUserLibrary());
  await copyFile(PRODUCTION_AMXD, staging.device);
  await copyFile(productionBundle, staging.runtime);
  await copyFile(bridgeSource, staging.bridge);

  if (offline) {
    console.log('offline mode: stopping before Live work');
  } else {
    const settle = await waitForDiskToSettle();
    console.log(`  disk settle before admission: ${JSON.stringify(settle)}`);

    console.log('6/8 cold-load the source-built production device and verify its provenance');
    const provenance = await withCaffeinate('release production cold-load', () => proveStagedProduction());
    console.log(`  ${JSON.stringify(provenance)}`);

    // The cheap rung before the expensive one: seconds to prove the adapter
    // contract still holds, versus eight minutes to discover one broken
    // assumption per gate run (2026-09-01, twice).
    if (skipSemantics) {
      console.log('7/8 skipped (--skip-semantics)');
    } else {
      // H1: a gate whose stamp still describes this tree is not re-run. That is
      // The maintainer's rule made mechanical - the tier follows the diff, not the plan
      // author - and it is why an editor wording change no longer costs a
      // semantics boot. A stale stamp says what staled it.
      const semanticsStamp = await gateStampStatus('test:live:semantics', {
        deviceSha256: await sha256(TEST_AMXD),
      });
      if (semanticsStamp.current) {
        console.log(`7/8 real-Live adapter semantics — skipped, ${semanticsStamp.reason}`);
      } else {
        console.log(`7/8 real-Live adapter semantics (${semanticsStamp.reason})`);
        console.log(`  ${JSON.stringify(await runSemanticsGate())}`);
      }
    }

    try {
      if (skipGate) {
        console.log('8/8 skipped (--skip-gate)');
      } else {
        const gateStamp = await gateStampStatus('test:live', {
          deviceSha256: await sha256(PRODUCTION_AMXD),
        });
        if (gateStamp.current) {
          console.log(`8/8 ten-song test:live gate — skipped, ${gateStamp.reason}`);
        } else {
          console.log(`8/8 ten-song test:live gate (${gateStamp.reason})`);
          await runReleaseLiveGate();
        }
      }
    } finally {
      // V0: the documented ordering is release:refresh then verify:release, and
      // the Live gates in verify:release refuse while Live runs. The ten-song gate leaves Live up,
      // so on 2026-09-04 the very next command died with "BLOCKED: test:live
      // requires stopped Live" after spending lint and the whole unit suite.
      //
      // V1b: in a finally, not on the success path. V0 put it after the gate,
      // so when the gate threw on 2026-09-06 Live was left running — the exact
      // problem V0 fixed, failing at the moment it matters most, because a
      // failed gate is precisely when someone wants to rerun.
      //
      // Guarded path only, and a no-op when the Live steps were skipped because
      // the provenance cold-load already quit. A cleanup failure must not
      // replace the real error, so it is reported and swallowed.
      try {
        if (await liveIsRunning()) {
          console.log('cleanup: guarded Live quit');
          try {
            await shutdownShellRuntime();
          } catch (shutdownError) {
            // The ten-song gate leaves no runtime handoff behind, so reading
            // one throws ENOENT. There is nothing to shut down in that case,
            // and it must not skip the quit — on 2026-09-06 it did exactly
            // that, defeating the cleanup with its own first line.
            console.error(`cleanup: runtime shutdown skipped: ${shutdownError.message}`);
          }
          // H3: quit the Set this run actually left open. The ten-song gate
          // ends on the persistence copy - it saves a scratch Set and reopens
          // it - so a hardcoded TEST_SET here failed with "open Set path does
          // not match" and left Live running, which then blocks the next gate
          // on "requires stopped Live". Three manual quits across 2026-09-07
          // and 2026-09-08. The observation is still passed through
          // assertAllowedTestSet, so a Live holding anything that is not an
          // approved harness fixture is refused rather than quit.
          const openSetPath = assertAllowedTestSet(await observedSetPath() ?? TEST_SET);
          await resetHarnessSet(openSetPath);
          await quitVerifiedLive({
            expectedLoadedBuild: OBSERVER_BUILD,
            expectedSetPath: openSetPath,
          });
        }
      } catch (cleanupError) {
        console.error(`cleanup: guarded Live quit failed: ${cleanupError.message}`);
      }
    }
  }

  console.log(JSON.stringify({
    ok: true,
    production: { sha256: await sha256(PRODUCTION_AMXD), builtFrom: 'source' },
    test: { sha256: await sha256(TEST_AMXD), replaced: test.replaced },
  }, null, 2));
} catch (error) {
  console.error(error.stack ?? error.message);
  process.exitCode = 2;
}
