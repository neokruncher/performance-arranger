// F8c — author the committed blank starter template from the canonical
// harness Set, stopping at the human grouping gate (LOM cannot create
// groups; Live 12.4 offers Cmd-G in the GUI only).
// F8d — author the committed demo template FROM the saved blank template
// (grouping inherited — no second GUI pass, no human gate).
//
// usage: node harness/live/author-template.mjs run|resume|verify [--demo]
//
//   run    — fresh persistence scratch copy, PRODUCTION staging verified,
//            production device loaded, starter show installed + persisted
//            into the device pattr (PUT /plan, delete/undo reload proof),
//            full standard rig provisioned by the runtime's own
//            POST /preflight (F7 routing defaults), then STOPS with the
//            blocked-for-grouping report and exit code 3. Live stays open.
//   resume — after the maintainer's grouping pass: observer read-back of group and
//            rig track names (fold state is not LOM-readable through the
//            frozen bridge — humanly confirmed here, byte-verified in the
//            saved XML), native File > Save on the scratch Set, copy to
//            template/Performance Arranger Starter.als, SHA-256,
//            full offline verification.
//   verify — offline checks of the committed template file only (no Live).
//
//   run --demo    — fresh scratch copy OF THE SAVED STARTER TEMPLATE plus
//            the committed groove sample inside the project's Samples
//            folder, Live booted on it (the frozen production device is
//            already embedded — no staging/load pass), the keys, bass and drum sounds loaded on
//            ARR-S1-MIDI through the frozen bridge's stock-device insert
//            (reached by staging the test runtime bundle and reloading the
//            device — the Set's embedded .amxd stays production), the
//            prepared groove clip created from the project-local sample,
//            demo show installed + persisted (PUT /plan read-back and the
//            same delete/undo reload proof, run on the RESTORED production
//            runtime), native File > Save, copy to
//            template/Performance Arranger Demo.als, SHA-256,
//            full offline verification. No human gate.
//   verify --demo — offline checks of the committed demo template only.
//   reblob [--demo] — S3b: rewrite only the committed template's plan Blob
//            from its template function (no Live), then the full offline
//            verification. A model change with no backward compatibility
//            refuses the saved plan otherwise; nothing else in the Set moves.
//   portable [--demo] — S4a: empty every absolute file reference fallback and
//            blank foreign preset pointers (template-lib portableFileRefs),
//            no Live, then the full offline verification.
import { createHash } from 'node:crypto';
import { copyFile, mkdir, open, readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { gunzipSync, gzipSync } from 'node:zlib';
import { PERSISTENCE_TEST_SET, REPO_ROOT } from './config.mjs';
import {
  createFreshPersistenceCopy,
  ensureLiveReady,
  loadArranger,
  reloadArranger,
} from './live.mjs';
import { sendObserverCommand } from './observer-command.mjs';
import { getLivePreflight } from './preflight.mjs';
import { liveIsRunning } from './process.mjs';
import { quitVerifiedLive } from './quit-live.mjs';
import { savePersistenceScratchSet } from './save-scratch-set.mjs';
import {
  requestRuntime,
  shutdownShellRuntime,
  waitForHealthyRuntime,
  waitForRuntimeHandoff,
} from './shell-runtime.mjs';
import { RealLiveAdapter } from './real-live-adapter.mjs';
import { refreshAuthorizedLooseStaging, stageAuthorized, STAGING_MODES } from './staging.mjs';
import {
  DEFAULT_TRACK_NAME_PATTERN,
  DEMO_ASSET_SAMPLE_FILE,
  DEMO_TEMPLATE_SET,
  demoAssetWaveBytes,
  EXPECTED_RIG_TRACK_NAMES,
  portableFileRefs,
  replacePlanBlobBytes,
  parseAlsTracks,
  TEMPLATE_GROUPS,
  TEMPLATE_SET,
  verifyDemoTemplateFile,
  verifyTemplateFile,
  verifyTemplateSetBytes,
} from './template-lib.mjs';
import {
  DEMO_ASSET_LABEL,
  DEMO_ASSET_SAMPLE,
  DEMO_ASSET_SLOT,
  DEMO_ASSET_TRACK,
  DEMO_INSTRUMENTS,
  templateDemoShow,
} from '../../core/fixtures/demo-template.js';
import { templateStarterShow } from '../../core/fixtures/starter-template.js';
import { serializePlan } from '../../core/model/normalize.js';
import { encodePlanBlob } from '../../device/src/plan-blob.mjs';

export const STATE_FILE = path.join(REPO_ROOT, 'harness', 'out', 'f8c-template-state.json');
export const DEMO_STATE_FILE = path.join(REPO_ROOT, 'harness', 'out', 'f8d-demo-template-state.json');
export const BLOCKED_FOR_GROUPING_EXIT_CODE = 3;

const PLAN_TIMEOUT_MS = 30_000;
const POLL_MS = 200;

const delay = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));

