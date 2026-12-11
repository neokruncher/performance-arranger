// Repo byte audit for a frozen AMXD: does the container actually carry the
// bundle and bridge bytes we just built, and does it carry the /cmd route?
//
// `release:refresh` step 4 asserts exactly three of these fields —
// `bundleOffset`, `bridgeOffset` and `cmdRoute` — and refuses on any of them.
// The rest are diagnostics.
//
// Authored on the Mac Studio 2026-08-31 and left in ignored `harness/out/`,
// where it existed on one machine and in no repository. Tracked here on
// 2026-09-05 so the release path is reproducible on both machines.
//
// The Studio copy hard-coded three build strings — `c10-v8-bridge-4`,
// `c10-v8-bridge-3`, `c5-server-1` — that the builds moved past, so every
// audit printed three permanently false diagnostics. They now come from
// `device/src/builds.js`, which is the only place a build name is declared, so
// they cannot go stale again.
//
// usage: node tools/audit-refreeze.mjs <amxd> <bundle> <bridge>
import { readFile } from 'node:fs/promises';
import { BRIDGE_BUILD, SERVER_BUILD, SHELL_BUILD } from '../device/src/builds.js';

const [amxdPath, bundlePath, bridgePath] = process.argv.slice(2);
const amxd = await readFile(amxdPath);
const bundle = await readFile(bundlePath);
const bridge = await readFile(bridgePath);
const text = amxd.toString('latin1');
console.log(JSON.stringify({
  amxdBytes: amxd.length,
  bundleBytes: bundle.length,
  bundleOffset: amxd.indexOf(bundle),
  bridgeBytes: bridge.length,
  bridgeOffset: amxd.indexOf(bridge),
  bridgeBuild: BRIDGE_BUILD,
  bridgeBuildMarker: text.includes(BRIDGE_BUILD),
  serverBuild: SERVER_BUILD,
  serverBuildMarker: text.includes(SERVER_BUILD),
  shellBuild: SHELL_BUILD,
  shellBuildMarker: text.includes(SHELL_BUILD),
  cmdRoute: text.includes('/cmd'),
}, null, 2));
