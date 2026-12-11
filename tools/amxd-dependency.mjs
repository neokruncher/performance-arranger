// tools/amxd-dependency.mjs — replace-only, self-verifying swap of one TEXT
// dependency inside a frozen .amxd. Moved here from the maintainer's separate
// repacker repo (main @ 6005e33) so the release tools need nothing outside
// this repository. tools/amxd-container.mjs is the patcher-side counterpart.
import { createHash } from 'node:crypto';

export class AmxdFormatError extends Error {
  constructor(message) {
    super(`AMXD: ${message}`);
    this.name = 'AmxdFormatError';
  }
}

export function sha256Hex(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

function need(condition, message) {
  if (!condition) throw new AmxdFormatError(message);
}

const OUTER_ORDER = ['ampf', 'meta', 'ptch'];
const FIELD_ORDER = ['type', 'fnam', 'sz32', 'of32', 'vers', 'flag', 'mdat'];

export function parseAmxd(buffer) {
  need(Buffer.isBuffer(buffer), 'input must be a Buffer');

  // Outer chunks: tag(4) + LE32 payload size (header-exclusive) + payload.
  let pos = 0;
  const outer = [];
  for (const expected of OUTER_ORDER) {
    need(pos + 8 <= buffer.length, `truncated outer chunk header at ${pos}`);
    const tag = buffer.toString('latin1', pos, pos + 4);
    need(
      tag === expected,
      `outer chunk is ${JSON.stringify(tag)}, expected ${expected}` +
        ' (encrypted ciph devices and unknown layouts are rejected)',
    );
    const size = buffer.readUInt32LE(pos + 4);
    need(pos + 8 + size <= buffer.length, `outer chunk ${tag} overruns the file`);
    outer.push({ tag, sizeFieldOffset: pos + 4, payloadOffset: pos + 8, size });
    pos += 8 + size;
  }
  need(pos === buffer.length, 'trailing bytes after ptch chunk');
  need(outer[0].size === 4, 'ampf payload must be 4 bytes');
  need(outer[1].size === 4, 'meta payload must be 4 bytes');
  const ptch = outer[2];

  // Frozen marker: mx@c + BE32 header length 16 + BE64 footer offset.
  const base = ptch.payloadOffset;
  need(ptch.size >= 16, 'ptch payload too small for a frozen device');
  const marker = buffer.toString('latin1', base, base + 4);
  need(marker[0] !== '{', 'device is unfrozen (ptch payload is bare patcher JSON)');
  need(marker === 'mx@c', `ptch payload starts with ${JSON.stringify(marker)}, not mx@c`);
  need(buffer.readUInt32BE(base + 4) === 16, 'unexpected mx@c header length');
  const footerOffsetBig = buffer.readBigUInt64BE(base + 8);
  need(footerOffsetBig <= BigInt(Number.MAX_SAFE_INTEGER), 'footer offset out of range');
  const footerOffset = Number(footerOffsetBig);
  const footerStart = base + footerOffset;
  need(footerStart > base + 16 && footerStart + 8 <= buffer.length, 'footer offset outside ptch payload');

  // Footer: dlst of dire chunks; BE32 sizes INCLUDE the 8-byte header.
  need(buffer.toString('latin1', footerStart, footerStart + 4) === 'dlst', 'footer does not start with dlst');
  need(footerStart + buffer.readUInt32BE(footerStart + 4) === buffer.length, 'dlst does not run exactly to end of file');

  const entries = [];
  let dp = footerStart + 8;
  while (dp < buffer.length) {
    need(dp + 8 <= buffer.length, `truncated dire header at ${dp}`);
    need(buffer.toString('latin1', dp, dp + 4) === 'dire', `expected dire chunk at ${dp}`);
    const direTotal = buffer.readUInt32BE(dp + 4);
    const direEnd = dp + direTotal;
    need(direTotal > 8 && direEnd <= buffer.length, `dire at ${dp} has bad size ${direTotal}`);
    const entry = { direStart: dp, direTotal, fieldOffsets: {} };
    let fp = dp + 8;
    for (const field of FIELD_ORDER) {
      need(fp + 8 <= direEnd, `dire at ${dp} truncated before ${field}`);
      const tag = buffer.toString('latin1', fp, fp + 4);
      need(tag === field, `dire field ${JSON.stringify(tag)} at ${fp}, expected ${field}`);
      const total = buffer.readUInt32BE(fp + 4);
      need(total >= 8 && fp + total <= direEnd, `dire field ${field} has bad size ${total}`);
      const payloadStart = fp + 8;
      entry.fieldOffsets[field] = payloadStart;
      if (field === 'fnam') {
        const raw = buffer.subarray(payloadStart, fp + total);
        const nul = raw.indexOf(0);
        need(nul >= 0, 'fnam is not NUL-terminated');
        entry.name = raw.subarray(0, nul).toString('utf8');
      } else if (field === 'type') {
        need(total === 12, 'type field must be 12 bytes');
        entry.type = buffer.toString('latin1', payloadStart, payloadStart + 4);
      } else if (field === 'mdat') {
        need(total === 12, 'mdat field must be 12 bytes');
        entry.mdatRaw = buffer.subarray(payloadStart, payloadStart + 4);
      } else {
        need(total === 12, `${field} field must be 12 bytes`);
        entry[field] = buffer.readUInt32BE(payloadStart);
      }
      fp += total;
    }
    need(fp === direEnd, `dire at ${dp} has trailing bytes`);
    entries.push(entry);
    dp = direEnd;
  }
  need(entries.length >= 1, 'no dire entries');

  // Payload invariants: JSON patcher first at 16, contiguous, gapless, then footer.
  need(entries[0].type === 'JSON' && entries[0].of32 === 16, 'first entry must be the JSON patcher at offset 16');
  let cursor = 16;
  for (const entry of entries) {
    need(entry.of32 === cursor, `entry ${entry.name} at of32=${entry.of32}, expected contiguous ${cursor}`);
    cursor += entry.sz32;
    need(cursor <= footerOffset, `entry ${entry.name} overruns the footer`);
  }
  need(cursor === footerOffset, 'gap between last entry and footer');

  // Max writes the patcher JSON NUL-terminated, with the NUL counted inside
  // sz32 (verified on both real fixtures; TEXT dependencies carry no NUL).
  // Tolerate exactly one trailing NUL, then require strict JSON.
  let patcherJson = buffer.subarray(base + 16, base + 16 + entries[0].sz32);
  if (patcherJson.length > 0 && patcherJson[patcherJson.length - 1] === 0) {
    patcherJson = patcherJson.subarray(0, patcherJson.length - 1);
  }
  try {
    JSON.parse(patcherJson.toString('utf8'));
  } catch {
    throw new AmxdFormatError('patcher entry is not valid JSON');
  }

  return {
    deviceType: buffer.toString('latin1', outer[0].payloadOffset, outer[0].payloadOffset + 4),
    ptch: { sizeFieldOffset: ptch.sizeFieldOffset, payloadOffset: base, size: ptch.size },
    base,
    footerOffset,
    footerOffsetFieldOffset: base + 8,
    footerStart,
    entries,
  };
}

export function entryBytes(buffer, parsed, entry) {
  return buffer.subarray(parsed.base + entry.of32, parsed.base + entry.of32 + entry.sz32);
}

export function replaceDependency(buffer, { name, expectedSha256, payload }) {
  need(Buffer.isBuffer(payload), 'payload must be a Buffer');
  need(typeof name === 'string' && name.length > 0, 'dependency name required');
  need(/^[0-9a-f]{64}$/.test(expectedSha256 ?? ''), 'expectedSha256 must be 64 lowercase hex chars');

  const parsed = parseAmxd(buffer);
  const matches = parsed.entries.filter((entry) => entry.name === name);
  need(matches.length === 1, `expected exactly one entry named ${name}, found ${matches.length}`);
  const [target] = matches;
  need(target.type === 'TEXT', `entry ${name} has type ${JSON.stringify(target.type)}; only TEXT dependencies are replaceable`);

  const currentSha = sha256Hex(entryBytes(buffer, parsed, target));
  need(currentSha === expectedSha256, `current payload sha256 ${currentSha} does not match expected ${expectedSha256}`);

  const delta = payload.length - target.sz32;
  const spliceStart = parsed.base + target.of32;
  const spliceEnd = spliceStart + target.sz32;
  const out = Buffer.concat([buffer.subarray(0, spliceStart), payload, buffer.subarray(spliceEnd)]);

  const shift = (absolute) => (absolute >= spliceEnd ? absolute + delta : absolute);

  out.writeUInt32LE(parsed.ptch.size + delta, parsed.ptch.sizeFieldOffset);
  out.writeBigUInt64BE(BigInt(parsed.footerOffset + delta), parsed.footerOffsetFieldOffset);
  out.writeUInt32BE(payload.length, shift(target.fieldOffsets.sz32));
  for (const entry of parsed.entries) {
    if (entry.of32 > target.of32) {
      out.writeUInt32BE(entry.of32 + delta, shift(entry.fieldOffsets.of32));
    }
  }

  const parsedOut = parseAmxd(out);
  need(parsedOut.entries.length === parsed.entries.length, 'self-verify: entry count changed');
  for (let i = 0; i < parsed.entries.length; i += 1) {
    const before = parsed.entries[i];
    const after = parsedOut.entries[i];
    need(
      before.name === after.name && before.type === after.type
        && before.vers === after.vers && before.flag === after.flag,
      `self-verify: metadata changed on ${before.name}`,
    );
    need(before.mdatRaw.equals(after.mdatRaw), `self-verify: mdat changed on ${before.name}`);
    const outBytes = entryBytes(out, parsedOut, after);
    if (before === target) {
      need(outBytes.equals(payload), 'self-verify: target payload mismatch');
    } else {
      need(outBytes.equals(entryBytes(buffer, parsed, before)), `self-verify: non-target payload changed on ${before.name}`);
    }
  }
  return out;
}