async function sha256(file) {
  return createHash('sha256').update(await readFile(file)).digest('hex');
}

async function writePrivateJson(file, value) {
  await mkdir(path.dirname(file), { recursive: true });
  const handle = await open(file, 'w', 0o600);
  try {
    await handle.truncate(0);
    await handle.writeFile(`${JSON.stringify(value, null, 2)}\n`, 'utf8');
  } finally {
    await handle.close();
  }
}

async function readState() {
  return JSON.parse(await readFile(STATE_FILE, 'utf8'));
}

async function waitForRuntimePlan(record, expectedPlanBytes, timeoutMs = PLAN_TIMEOUT_MS) {
  const deadline = Date.now() + timeoutMs;
  let observed;
  while (Date.now() < deadline) {
    const response = await requestRuntime(record, { route: '/plan', timeoutMs: 10_000 });
    if (response.status === 200 && response.body?.ok === true) {
      observed = serializePlan(response.body.plan);
      if (observed === expectedPlanBytes) return observed;
    }
    await delay(POLL_MS);
  }
  throw new Error('BLOCKED: runtime did not report the expected plan before the deadline');
}

function dumpTrackNames(dump) {
  return dump.song.tracks.map(({ name }) => name);
}

function rigOrderFromNames(names) {
  return names.filter((name) => EXPECTED_RIG_TRACK_NAMES.includes(name));
}

function leftoverTrackNames(names) {
  const expected = new Set([
    ...EXPECTED_RIG_TRACK_NAMES,
    ...TEMPLATE_GROUPS.map(({ name }) => name),
  ]);
  return names.filter((name) => !expected.has(name));
}

function groupingInstructions(leftovers, orderMatches) {
  const lines = [
    'BLOCKED-FOR-GROUPING — the rig is provisioned and the starter show is',
    'persisted in the device pattr. Live is open on the scratch Set and must',
    'stay open. Human gate (GUI only — the LOM cannot create groups):',
    '',
  ];
  let step = 0;
  for (const group of TEMPLATE_GROUPS) {
    step += 1;
    lines.push(`${step}. Select ${group.members[0]} … ${group.members.at(-1)} `
      + `(${group.members.length} tracks), press Cmd-G, and name the group `
      + `exactly "${group.name}".${group.folded ? ' Collapse (fold) this group.' : ''}`);
  }
  if (leftovers.length > 0) {
    step += 1;
    lines.push(`${step}. Delete the leftover harness tracks (the script may only `
      + `delete ARR- tracks): ${leftovers.join(', ')}.`);
  }
  step += 1;
  lines.push(`${step}. Tuck the returns (collapse/hide the Return tracks) — this view `
    + 'state is confirmed by eye; the harness cannot read it back.');
  step += 1;
  lines.push(`${step}. Optional: color the groups and tracks to taste. No scriptable `
    + 'color surface exists without bridge changes (frozen for F8), and the '
    + 'design note pins no palette.');
  if (!orderMatches) {
    step += 1;
    lines.push(`${step}. Drag tracks so the top-to-bottom order matches: `
      + `${EXPECTED_RIG_TRACK_NAMES.join(', ')}.`);
  }
  lines.push(
    '',
    'Do NOT save manually and do NOT quit Live — the resume step saves.',
    'Then run:',
    '  ARRANGER_USER_LIBRARY="<user library>" node harness/live/author-template.mjs resume',
    '(Per AGENTS.md, keep the caffeinate guard active for the GUI save:',
    ' node harness/live/caffeinate.mjs run)',
  );
  return lines.join('\n');
}

