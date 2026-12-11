// tools/amxd-audit.mjs — print a frozen .amxd's entry table as JSON.
import { readFile } from 'node:fs/promises';
import process from 'node:process';
import { parseAmxd, entryBytes, sha256Hex } from './amxd-dependency.mjs';

try {
  const [file] = process.argv.slice(2);
  if (!file) throw new Error('usage: amxd-audit.mjs <file.amxd>');
  const buffer = await readFile(file);
  const parsed = parseAmxd(buffer);
  process.stdout.write(`${JSON.stringify({
    file,
    bytes: buffer.length,
    sha256: sha256Hex(buffer),
    deviceType: parsed.deviceType,
    footerOffset: parsed.footerOffset,
    entries: parsed.entries.map((entry) => ({
      name: entry.name,
      type: entry.type,
      sz32: entry.sz32,
      of32: entry.of32,
      flag: entry.flag,
      sha256: sha256Hex(entryBytes(buffer, parsed, entry)),
    })),
  }, null, 2)}\n`);
} catch (error) {
  process.stderr.write(`${error.message}\n`);
  process.exitCode = 2;
}
