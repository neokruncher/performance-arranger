import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));

export const REPO_ROOT = path.resolve(here, '..', '..');
export const LIVE_APP = '/Applications/Ableton Live 12 Suite.app';
export const LIVE_BUNDLE_ID = 'com.ableton.live';
export const MAX_APP = path.join(
  LIVE_APP,
  'Contents',
  'App-Resources',
  'Max',
  'Max.app',
);
export const OBSERVER_DIR = path.join(homedir(), 'arranger-harness');
export const OBSERVER_HEARTBEAT = path.join(OBSERVER_DIR, 'observer.json');
export const OBSERVER_BUILD_FILE = path.join(
  REPO_ROOT,
  'harness',
  'observer',
  'ArrangerObserver',
  'build.json',
);
export const TEST_SET = path.join(REPO_ROOT, 'harness', 'test-show', 'test-show.als');
// 2026-09-09 (the maintainer: "relax the automated rule"): the canonical Set gained a
// folded group track `Folded` holding the non-ARR audio track `Folded Member`,
// added by an offline XML edit (PF5's real-Live unfold assertion needs one).
// The M0A platform proof recorded the previous fixture, 29d88d4595ef3430...
export const TEST_SET_SHA256 = '11748e596b7dfb79e6bb275daccc8a9a7764c3798f3b54239343d44bc2f2fb6c';
export const PERSISTENCE_TEST_SET = path.join(
  REPO_ROOT,
  'harness',
  'out',
  'test-show-persist Project',
  'test-show-persist.als',
);
export const LIVE_VERSION_PATTERN = /^12\.4(?:\.|$)/u;
export const MAX_HEARTBEAT_AGE_MS = 2_000;

export function assertAllowedTestSet(expectedSetPath) {
  const resolved = path.resolve(expectedSetPath);
  if (resolved !== TEST_SET && resolved !== PERSISTENCE_TEST_SET) {
    throw new Error('BLOCKED: Set path is not an approved harness fixture');
  }
  return resolved;
}
