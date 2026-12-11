// S4b (2026-09-14): do the committed templates open anywhere?
//
// Hypothesis. S4a emptied every absolute `Path` in both template Sets. Loaded
// from a fresh Live Project that holds only the committed bytes, each template
// still loads the Arranger from the User Library by its relative reference
// alone (the runtime hands off and loads the template's plan), and the Demo's
// groove resolves inside the Project. Nothing offline answers it: how Live
// resolves an empty `Path` is Live's.
//
// Negative control. The same Demo with `Samples/` absent must FAIL the groove
// check; a check that also passes there cannot tell an online sample from an
// offline one (V8: a relative-reference check was green over a Set Live could
// not resolve).
//
// The Project is the persistence scratch Project the harness already wipes and
// rebuilds (createFreshPersistenceCopy), so no new approved fixture: the
// committed Set is written as the scratch Set, and quit discards it through
// the verified-scratch path.
//
// usage: node harness/live/template-portability-probe.mjs
//   Requires stopped Live and an unlocked screen. Writes
//   harness/out/s4b-portability.json; exits 0 when every case meets its
//   expectation, 1 otherwise, 2 when the run itself failed.
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { access, mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { promisify } from 'node:util';
import {
  DEMO_ASSET_SAMPLE,
  DEMO_ASSET_SLOT,
  DEMO_ASSET_TRACK,
  TEMPLATE_DEMO_SHOW_NAME,
} from '../../core/fixtures/demo-template.js';
import { templateStarterShow } from '../../core/fixtures/starter-template.js';
import { PERSISTENCE_TEST_SET, REPO_ROOT } from './config.mjs';
import { createFreshPersistenceCopy, ensureLiveReady } from './live.mjs';
import { assertScreenUnlocked, liveIsRunning } from './process.mjs';
import { quitVerifiedLive } from './quit-live.mjs';
import {
  requestRuntime,
  shutdownShellRuntime,
  waitForHealthyRuntime,
  waitForRuntimeHandoff,
} from './shell-runtime.mjs';

const OUT = path.join(REPO_ROOT, 'harness', 'out');
export const ARTIFACT = path.join(OUT, 's4b-portability.json');
const SETTLE_MS = 60_000;
const delay = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));
const run = promisify(execFile);

export const CASES = Object.freeze([
  Object.freeze({
    id: 'starter',
    set: 'template/Performance Arranger Starter.als',
    planName: templateStarterShow().name,
    samples: false,
    groove: null,
  }),
  Object.freeze({
    id: 'demo',
    set: 'template/Performance Arranger Demo.als',
    planName: TEMPLATE_DEMO_SHOW_NAME,
    samples: true,
    groove: 'online',
  }),
  Object.freeze({
    id: 'demo-without-samples',
    set: 'template/Performance Arranger Demo.als',
    planName: TEMPLATE_DEMO_SHOW_NAME,
    samples: false,
    groove: 'not-online',
  }),
]);

/**
 * The verdict for one opened template. Pure: the probe gathers the facts.
 * `groove` is { hasClip, fileIdentity, exists } for the Demo's asset slot.
 */
export function judgeTemplateOpen({ testCase, handoff, planName, groove, projectDirectory }) {
  const reasons = [];
  if (!handoff) reasons.push('the Arranger runtime never handed off (device not resolved?)');
  if (handoff && planName !== testCase.planName) {
    reasons.push(`the runtime loaded plan "${planName}", expected "${testCase.planName}"`);
  }
  let grooveOnline = null;
  if (testCase.groove) {
    const identity = groove?.fileIdentity ?? '';
    const inside = identity !== ''
      && path.resolve(identity).startsWith(`${path.resolve(projectDirectory)}${path.sep}`);
    grooveOnline = Boolean(groove?.hasClip && identity && groove.exists && inside);
    if (testCase.groove === 'online' && !grooveOnline) {
      reasons.push(`the groove is not online inside the Project: ${JSON.stringify(groove ?? null)}`);
    }
    if (testCase.groove === 'not-online' && grooveOnline) {
      reasons.push('control: the groove check passed with Samples/ absent, so it cannot see an offline sample');
    }
  }
  return { id: testCase.id, ok: reasons.length === 0, reasons, planName: planName ?? null, grooveOnline, groove: groove ?? null };
}

async function committedBytes(relative) {
  const { stdout } = await run('git', ['show', `HEAD:${relative}`], {
    cwd: REPO_ROOT,
    encoding: 'buffer',
    maxBuffer: 64 * 1024 * 1024,
  });
  return stdout;
}

async function exists(file) {
  try {
    await access(file);
    return true;
  } catch {
    return false;
  }
}

async function settledState(record) {
  const deadline = Date.now() + SETTLE_MS;
  let state;
  while (Date.now() < deadline) {
    state = (await requestRuntime(record, { route: '/state' })).body?.state;
    if (['idle', 'prepared', 'error'].includes(state?.performance?.status)
      && state?.preflight?.status !== 'running') return state;
    await delay(500);
  }
  return state;
}