async function run() {
  if (await liveIsRunning()) {
    throw new Error('BLOCKED: Live must be stopped before authoring the template '
      + '(a fresh persistence scratch copy is required)');
  }
  const scratchSet = await createFreshPersistenceCopy();
  await ensureLiveReady(scratchSet);
  // A rebuild advances the production sources ahead of the User Library
  // baseline; the sanctioned refresh accepts staged bytes that match the
  // frozen device's embedded payload and re-baselines to current sources.
  await refreshAuthorizedLooseStaging({ expectedSetPath: scratchSet });
  const staging = await stageAuthorized({
    mode: STAGING_MODES.RELEASE,
    expectedSetPath: scratchSet,
  });

  const baseline = await sendObserverCommand('dump', {}, scratchSet);
  const baselineNames = dumpTrackNames(baseline);
  const strayArrTracks = baselineNames.filter((name) => name.startsWith('ARR-'));
  if (strayArrTracks.length > 0) {
    throw new Error(`BLOCKED: canonical scratch Set already contains ARR- tracks: ${strayArrTracks.join(', ')}`);
  }

  const loadedAt = Date.now();
  await loadArranger(scratchSet);
  const record = await waitForRuntimeHandoff({ notBeforeUnixMs: loadedAt });
  const runtime = await waitForHealthyRuntime(record, 60_000);
  if (runtime.harnessCommands) {
    throw new Error('BLOCKED: the loaded device exposes harness commands; the '
      + 'template must ship the production device (release staging)');
  }

  const show = templateStarterShow();
  const expectedPlanBytes = serializePlan(show);
  const written = await requestRuntime(record, {
    method: 'PUT',
    route: '/plan',
    body: show,
    timeoutMs: 30_000,
  });
  if (written.status !== 200 || written.body?.ok !== true) {
    throw new Error(`BLOCKED: starter show install failed: ${JSON.stringify(written.body)}`);
  }
  await waitForRuntimePlan(record, expectedPlanBytes);

  // The production runtime provisions the full standard rig itself — the
  // same F7 routing defaults a performer's Start would apply.
  const preflight = await requestRuntime(record, {
    method: 'POST',
    route: '/preflight',
    timeoutMs: 120_000,
  });
  if (preflight.status !== 200) {
    throw new Error(`BLOCKED: runtime preflight failed: ${JSON.stringify(preflight.body)}`);
  }

  const provisioned = await sendObserverCommand('dump', {}, scratchSet);
  const provisionedNames = dumpTrackNames(provisioned);
  const missingRig = EXPECTED_RIG_TRACK_NAMES.filter((name) => !provisionedNames.includes(name));
  if (missingRig.length > 0) {
    throw new Error(`BLOCKED: rig tracks missing after preflight: ${missingRig.join(', ')}`);
  }
  const rigOrder = rigOrderFromNames(provisionedNames);
  const orderMatches = rigOrder.join(' ') === EXPECTED_RIG_TRACK_NAMES.join(' ');

  // Persistence proof before the human gate: delete/undo-reload the device
  // and confirm the pattr blob restores the starter show.
  await shutdownShellRuntime();
  const reloadAt = Date.now();
  const reloaded = await reloadArranger(scratchSet);
  const secondRecord = await waitForRuntimeHandoff({ notBeforeUnixMs: reloadAt });
  await waitForHealthyRuntime(secondRecord, 60_000);
  await waitForRuntimePlan(secondRecord, expectedPlanBytes);

  const leftovers = leftoverTrackNames(provisionedNames);
  const state = {
    schemaVersion: 1,
    phase: 'blocked-for-grouping',
    scratchSet,
    expectedPlanBytes,
    stagingHashes: staging.hashes,
    rigOrderMatches: orderMatches,
    leftoverTracks: leftovers,
    deviceReload: { method: reloaded.method, trackName: reloaded.trackName },
    preparedAtUnixMs: Date.now(),
    preparedSetMtimeMs: (await stat(scratchSet)).mtimeMs,
  };
  await writePrivateJson(STATE_FILE, state);
  console.log(JSON.stringify(state, null, 2));
  console.log('');
  console.log(groupingInstructions(leftovers, orderMatches));
  process.exitCode = BLOCKED_FOR_GROUPING_EXIT_CODE;
}

