import { deflateRawSync, inflateRawSync } from 'node:zlib';
import { serializePlan } from '../../core/model/normalize.js';

const MAGIC = Buffer.from([0x41, 0x52, 0x52, 0x5a, 0x01]); // ARRZ + version 1
// One cap, both directions: the loader refuses to inflate past it, so the
// saver refuses to deflate past it. Before 2026-09-23 only the loader checked,
// and an oversized plan saved cleanly, then came back as `plan_blob.invalid`
// on the next open — the one silent way to lose a show.
export const MAX_PLAN_BYTES = 4 * 1024 * 1024;

function hasMagic(bytes) {
  return bytes.length >= MAGIC.length && MAGIC.every((value, index) => bytes[index] === value);
}

function mebibytes(bytes) {
  return (bytes / (1024 * 1024)).toFixed(1);
}

export function encodePlanBlob(plan) {
  const serialized = Buffer.from(serializePlan(plan), 'utf8');
  if (serialized.length > MAX_PLAN_BYTES) {
    const error = new Error(
      `This plan is ${mebibytes(serialized.length)} MiB; the Set can hold ${mebibytes(MAX_PLAN_BYTES)} MiB. `
      + 'Remove Songs or Clips before saving.',
    );
    error.code = 'plan_blob.too_large';
    error.details = { byteLength: serialized.length, maxBytes: MAX_PLAN_BYTES };
    throw error;
  }
  const compressed = deflateRawSync(serialized, { level: 9 });
  return [...MAGIC, ...compressed];
}

export function decodePlanBlob(bytes) {
  try {
    const encoded = Buffer.from(bytes);
    const serialized = hasMagic(encoded)
      ? inflateRawSync(encoded.subarray(MAGIC.length), { maxOutputLength: MAX_PLAN_BYTES })
      : encoded;
    return JSON.parse(serialized.toString('utf8'));
  } catch {
    return null;
  }
}
