// Frozen Max Audio Effect profile verified in Live 12.4.17 / Max 9.1.5.
// amxd-container.mjs independently reads the chunk sizes and directory.

const FIELD_ORDER = ['type', 'fnam', 'sz32', 'of32', 'vers', 'flag', 'mdat'];

function fixedField(tag, value) {
  const chunk = Buffer.alloc(12);
  chunk.write(tag, 0, 'latin1');
  chunk.writeUInt32BE(12, 4);
  chunk.writeUInt32BE(value, 8);
  return chunk;
}

function nameField(name) {
  const raw = Buffer.from(`${name}\0`, 'utf8');
  // Max pads fnam to a multiple of four; the parser reads to the first NUL.
  const padded = Buffer.alloc(Math.ceil(raw.length / 4) * 4);
  raw.copy(padded);
  const chunk = Buffer.alloc(8 + padded.length);
  chunk.write('fnam', 0, 'latin1');
  chunk.writeUInt32BE(chunk.length, 4);
  padded.copy(chunk, 8);
  return chunk;
}

function direChunk(entry) {
  const fields = FIELD_ORDER.map((field) => {
    if (field === 'fnam') return nameField(entry.name);
    if (field === 'type') {
      const chunk = Buffer.alloc(12);
      chunk.write('type', 0, 'latin1');
      chunk.writeUInt32BE(12, 4);
      chunk.write(entry.type, 8, 'latin1');
      return chunk;
    }
    if (field === 'mdat') return fixedField('mdat', entry.mdat ?? 0);
    return fixedField(field, entry[field] ?? 0);
  });
  const body = Buffer.concat(fields);
  const header = Buffer.alloc(8);
  header.write('dire', 0, 'latin1');
  header.writeUInt32BE(8 + body.length, 4);
  return Buffer.concat([header, body]);
}

/** A frozen container: patcher first, then TEXT dependencies, then the footer. */
export function buildContainer(patcherJson, dependencies) {
  const patcher = Buffer.concat([Buffer.from(patcherJson), Buffer.from([0])]);
  // 17 marks the main patcher. Max extracts the Node module (flag 8) to disk.
  const files = [
    { name: 'Arranger.amxd', type: 'JSON', flag: 17, payload: patcher },
    ...dependencies.map(({ name, body }) => ({
      name, type: 'TEXT', flag: name.endsWith('.mjs') ? 8 : 0, payload: Buffer.from(body),
    })),
  ];

  let offset = 16;
  const entries = files.map(({ name, type, flag, payload }) => {
    const entry = {
      name,
      type,
      sz32: payload.length,
      of32: offset,
      vers: 0,
      flag,
      mdat: 0,
    };
    offset += payload.length;
    return entry;
  });
  const footerOffset = offset;

  const dire = Buffer.concat(entries.map(direChunk));
  const dlst = Buffer.alloc(8);
  dlst.write('dlst', 0, 'latin1');
  dlst.writeUInt32BE(8 + dire.length, 4);

  const header = Buffer.alloc(16);
  header.write('mx@c', 0, 'latin1');
  header.writeUInt32BE(16, 4);
  header.writeBigUInt64BE(BigInt(footerOffset), 8);
  const ptchPayload = Buffer.concat([header, ...files.map(({ payload }) => payload), dlst, dire]);

  const chunk = (tag, payload) => {
    const head = Buffer.alloc(8);
    head.write(tag, 0, 'latin1');
    head.writeUInt32LE(payload.length, 4);
    return Buffer.concat([head, payload]);
  };
  return Buffer.concat([
    chunk('ampf', Buffer.from('aaaa', 'ascii')),
    chunk('meta', Buffer.from([7, 0, 0, 0])),
    chunk('ptch', ptchPayload),
  ]);
}

