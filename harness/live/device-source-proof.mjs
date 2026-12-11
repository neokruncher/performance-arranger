// B changes the real Arranger's startup message, bridge and Node handler.
// Only the three matching revisions can produce the observer's expected value.
import assert from 'node:assert/strict';
import { randomInt } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';

export function newChallenge() {
  return { nonce: randomInt(10_000, 1_000_000), offset: randomInt(1, 128), value: randomInt(1, 9) };
}

export function addSourceWitness(source, challenge, { structural = false } = {}) {
  const { nonce, offset, value } = challenge;
  for (const [n, min, max] of [[nonce, 10_000, 999_999], [offset, 1, 127], [value, 1, 8]]) {
    assert.ok(Number.isInteger(n) && n >= min && n <= max, 'invalid source challenge');
  }
  const patcher = structuredClone(source.patcher);
  const probe = patcher.boxes.find(({ box }) => box.id === 'obj-probe').box;
  assert.equal(probe.text, 'probe');
  probe.text = `probe ${nonce}`;
  const bridge = Buffer.concat([source.bridge, Buffer.from(`
const originalSourceProbe = this.probe;
this.probe = function(value) {
  originalSourceProbe();
  if (Number(value) === ${nonce}) outlet(0, 'source_proof_input', Number(value) + ${offset});
};
`)]);
  const runtime = Buffer.concat([Buffer.from(`
import * as sourceProofMax from 'max-api';
sourceProofMax.addHandler('source_proof_input', (input) => {
  if (Number(input) === ${nonce + offset}) sourceProofMax.outlet('monitor_menu', ${value});
});
`), source.runtime]);
  const witness = { nonce, value, name: 'Monitor', structural };
  if (structural) {
    const id = 'obj-source-native-proof';
    witness.name = `Native ${nonce}`;
    patcher.boxes.push({ box: {
      id, maxclass: 'live.numbox', varname: 'native_source_proof', parameter_enable: 1,
      numinlets: 1, numoutlets: 2, outlettype: ['', 'float'], patching_rect: [840, 40, 60, 18],
      saved_attribute_attributes: { valueof: {
        parameter_longname: witness.name, parameter_shortname: witness.name, parameter_type: 1,
        parameter_mmax: 127, parameter_initial_enable: 1, parameter_initial: [0],
      } },
    } });
    patcher.parameters[id] = [witness.name, witness.name, 0];
    patcher.lines.push({ patchline: { source: ['obj-s2g-monitor-menu-route', 0], destination: [id, 0] } });
  }
  return { patcher, bridge, runtime, witness };
}

// A plain directory keeps the .mjs where node.script points. A Max project
// with auto-organize moved it from code/ to other/ during the native trial.
export async function writeNativeSource(directory, source, challenge) {
  await mkdir(directory);
  const { bridge, runtime, patcher, witness } = challenge
    ? addSourceWitness(source, challenge, { structural: true })
    : { ...source, patcher: structuredClone(source.patcher) };
  for (const [id, bytes] of [['obj-node', runtime], ['obj-v8', bridge]]) {
    const box = patcher.boxes.find(({ box }) => box.id === id).box;
    const [object, name, ...args] = box.text.split(' ');
    assert.equal(name, path.basename(name));
    const localFile = path.join(directory, name);
    await writeFile(localFile, bytes);
    const atom = /\s/u.test(localFile) ? JSON.stringify(localFile) : localFile;
    box.text = [object, atom, ...args].join(' ');
    box.textfile.filename = localFile;
    if (Object.hasOwn(box, 'filename')) box.filename = localFile;
  }
  const sourceFile = path.join(directory, 'Arranger-source.maxpat');
  await writeFile(sourceFile, JSON.stringify({ patcher }, null, 2));
  if (!challenge) return { sourceFile };
  const challengeFile = path.join(directory, 'challenge.json');
  await writeFile(challengeFile, JSON.stringify(challenge, null, 2));
  return { sourceFile, challengeFile, expectedParameter: witness.name, expectedValue: witness.value };
}