async function resume() {
  const state = await readState();
  if (state.phase !== 'blocked-for-grouping') {
    throw new Error(`BLOCKED: resume expects phase blocked-for-grouping, found ${state.phase}`);
  }
  if (state.scratchSet !== PERSISTENCE_TEST_SET) {
    throw new Error('BLOCKED: template authoring is restricted to the persistence scratch Set');
  }
  const preflight = await getLivePreflight(PERSISTENCE_TEST_SET);
  if (!preflight.authorized) {
    throw new Error(`BLOCKED: ${preflight.reasons.join('; ')}`);
  }
  const record = await waitForRuntimeHandoff();
  await waitForHealthyRuntime(record, 30_000);
  await waitForRuntimePlan(record, state.expectedPlanBytes);

  // LOM read-back where readable: the observer lists every track (groups
  // included) by name and order. Group fold state and the returns tuck are
  // NOT readable through any existing surface (bridge bytes frozen for
  // F8) — they are humanly confirmed here and byte-verified in the saved
  // Set XML below.
  let names = null;
  let observerReadback = 'complete';
  try {
    const dump = await sendObserverCommand('dump', {}, PERSISTENCE_TEST_SET);
    names = dumpTrackNames(dump);
  } catch (error) {
    if (!/no monitoring state/iu.test(String(error?.message ?? error))) throw error;
    // The observer loaded in THIS Live session predates the group-track dump
    // fix (Remote Scripts reload only at boot). The post-grouping preflight
    // and the offline XML verification of the saved Set carry the read-back.
    observerReadback = 'unavailable-group-dump-bug';
    console.warn('observer dump unavailable in this session (group-track dump bug, '
      + 'fixed for the next Live boot) — relying on runtime preflight + saved-XML checks');
  }
  const failures = [];
  if (names) {
    for (const group of TEMPLATE_GROUPS) {
      if (!names.includes(group.name)) {
        failures.push(`group track "${group.name}" is missing — create it with Cmd-G`);
      }
    }
    for (const expected of EXPECTED_RIG_TRACK_NAMES) {
      if (!names.includes(expected)) failures.push(`rig track ${expected} is missing`);
    }
    for (const name of names) {
      if (DEFAULT_TRACK_NAME_PATTERN.test(name)) {
        failures.push(`leftover default/harness track must be deleted in the GUI: ${name}`);
      }
    }
    const rigOrder = rigOrderFromNames(names);
    if (rigOrder.join(' ') !== EXPECTED_RIG_TRACK_NAMES.join(' ')) {
      failures.push(`rig tracks are out of order: ${rigOrder.join(', ')}`);
    }
  }
  if (failures.length > 0) {
    console.error(`Grouping pass incomplete — fix in the GUI and rerun resume:\n- ${failures.join('\n- ')}`);
    process.exitCode = 1;
    return;
  }

  // Post-grouping preflight before the Set is baked: Cmd-G re-points
  // default-routed outputs at the new group track, so the runtime re-verifies
  // (and self-repairs) the rig's exact routing/monitor state after the pass.
  const groupedPreflight = await requestRuntime(record, {
    method: 'POST',
    route: '/preflight',
    timeoutMs: 120_000,
  });
  if (groupedPreflight.status !== 200) {
    console.error('Post-grouping preflight failed — the grouping pass disturbed the rig; '
      + `fix in the GUI and rerun resume: ${JSON.stringify(groupedPreflight.body)}`);
    process.exitCode = 1;
    return;
  }

  // A manual Cmd-S at the machine leaves the document clean, making the
  // native Save a no-op whose mtime never advances. Content is the real
  // gate: when the on-disk bytes already pass full verification, that save
  // IS the artifact; otherwise press the native Save and require the write.
  let saved;
  const preVerification = verifyTemplateSetBytes(await readFile(PERSISTENCE_TEST_SET));
  if (preVerification.ok) {
    saved = {
      saved: true,
      expectedSetPath: PERSISTENCE_TEST_SET,
      savedAtUnixMs: (await stat(PERSISTENCE_TEST_SET)).mtimeMs,
      method: 'already-saved-verified',
    };
  } else {
    saved = await savePersistenceScratchSet();
  }
  // Verify the saved scratch bytes BEFORE the template file exists, so a
  // failed pass never leaves a half-verified committed template behind.
  const verification = verifyTemplateSetBytes(await readFile(PERSISTENCE_TEST_SET));
  if (!verification.ok) {
    console.error(`Saved template failed offline verification — fix in the GUI and rerun resume:\n- ${
      verification.failures.join('\n- ')}`);
    process.exitCode = 1;
    return;
  }
  await mkdir(path.dirname(TEMPLATE_SET), { recursive: true });
  await writePortableCopy(PERSISTENCE_TEST_SET, TEMPLATE_SET);
  const templateSha256 = await sha256(TEMPLATE_SET);

  const next = {
    ...state,
    phase: 'saved',
    savedAtUnixMs: saved.savedAtUnixMs,
    templateSet: TEMPLATE_SET,
    templateSha256,
    observerReadback,
    foldStateHumanlyConfirmed: true,
    returnsTuckHumanlyConfirmed: true,
    verification: { ok: true, checks: { ...verification.checks, plan: undefined } },
  };
  await writePrivateJson(STATE_FILE, next);
  console.log(JSON.stringify(next, null, 2));
  console.log('');
  console.log(`Template saved and verified. SHA-256 for the ledger: ${templateSha256}`);
  console.log('Live is still open on the scratch Set; quit only through '
    + 'harness/live/quit-live.mjs when the session is finished.');
}

