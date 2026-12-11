// tools/amxd-repack.mjs — replace one TEXT dependency, write a new file.
import { readFile, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import process from 'node:process';
import { parseArgs } from 'node:util';
import { parseAmxd, entryBytes, sha256Hex, replaceDependency } from './amxd-dependency.mjs';

try {
  const { values } = parseArgs({
    options: {
      in: { type: 'string' },
      name: { type: 'string' },
      'expected-sha256': { type: 'string' },
      payload: { type: 'string' },
      out: { type: 'string' },
    },
  });
  for (const flag of ['in', 'name', 'expected-sha256', 'payload', 'out']) {
    if (!values[flag]) throw new Error(`missing --${flag} (usage: amxd-repack.mjs --in a.amxd --name fnam --expected-sha256 hex --payload new.bin --out b.amxd)`);
  }
  if (existsSync(values.out)) throw new Error(`refusing to overwrite: ${values.out} already exists`);

  const buffer = await readFile(values.in);
  const payload = await readFile(values.payload);
  const out = replaceDependency(buffer, {
    name: values.name,
    expectedSha256: values['expected-sha256'],
    payload,
  });
  await writeFile(values.out, out, { flag: 'wx' });

  const parsedOut = parseAmxd(out);
  const target = parsedOut.entries.find((entry) => entry.name === values.name);
  process.stdout.write(`${JSON.stringify({
    out: values.out,
    bytes: out.length,
    sha256: sha256Hex(out),
    replaced: {
      name: values.name,
      oldSha256: values['expected-sha256'],
      newSha256: sha256Hex(entryBytes(out, parsedOut, target)),
      delta: out.length - buffer.length,
    },
  }, null, 2)}\n`);
} catch (error) {
  process.stderr.write(`${error.message}\n`);
  process.exitCode = 2;
}
