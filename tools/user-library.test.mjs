import assert from 'node:assert/strict';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  arrangerStagingPaths,
  resolveUserLibrary,
  USER_LIBRARY_ENV,
} from '../harness/live/user-library.mjs';

test('configured User Library overrides conventional locations', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'arranger-library-'));
  const configured = path.join(root, 'Custom User Library');
  await mkdir(configured);
  assert.equal(await resolveUserLibrary({
    environment: { [USER_LIBRARY_ENV]: configured },
    candidates: [],
  }), configured);
});

test('an existing Arranger marker selects the configured Studio library', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'arranger-library-markers-'));
  const standard = path.join(root, 'standard');
  const studio = path.join(root, 'studio');
  const arranger = path.join(studio, 'Max for Live Devices', 'Arranger');
  await mkdir(standard, { recursive: true });
  await mkdir(arranger, { recursive: true });
  await writeFile(path.join(arranger, 'Arranger.amxd'), 'seed');
  assert.equal(await resolveUserLibrary({
    environment: {},
    candidates: [standard, studio],
  }), studio);
  assert.equal(
    arrangerStagingPaths(studio).runtime,
    path.join(arranger, 'src', 'server-runtime.mjs'),
  );
});

test('ambiguous libraries fail closed with an explicit override instruction', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'arranger-library-ambiguous-'));
  const first = path.join(root, 'first');
  const second = path.join(root, 'second');
  await mkdir(first);
  await mkdir(second);
  await assert.rejects(resolveUserLibrary({
    environment: {},
    candidates: [first, second],
  }), new RegExp(USER_LIBRARY_ENV, 'u'));
});

async function seedLibrary(root, name, bytes) {
  const library = path.join(root, name);
  const arranger = path.join(library, 'Max for Live Devices', 'Arranger');
  await mkdir(path.join(arranger, 'src', 'lom-bridge'), { recursive: true });
  await writeFile(path.join(arranger, 'Arranger.amxd'), bytes);
  await writeFile(path.join(arranger, 'src', 'server-runtime.mjs'), bytes);
  await writeFile(path.join(arranger, 'src', 'lom-bridge', 'spike-v8.js'), bytes);
  return library;
}

// Regression: the override used to skip the ambiguity check, and every runbook
// tells you to set it. On 2026-09-02 that let the harness stage into one library
// while Live loaded the Arranger from another for eleven days.
test('a divergent second library fails closed even when the override is set', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'arranger-library-divergent-'));
  const chosen = await seedLibrary(root, 'chosen', 'fixed-bytes');
  const rival = await seedLibrary(root, 'rival', 'stale-bytes');
  await assert.rejects(
    resolveUserLibrary({
      environment: { [USER_LIBRARY_ENV]: chosen },
      candidates: [chosen, rival],
    }),
    /second Arranger User Library disagrees on device/u,
  );
});

test('an identical second library is harmless and does not block', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'arranger-library-identical-'));
  const chosen = await seedLibrary(root, 'chosen', 'same-bytes');
  const twin = await seedLibrary(root, 'twin', 'same-bytes');
  assert.equal(await resolveUserLibrary({
    environment: { [USER_LIBRARY_ENV]: chosen },
    candidates: [chosen, twin],
  }), chosen);
});