async function verify() {
  const result = await verifyTemplateFile(TEMPLATE_SET);
  if (!result.ok) {
    console.error(`Template verification failed:\n- ${result.failures.join('\n- ')}`);
    process.exitCode = 1;
    return;
  }
  console.log(JSON.stringify({
    ok: true,
    templateSet: TEMPLATE_SET,
    sha256: await sha256(TEMPLATE_SET),
    trackCount: result.checks.trackCount,
    groupNames: result.checks.groupNames,
    planName: result.checks.planName,
  }, null, 2));
}

async function runDemo() {
  if (await liveIsRunning()) {
    throw new Error('BLOCKED: Live must be stopped before authoring the demo template '
      + '(a fresh persistence scratch copy is required)');
  }
  const starter = await verifyTemplateFile(TEMPLATE_SET);
  if (!starter.ok) {
    throw new Error('BLOCKED: the saved blank starter template is required first '
      + `(complete the F8c grouping gate and resume): ${starter.failures.join('; ')}`);
  }
  const committedWave = await readFile(DEMO_ASSET_SAMPLE_FILE);
  if (Buffer.compare(committedWave, demoAssetWaveBytes()) !== 0) {
    throw new Error('BLOCKED: the committed template/Samples groove does not match its '
      + 'deterministic generator (demoAssetWaveBytes)');
  }

  // Fresh scratch project seeded FROM the starter template, with the groove
  // sample inside the project's Samples folder so Live's save records a
  // project-relative sample reference the committed Demo Set can keep.
  const scratchSet = await createFreshPersistenceCopy();
  await copyFile(TEMPLATE_SET, scratchSet);
  const scratchSample = path.join(path.dirname(scratchSet), 'Samples', DEMO_ASSET_SAMPLE);
  await mkdir(path.dirname(scratchSample), { recursive: true });
  await copyFile(DEMO_ASSET_SAMPLE_FILE, scratchSample);

  // The starter template already embeds the frozen production device, so
  // booting Live on the scratch copy spawns the runtime by itself — no
  // staging verification or observer device-load pass is needed here.
  const launchedAt = Date.now();
  await ensureLiveReady(scratchSet);
  const bootRecord = await waitForRuntimeHandoff({
    notBeforeUnixMs: launchedAt,
    timeoutMs: 120_000,
  });
  await waitForHealthyRuntime(bootRecord, 90_000);
  // Cold-open proof: the inherited pattr blob loads the starter show.
  await waitForRuntimePlan(bootRecord, serializePlan(templateStarterShow()));

  // The production runtime exposes no adapter command surface (/cmd), so the
  // frozen bridge's stock-device insert is reached through the C0A-recorded
  // absolute-path shadow: the device box text names
  // device/build/arranger-f7-server-1.mjs, and that LOOSE file wins over
  // both the frozen payload and any User Library staging. Swap the TEST
  // bundle into the shadow for the insert reload, then restore the
  // production bundle before the persistence proof and save. The Set keeps
  // its embedded production .amxd and frozen bridge untouched throughout.
  const serverShadow = path.join(REPO_ROOT, 'device', 'build', 'arranger-f7-server-1.mjs');
  const productionBundle = path.join(REPO_ROOT, 'device', 'build', 'arranger.bundle.mjs');
  const testBundle = path.join(REPO_ROOT, 'device', 'build', 'arranger.test.bundle.mjs');
  await refreshAuthorizedLooseStaging({ expectedSetPath: scratchSet });
  const staging = await stageAuthorized({
    mode: STAGING_MODES.DEVELOPMENT_TEST,
    expectedSetPath: scratchSet,
  });
  const show = templateDemoShow();
  const expectedPlanBytes = serializePlan(show);
  const instruments = [];
  let clip;
  try {
    await shutdownShellRuntime();
    await copyFile(testBundle, serverShadow);
    // Deterministic device identity: delete ARR-Control and load the staged
    // TEST device fresh at the top of the Set. Undo-based reloads proved
    // unreliable for swapping the executing runtime (observed 2026-09-01).
    await sendObserverCommand('delete_tracks_with_prefix', { prefix: 'ARR-Control' }, scratchSet);
    const insertReloadAt = Date.now();
    await loadArranger(scratchSet, { trackIndex: 0 });
    const record = await waitForRuntimeHandoff({ notBeforeUnixMs: insertReloadAt });
    const runtime = await waitForHealthyRuntime(record, 60_000);
    if (!runtime.harnessCommands) {
      throw new Error('BLOCKED: test staging did not expose the bridge stock-device '
        + 'insert surface (/cmd)');
    }
    const adapter = new RealLiveAdapter(record);
    // Keys, bass and drums (2026-12-11): each a Core Library sound, loaded
    // through Live's browser by the observer onto its empty Source track.
    for (const { role, track, root, trail } of DEMO_INSTRUMENTS) {
      const loaded = await sendObserverCommand('load_library_item', { trackName: track, root, trail }, scratchSet);
      if (!loaded?.device?.name) {
        throw new Error(`BLOCKED: the ${role} sound did not load on ${track}: ${JSON.stringify(loaded)}`);
      }
      instruments.push({ role, track, item: loaded.itemName, ...loaded.device });
    }
    clip = await adapter.createAudioClip(DEMO_ASSET_TRACK, DEMO_ASSET_SLOT, {
      filePath: scratchSample,
      name: DEMO_ASSET_LABEL,
      looping: true,
    });
    if (!clip?.hasClip || clip.name !== DEMO_ASSET_LABEL) {
      throw new Error(`BLOCKED: groove clip read-back did not match: ${JSON.stringify(clip)}`);
    }

    const written = await requestRuntime(record, {
      method: 'PUT',
      route: '/plan',
      body: show,
      timeoutMs: 30_000,
    });
    if (written.status !== 200 || written.body?.ok !== true) {
      throw new Error(`BLOCKED: demo show install failed: ${JSON.stringify(written.body)}`);
    }
    await waitForRuntimePlan(record, expectedPlanBytes);
    // The runtime's own preflight re-binds the inherited rig, verifies the
    // prepared groove clip, and proves the demo show is startable.
    const preflight = await requestRuntime(record, {
      method: 'POST',
      route: '/preflight',
      timeoutMs: 120_000,
    });
    if (preflight.status !== 200) {
      throw new Error(`BLOCKED: runtime preflight failed: ${JSON.stringify(preflight.body)}`);
    }
  } finally {
    await copyFile(productionBundle, serverShadow);
    await staging.restoreProduction();
  }

  // Replace the test-loaded device with the PRODUCTION device the template
  // ships: delete ARR-Control, load the restored production staging fresh at
  // the top, and re-install the demo show into its blank pattr.
  await shutdownShellRuntime();
  await sendObserverCommand('delete_tracks_with_prefix', { prefix: 'ARR-Control' }, scratchSet);
  const productionLoadAt = Date.now();
  await loadArranger(scratchSet, { trackIndex: 0 });
  const productionRecord = await waitForRuntimeHandoff({ notBeforeUnixMs: productionLoadAt });
  const productionRuntime = await waitForHealthyRuntime(productionRecord, 60_000);
  if (productionRuntime.harnessCommands) {
    throw new Error('BLOCKED: the freshly loaded production device exposes harness commands');
  }
  const reinstall = await requestRuntime(productionRecord, {
    method: 'PUT',
    route: '/plan',
    body: show,
    timeoutMs: 30_000,
  });
  if (reinstall.status !== 200 || reinstall.body?.ok !== true) {
    throw new Error(`BLOCKED: demo show reinstall failed: ${JSON.stringify(reinstall.body)}`);
  }
  await waitForRuntimePlan(productionRecord, expectedPlanBytes);
  // The first bridge command after a fresh device load into the full
  // 31-track Set can time out while v8 warms; retry the preflight bounded.
  let reinstallPreflight;
  for (let attempt = 0; ; attempt += 1) {
    reinstallPreflight = await requestRuntime(productionRecord, {
      method: 'POST',
      route: '/preflight',
      timeoutMs: 120_000,
    });
    if (reinstallPreflight.status === 200) break;
    const timedOut = reinstallPreflight.body?.error === 'adapter.timeout';
    if (!timedOut || attempt >= 1) {
      throw new Error(`BLOCKED: production preflight failed: ${JSON.stringify(reinstallPreflight.body)}`);
    }
    // Never hammer a stalled Live (2026-09-01: retries into a wedged main
    // thread preceded a hard Not Responding hang): retry only when the
    // observer heartbeat proves the main thread is alive again.
    await delay(15_000);
    const pulse = await getLivePreflight(scratchSet);
    if (!pulse.authorized) {
      throw new Error(`BLOCKED: production preflight timed out and the observer heartbeat is not fresh; not retrying into a stalled Live (${(pulse.reasons ?? []).join('; ')})`);
    }
  }

  // Observer read-back: the inherited groups and full rig are present and
  // nothing unexpected appeared during demo authoring.
  const dump = await sendObserverCommand('dump', {}, scratchSet);
  const names = dumpTrackNames(dump);
  const missing = [...TEMPLATE_GROUPS.map(({ name }) => name), ...EXPECTED_RIG_TRACK_NAMES]
    .filter((name) => !names.includes(name));
  if (missing.length > 0) {
    throw new Error(`BLOCKED: inherited template tracks are missing after demo authoring: ${missing.join(', ')}`);
  }
  const leftovers = leftoverTrackNames(names);
  if (leftovers.length > 0) {
    throw new Error(`BLOCKED: unexpected tracks appeared during demo authoring: ${leftovers.join(', ')}`);
  }

  // The Demo ships the Starter's tracks and no others (2026-12-11): the
  // preflight above provisions the rest of the standard rig ungrouped at the
  // bottom of the Set, and LOM cannot group. Delete those again (a user's own
  // first preflight makes them, as it does from the Starter) and re-collapse
  // the groups the Starter collapses.
  const starterNames = new Set(parseAlsTracks(gunzipSync(await readFile(TEMPLATE_SET)).toString('utf8')).map(({ name }) => name));
  for (const name of names.filter((candidate) => candidate.startsWith('ARR-') && !starterNames.has(candidate))) {
    await sendObserverCommand('delete_tracks_with_prefix', { prefix: name }, scratchSet);
  }
  await sendObserverCommand('fold_groups', {
    names: TEMPLATE_GROUPS.filter(({ folded }) => folded).map(({ name }) => name),
  }, scratchSet);

  // Persistence proof by COLD BOOT — the exact path a template user takes.
  // An in-session delete/undo reload proved unreliable here: Max can keep
  // serving the previously loaded (test) module even after the shadow file
  // is restored on disk (observed 2026-09-01: three reload cycles all
  // reported /cmd with a production shadow). Save the Set, quit Live through
  // the guarded path, boot it fresh, and require the production runtime to
  // report the demo plan from the pattr blob.
  const saved = await savePersistenceScratchSet();
  const savedSha256 = await sha256(scratchSet);
  await shutdownShellRuntime();
  await quitVerifiedLive({
    expectedLoadedBuild: 'kr-observer-5',
    expectedSetPath: scratchSet,
    discardVerifiedScratchSha256: savedSha256,
  });
  const coldBootAt = Date.now();
  await ensureLiveReady(scratchSet);
  const proofRecord = await waitForRuntimeHandoff({
    notBeforeUnixMs: coldBootAt,
    timeoutMs: 120_000,
  });
  const proofRuntime = await waitForHealthyRuntime(proofRecord, 90_000);
  if (proofRuntime.harnessCommands) {
    throw new Error('BLOCKED: the cold-booted template runtime exposes harness commands');
  }
  await waitForRuntimePlan(proofRecord, expectedPlanBytes);
  const reloaded = { method: 'delete-and-fresh-production-load', trackName: 'ARR-Control' };

  await mkdir(path.dirname(DEMO_TEMPLATE_SET), { recursive: true });
  await writePortableCopy(scratchSet, DEMO_TEMPLATE_SET);
  const templateSha256 = await sha256(DEMO_TEMPLATE_SET);
  const verification = await verifyDemoTemplateFile(DEMO_TEMPLATE_SET);
  if (!verification.ok) {
    console.error(`Saved demo template failed offline verification:\n- ${
      verification.failures.join('\n- ')}`);
    process.exitCode = 1;
    return;
  }

  const state = {
    schemaVersion: 1,
    phase: 'saved',
    scratchSet,
    demoTemplateSet: DEMO_TEMPLATE_SET,
    templateSha256,
    expectedPlanBytes,
    instruments,
    assetClip: {
      track: DEMO_ASSET_TRACK,
      slot: DEMO_ASSET_SLOT,
      name: clip.name,
      filePath: clip.filePath,
    },
    deviceReload: { method: reloaded.method, trackName: reloaded.trackName },
    savedAtUnixMs: saved.savedAtUnixMs,
    verification: { ok: true, checks: { ...verification.checks, plan: undefined } },
  };
  await writePrivateJson(DEMO_STATE_FILE, state);
  console.log(JSON.stringify(state, null, 2));
  console.log('');
  console.log(`Demo template saved and verified. SHA-256 for the ledger: ${templateSha256}`);
  console.log('Live is still open on the scratch Set; quit only through '
    + 'harness/live/quit-live.mjs when the session is finished.');
}

