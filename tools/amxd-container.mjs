/**
 * A minimal reader/writer for the frozen Max for Live `.amxd` container.
 *
 * Why a second implementation, when `tools/amxd-dependency.mjs` is the
 * sanctioned repacker: P0 determined that the repacker refuses any entry that
 * is not `TEXT`, and the patcher — the entry that carries the box texts P2
 * normalises — is `JSON`. So the sanctioned tool cannot do this job at all.
 *
 * It is deliberately narrow: it parses the container, hands back the patcher
 * bytes, and splices a replacement patcher of a different length back in with
 * every dependent offset repaired. It does not create containers, does not
 * touch dependency payloads, and refuses anything it does not recognise.
 *
 * Format, verified against both real fixtures:
 *   outer:   three chunks, `ampf` `meta` `ptch`, each `tag` + LE32 payload
 *            size (header-exclusive) + payload.
 *   ptch:    `mx@c` + BE32 header length 16 + BE64 footer offset, then the
 *            entry payloads contiguously from offset 16, then the footer.
 *   footer:  `dlst` + BE32 total (header-INCLUSIVE, runs exactly to EOF), then
 *            one `dire` chunk per entry.
 *   dire:    `dire` + BE32 total, then the fields type, fnam, sz32, of32,
 *            vers, flag, mdat in that order, each `tag` + BE32 total.
 *   patcher: entry 0, type JSON, at offset 16, NUL-terminated with the NUL
 *            counted inside sz32. Dependency payloads carry no NUL.
 */

const OUTER_ORDER = ['ampf', 'meta', 'ptch'];
const FIELD_ORDER = ['type', 'fnam', 'sz32', 'of32', 'vers', 'flag', 'mdat'];

export class AmxdContainerError extends Error {
  constructor(message) {
    super(`AMXD: ${message}`);
    this.name = 'AmxdContainerError';
  }
}

function need(condition, message) {
  if (!condition) throw new AmxdContainerError(message);
}

export function parseContainer(buffer) {
  need(Buffer.isBuffer(buffer), 'input must be a Buffer');
  let position = 0;
  const outer = [];
  for (const expected of OUTER_ORDER) {
    need(position + 8 <= buffer.length, `truncated outer chunk header at ${position}`);
    const tag = buffer.toString('latin1', position, position + 4);
    need(tag === expected, `outer chunk is ${JSON.stringify(tag)}, expected ${expected}`);
    const size = buffer.readUInt32LE(position + 4);
    need(position + 8 + size <= buffer.length, `outer chunk ${tag} overruns the file`);
    outer.push({ tag, sizeFieldOffset: position + 4, payloadOffset: position + 8, size });
    position += 8 + size;
  }
  need(position === buffer.length, 'trailing bytes after ptch chunk');
  const ptch = outer[2];
  const base = ptch.payloadOffset;

  need(ptch.size >= 16, 'ptch payload too small for a frozen device');
  const marker = buffer.toString('latin1', base, base + 4);
  need(marker[0] !== '{', 'device is unfrozen (ptch payload is bare patcher JSON)');
  need(marker === 'mx@c', `ptch payload starts with ${JSON.stringify(marker)}, not mx@c`);
  need(buffer.readUInt32BE(base + 4) === 16, 'unexpected mx@c header length');
  const footerOffset = Number(buffer.readBigUInt64BE(base + 8));
  const footerStart = base + footerOffset;
  need(
    footerStart > base + 16 && footerStart + 8 <= buffer.length,
    'footer offset outside ptch payload',
  );
  need(
    buffer.toString('latin1', footerStart, footerStart + 4) === 'dlst',
    'footer does not start with dlst',
  );
  need(
    footerStart + buffer.readUInt32BE(footerStart + 4) === buffer.length,
    'dlst does not run exactly to end of file',
  );

  const entries = [];
  let direPosition = footerStart + 8;
  while (direPosition < buffer.length) {
    need(direPosition + 8 <= buffer.length, `truncated dire header at ${direPosition}`);
    need(
      buffer.toString('latin1', direPosition, direPosition + 4) === 'dire',
      `expected dire chunk at ${direPosition}`,
    );
    const direTotal = buffer.readUInt32BE(direPosition + 4);
    const direEnd = direPosition + direTotal;
    need(direTotal > 8 && direEnd <= buffer.length, `dire at ${direPosition} has bad size`);
    const entry = { fieldOffsets: {} };
    let fieldPosition = direPosition + 8;
    for (const field of FIELD_ORDER) {
      need(fieldPosition + 8 <= direEnd, `dire at ${direPosition} truncated before ${field}`);
      const tag = buffer.toString('latin1', fieldPosition, fieldPosition + 4);
      need(tag === field, `dire field ${JSON.stringify(tag)}, expected ${field}`);
      const total = buffer.readUInt32BE(fieldPosition + 4);
      need(total >= 8 && fieldPosition + total <= direEnd, `dire field ${field} has bad size`);
      const payloadStart = fieldPosition + 8;
      entry.fieldOffsets[field] = payloadStart;
      if (field === 'fnam') {
        const raw = buffer.subarray(payloadStart, fieldPosition + total);
        const nul = raw.indexOf(0);
        need(nul >= 0, 'fnam is not NUL-terminated');
        entry.name = raw.subarray(0, nul).toString('utf8');
      } else if (field === 'type') {
        need(total === 12, 'type field must be 12 bytes');
        entry.type = buffer.toString('latin1', payloadStart, payloadStart + 4);
      } else if (field !== 'mdat') {
        need(total === 12, `${field} field must be 12 bytes`);
        entry[field] = buffer.readUInt32BE(payloadStart);
      }
      fieldPosition += total;
    }
    need(fieldPosition === direEnd, `dire at ${direPosition} has trailing bytes`);
    entries.push(entry);
    direPosition = direEnd;
  }

  need(entries.length >= 1, 'no dire entries');
  need(
    entries[0].type === 'JSON' && entries[0].of32 === 16,
    'first entry must be the JSON patcher at offset 16',
  );
  let cursor = 16;
  for (const entry of entries) {
    need(entry.of32 === cursor, `entry ${entry.name} is not contiguous`);
    cursor += entry.sz32;
    need(cursor <= footerOffset, `entry ${entry.name} overruns the footer`);
  }
  need(cursor === footerOffset, 'gap between last entry and footer');

  return {
    base,
    footerOffset,
    footerOffsetFieldOffset: base + 8,
    ptchSizeFieldOffset: ptch.sizeFieldOffset,
    ptchSize: ptch.size,
    entries,
  };
}

