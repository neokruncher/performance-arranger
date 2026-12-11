import path from 'node:path';

export function assessHeartbeat({
  heartbeat,
  expectedBuild,
  expectedSetPath,
  nowMs = Date.now(),
  maxAgeMs = 2_000,
  liveVersionPattern = /^12\.4(?:\.|$)/u,
}) {
  const reasons = [];

  if (!heartbeat || typeof heartbeat !== 'object') {
    return { authorized: false, reasons: ['observer heartbeat is missing'] };
  }
  if (heartbeat.schemaVersion !== 1) reasons.push('observer schema is not version 1');
  const exactSetAuthority = heartbeat.authority === 'exact-set' || heartbeat.readOnly === true;
  if (!exactSetAuthority) reasons.push('observer authority is not exact-set');
  if (heartbeat.build !== expectedBuild) reasons.push('observer build does not match');
  if (!liveVersionPattern.test(String(heartbeat.liveVersion ?? ''))) {
    reasons.push('Live version is not an approved 12.4.x build');
  }

  const observedAt = Number(heartbeat.observedAtUnixMs);
  const ageMs = nowMs - observedAt;
  if (!Number.isFinite(observedAt) || ageMs < 0 || ageMs > maxAgeMs) {
    reasons.push('observer heartbeat is stale');
  }

  const actualPath = path.resolve(String(heartbeat.setPath ?? ''));
  const wantedPath = path.resolve(expectedSetPath);
  if (!heartbeat.setPath || actualPath !== wantedPath) reasons.push('open Set path does not match');

  return { authorized: reasons.length === 0, reasons, ageMs };
}