async function verifyDemo() {
  const result = await verifyDemoTemplateFile(DEMO_TEMPLATE_SET);
  if (!result.ok) {
    console.error(`Demo template verification failed:\n- ${result.failures.join('\n- ')}`);
    process.exitCode = 1;
    return;
  }
  console.log(JSON.stringify({
    ok: true,
    templateSet: DEMO_TEMPLATE_SET,
    sha256: await sha256(DEMO_TEMPLATE_SET),
    trackCount: result.checks.trackCount,
    groupNames: result.checks.groupNames,
    planName: result.checks.planName,
  }, null, 2));
}

async function reblob() {
  const file = demo ? DEMO_TEMPLATE_SET : TEMPLATE_SET;
  const plan = demo ? templateDemoShow() : templateStarterShow();
  const xml = gunzipSync(await readFile(file)).toString('utf8');
  await writeFile(file, gzipSync(Buffer.from(replacePlanBlobBytes(xml, encodePlanBlob(plan)), 'utf8')));
  await (demo ? verifyDemo() : verify());
}

// S4a: a Set Live saved names this machine's paths; the committed copy never does.
async function writePortableCopy(from, to) {
  const xml = gunzipSync(await readFile(from)).toString('utf8');
  await writeFile(to, gzipSync(Buffer.from(portableFileRefs(xml), 'utf8')));
}

async function portable() {
  const file = demo ? DEMO_TEMPLATE_SET : TEMPLATE_SET;
  await writePortableCopy(file, file);
  await (demo ? verifyDemo() : verify());
}

const command = process.argv[2];
const demo = process.argv.slice(3).includes('--demo');
try {
  if (command === 'run') await (demo ? runDemo() : run());
  else if (command === 'resume' && !demo) await resume();
  else if (command === 'verify') await (demo ? verifyDemo() : verify());
  else if (command === 'reblob') await reblob();
  else if (command === 'portable') await portable();
  else {
    console.error('usage: node harness/live/author-template.mjs run|resume|verify|reblob|portable [--demo]\n'
      + '(--demo applies to run, verify, reblob and portable; the demo pass has no resume gate)');
    process.exitCode = 1;
  }
} catch (error) {
  console.error(error.stack ?? error.message);
  process.exitCode = 2;
}