export function entryBytes(buffer, parsed, entry) {
  return buffer.subarray(parsed.base + entry.of32, parsed.base + entry.of32 + entry.sz32);
}

/**
 * The patcher JSON without the trailing NUL Max counts inside sz32, plus how
 * to put it back. Tolerates exactly one trailing NUL and no more.
 */
export function readPatcher(buffer, parsed) {
  const raw = entryBytes(buffer, parsed, parsed.entries[0]);
  const terminated = raw.length > 0 && raw[raw.length - 1] === 0;
  const json = terminated ? raw.subarray(0, raw.length - 1) : raw;
  try {
    JSON.parse(json.toString('utf8'));
  } catch {
    throw new AmxdContainerError('patcher entry is not valid JSON');
  }
  return { json, terminated };
}

/**
 * Splice a replacement patcher in and repair every offset it moves: the
 * patcher's own sz32, every later entry's of32, the BE64 footer offset, and
 * the outer ptch chunk's LE32 size. Self-verifies by re-parsing and proving no
 * dependency payload or entry metadatum changed.
 */
export function replacePatcher(buffer, payload) {
  need(Buffer.isBuffer(payload), 'payload must be a Buffer');
  const parsed = parseContainer(buffer);
  const [patcher] = parsed.entries;
  const delta = payload.length - patcher.sz32;
  const spliceStart = parsed.base + patcher.of32;
  const spliceEnd = spliceStart + patcher.sz32;
  const out = Buffer.concat([
    buffer.subarray(0, spliceStart), payload, buffer.subarray(spliceEnd),
  ]);
  // Every footer field sits after the splice, so its absolute position moves.
  const shift = (absolute) => (absolute >= spliceEnd ? absolute + delta : absolute);

  out.writeUInt32LE(parsed.ptchSize + delta, parsed.ptchSizeFieldOffset);
  out.writeBigUInt64BE(BigInt(parsed.footerOffset + delta), parsed.footerOffsetFieldOffset);
  out.writeUInt32BE(payload.length, shift(patcher.fieldOffsets.sz32));
  for (const entry of parsed.entries) {
    if (entry.of32 > patcher.of32) {
      out.writeUInt32BE(entry.of32 + delta, shift(entry.fieldOffsets.of32));
    }
  }

  const verified = parseContainer(out);
  need(verified.entries.length === parsed.entries.length, 'self-verify: entry count changed');
  for (const [index, before] of parsed.entries.entries()) {
    const after = verified.entries[index];
    need(
      before.name === after.name && before.type === after.type
        && before.vers === after.vers && before.flag === after.flag,
      `self-verify: metadata changed on ${before.name}`,
    );
    const bytes = entryBytes(out, verified, after);
    if (index === 0) need(bytes.equals(payload), 'self-verify: patcher payload mismatch');
    else {
      need(
        bytes.equals(entryBytes(buffer, parsed, before)),
        `self-verify: dependency payload changed on ${before.name}`,
      );
    }
  }
  return out;
}
