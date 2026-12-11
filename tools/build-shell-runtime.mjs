import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { BRIDGE_BUILD, SERVER_BUILD } from '../device/src/builds.js';
import { ASSET_FILES } from '../hud/assets.mjs';
import { buildProductionDevice } from './production-device.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// 2026-09-16: `tools/gate-stamps.mjs` builds into a scratch directory to judge
// whether a change moved the runtime; device/build is what staging installs,
// and a status command must never rewrite it out from under a run.
const outputDirectory = process.env.ARRANGER_BUILD_OUT
  ? path.resolve(process.env.ARRANGER_BUILD_OUT)
  : path.join(repoRoot, 'device', 'build');
const testBuild = process.argv.includes('--test');
const packageDevice = process.argv.includes('--amxd');
if (packageDevice && testBuild) throw new Error('--amxd builds the production Arranger only');
const runtimeFilename = testBuild ? 'arranger.test.bundle.mjs' : 'arranger.bundle.mjs';
const frozenRuntimeFilename = testBuild
  ? `arranger-${SERVER_BUILD}-test.mjs`
  : `arranger-${SERVER_BUILD}.mjs`;
const entryFilename = testBuild ? 'server-runtime-test.mjs' : 'server-runtime.mjs';
const hudDirectory = path.join(repoRoot, 'hud');
// 2026-09-16 (the Series E post-mortem): every repo file whose bytes reach the
// bundle, written beside it. `tools/gate-stamps.mjs` reads this to decide
// whether a changed file could have changed what Live executes; the embedded
// HUD assets are read by this plugin, not resolved by esbuild, so they would
// be missing from the metafile and are recorded here by hand.
const embeddedInputs = new Set();

const embedHudAssets = {
  name: 'embed-hud-assets',
  setup(esbuild) {
    esbuild.onLoad({ filter: /hud[/\\]assets\.mjs$/ }, async () => {
      const entries = await Promise.all(ASSET_FILES.map(async ([requestPath, file, contentType]) => {
        const assetFile = path.join(hudDirectory, file);
        embeddedInputs.add(path.relative(repoRoot, assetFile));
        return [requestPath, { body: await readFile(assetFile, 'utf8'), contentType }];
      }));
      return {
        contents: `const assets = ${JSON.stringify(entries)};\nexport async function loadHudAssets() {\n  return new Map(assets.map(([requestPath, asset]) => [requestPath, { ...asset, body: Buffer.from(asset.body, 'utf8') }]));\n}\n`,
        loader: 'js',
      };
    });
  },
};

await mkdir(outputDirectory, { recursive: true });
const built = await build({
  absWorkingDir: repoRoot,
  write: false,
  metafile: true,
  entryPoints: [path.join(repoRoot, 'device', 'src', entryFilename)],
  outfile: path.join(outputDirectory, runtimeFilename),
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node18',
  banner: {
    js: 'import { createRequire } from "node:module"; const require = createRequire(import.meta.url);',
  },
  external: ['max-api'],
  legalComments: 'none',
  minify: false,
  sourcemap: false,
  logLevel: 'warning',
  plugins: [embedHudAssets],
});

const bridgeFilename = `arranger-${BRIDGE_BUILD}.js`;
const runtime = Buffer.from(built.outputFiles[0].contents);
const bridge = await readFile(path.join(repoRoot, 'device/src/lom-bridge/spike-v8.js'));
const source = JSON.parse(await readFile(path.join(repoRoot, 'device/Arranger.maxpat'), 'utf8'));
const production = packageDevice ? buildProductionDevice({ source, runtime, bridge }) : null;
// Each reader sees a complete file. Publish the audited AMXD last.
async function publish(file, bytes) {
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, bytes, { flag: 'wx' });
    await rename(temporary, file);
  } finally {
    await rm(temporary, { force: true });
  }
}
await publish(path.join(outputDirectory, runtimeFilename), runtime);
await publish(path.join(outputDirectory, frozenRuntimeFilename), runtime);
// The inputs sidecar: esbuild's own resolved inputs (repo-relative already),
// the HUD files the plugin embedded, and the bridge source that is copied
// verbatim below. Gitignored with the rest of device/build.
const bundleInputs = [...new Set([
  ...Object.keys(built.metafile.inputs).filter((file) => !file.startsWith('node_modules/')),
  ...embeddedInputs,
  path.join('device', 'src', 'lom-bridge', 'spike-v8.js'),
])].sort();
await publish(
  path.join(outputDirectory, `${frozenRuntimeFilename}.inputs.json`),
  `${JSON.stringify(bundleInputs, null, 2)}\n`,
);
await publish(path.join(outputDirectory, bridgeFilename), bridge);
const freezePatcher = source;
for (const { box } of freezePatcher.patcher.boxes) {
  if (box.id === 'obj-v8') box.text = `v8 ${bridgeFilename}`;
  if (box.id === 'obj-node') {
    box.text = `node.script ${frozenRuntimeFilename} @autostart 1 @watch 0`;
  }
  if (box.id === 'obj-status' && testBuild) {
    box.text = 'starting harness runtime';
  }
}
freezePatcher.patcher.dependency_cache = [
  { name: bridgeFilename, type: 'TEXT' },
  { name: frozenRuntimeFilename, type: 'TEXT' },
];
await publish(
  path.join(outputDirectory, testBuild ? 'Arranger-test-freeze.maxpat' : 'Arranger-freeze.maxpat'),
  `${JSON.stringify(freezePatcher, null, 2)}\n`,
);
if (production) {
  const deviceDirectory = process.env.ARRANGER_BUILD_OUT ? outputDirectory : path.join(repoRoot, 'device');
  const file = path.join(deviceDirectory, 'Arranger.amxd');
  await publish(file, production.bytes);
  console.log(`Built ${file} (${production.bytes.length} bytes, SHA-256 ${production.binding.sha256})`);
}