export async function openCase(testCase, { beforeQuit } = {}) {
  const scratchSet = await createFreshPersistenceCopy();
  const projectDirectory = path.dirname(scratchSet);
  const setBytes = await committedBytes(testCase.set);
  await writeFile(scratchSet, setBytes);
  const samples = path.join(projectDirectory, 'Samples');
  await rm(samples, { recursive: true, force: true });
  if (testCase.samples) {
    await mkdir(samples, { recursive: true });
    await writeFile(path.join(samples, DEMO_ASSET_SAMPLE), await committedBytes(`template/Samples/${DEMO_ASSET_SAMPLE}`));
  }
  const setSha256 = createHash('sha256').update(setBytes).digest('hex');

  const launchedAt = Date.now();
  const launched = await ensureLiveReady(scratchSet);
  const facts = { testCase, projectDirectory, handoff: false };
  const evidence = { liveVersion: launched.liveVersion, observerBuild: launched.heartbeatBuild };
  try {
    const record = await waitForRuntimeHandoff({ notBeforeUnixMs: launchedAt, timeoutMs: 120_000 })
      .catch(() => null);
    if (record) {
      await waitForHealthyRuntime(record, 90_000);
      facts.handoff = true;
      const state = await settledState(record);
      evidence.performance = state?.performance?.status ?? null;
      evidence.hudState = state?.hud?.performanceState ?? null;
      evidence.provenance = (await requestRuntime(record, { route: '/provenance' })).body ?? null;
      if (beforeQuit) evidence.extra = await beforeQuit({ record, evidence });
      facts.planName = (await requestRuntime(record, { route: '/plan', timeoutMs: 10_000 })).body?.plan?.name;
      if (testCase.groove) {
        const refresh = await requestRuntime(record, {
          method: 'POST', route: '/editor/assets/refresh', timeoutMs: 30_000,
        });
        evidence.assetRefreshStatus = refresh.status;
        const slot = (refresh.body?.inventory?.descriptors ?? [])
          .find(({ track, slot: index }) => track === DEMO_ASSET_TRACK && index === DEMO_ASSET_SLOT);
        facts.groove = slot
          ? {
            hasClip: slot.hasClip,
            fileIdentity: slot.fileIdentity,
            exists: slot.fileIdentity ? await exists(slot.fileIdentity) : false,
          }
          : undefined;
      }
      await shutdownShellRuntime();
    }
  } finally {
    process.stderr.write(`s4b: ${testCase.id} measured ${JSON.stringify({ ...judgeTemplateOpen(facts), evidence })}\n`);
    evidence.quit = await quitVerifiedLive({
      expectedLoadedBuild: launched.heartbeatBuild,
      expectedSetPath: PERSISTENCE_TEST_SET,
      discardVerifiedScratchSha256: setSha256,
    });
  }
  return { ...judgeTemplateOpen(facts), setSha256, evidence };
}

export async function runTemplatePortabilityProbe() {
  await assertScreenUnlocked('the template portability probe');
  if (await liveIsRunning()) throw new Error('BLOCKED: the template portability probe requires stopped Live');
  const artifact = {
    schemaVersion: 1,
    artifact: 'S4b-template-portability',
    producedAt: new Date().toISOString(),
    commit: (await run('git', ['rev-parse', 'HEAD'], { cwd: REPO_ROOT })).stdout.trim(),
    ok: false,
    results: [],
  };
  await mkdir(OUT, { recursive: true });
  // Written after every case: a failed quit must not take the earlier
  // measurements with it (the first run lost all three that way).
  for (const testCase of CASES) {
    process.stderr.write(`s4b: opening ${testCase.id}\n`);
    try {
      artifact.results.push(await openCase(testCase));
    } catch (error) {
      artifact.results.push({ id: testCase.id, ok: false, reasons: [`run failed: ${error?.message ?? error}`] });
      await writeFile(ARTIFACT, `${JSON.stringify(artifact, null, 2)}\n`);
      throw error;
    }
    const last = artifact.results.at(-1);
    process.stderr.write(`s4b: ${testCase.id} ${last.ok ? 'ok' : `FAIL ${last.reasons.join('; ')}`}\n`);
    await writeFile(ARTIFACT, `${JSON.stringify(artifact, null, 2)}\n`);
  }
  artifact.ok = artifact.results.every(({ ok }) => ok);
  await writeFile(ARTIFACT, `${JSON.stringify(artifact, null, 2)}\n`);
  return artifact;
}

if (process.argv[1] === new URL(import.meta.url).pathname) {
  try {
    const artifact = await runTemplatePortabilityProbe();
    for (const result of artifact.results) {
      process.stdout.write(`${result.ok ? 'ok ' : 'FAIL'} ${result.id} | plan ${result.planName}`
        + ` | groove online ${result.grooveOnline}${result.reasons.length ? ` | ${result.reasons.join('; ')}` : ''}\n`);
    }
    process.stdout.write(`artifact: ${path.relative(REPO_ROOT, ARTIFACT)}\n`);
    if (!artifact.ok) process.exitCode = 1;
  } catch (error) {
    process.stderr.write(`${error?.stack ?? error}\n`);
    process.exitCode = 2;
  }
}
