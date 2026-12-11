// PF1: judge a latency-probe run. Pure on purpose, like acceptance-checks.mjs:
// a rule that can only be exercised by booting Live is a rule nobody exercises.
//
// The question the probe answers (the maintainer's private notes ("2026-09-08-perform-series"),
// PF1): over N Resets on one Set, does Live's answer to a fixed trivial read
// grow, and if so does it grow with the number of LiveAPI objects the bridge
// still holds (hypothesis b, a leak in the bridge) or with the number of
// prepares at a flat object count (hypothesis a, Live's own undo history)?
// A flat run means the harness Set did not reproduce the practice-session
// slowdown, and the plan says what to do then (repeat on a Demo-template copy).

export const LATENCY_GROWTH_RATIO = 1.5;

export const LATENCY_VERDICTS = Object.freeze({
  OBJECTS: 'objects',
  PREPARES: 'prepares',
  FLAT: 'flat',
  INCONCLUSIVE: 'inconclusive',
});

function ratio(first, last) {
  if (!(first > 0)) return last > 0 ? Infinity : 1;
  return last / first;
}

function round(value, digits = 2) {
  if (!Number.isFinite(value)) return value;
  return Number(value.toFixed(digits));
}

/**
 * @param {Array<{ totalMs: number, tempoReadMs: number, liveObjectsHeld: number, prepares: number }>} resets
 *   one record per Reset, in order; the baseline and preflight rows are not
 *   Resets and must not be passed here.
 */
export function judgeLatency(resets, { growthRatio = LATENCY_GROWTH_RATIO } = {}) {
  const rows = Array.isArray(resets) ? resets : [];
  if (rows.length < 2) {
    return {
      verdict: LATENCY_VERDICTS.INCONCLUSIVE,
      growth: null,
      reasons: [`${rows.length} Reset(s) recorded; a trend needs at least two`],
    };
  }
  const first = rows[0];
  const last = rows.at(-1);
  const growth = {
    resetTotal: {
      first: round(first.totalMs),
      last: round(last.totalMs),
      ratio: round(ratio(first.totalMs, last.totalMs)),
    },
    tempoRead: {
      first: round(first.tempoReadMs, 4),
      last: round(last.tempoReadMs, 4),
      ratio: round(ratio(first.tempoReadMs, last.tempoReadMs)),
    },
    liveObjectsHeld: {
      first: first.liveObjectsHeld,
      last: last.liveObjectsHeld,
      delta: last.liveObjectsHeld - first.liveObjectsHeld,
    },
  };
  const latencyGrows = growth.resetTotal.ratio >= growthRatio
    || growth.tempoRead.ratio >= growthRatio;
  // A trend, not a blip: at least one object left behind per Reset.
  const objectsGrow = growth.liveObjectsHeld.delta >= rows.length - 1;
  const reasons = [
    `Reset total ${growth.resetTotal.first} ms -> ${growth.resetTotal.last} ms (x${growth.resetTotal.ratio})`,
    `tempo read ${growth.tempoRead.first} ms -> ${growth.tempoRead.last} ms (x${growth.tempoRead.ratio})`,
    `held objects ${growth.liveObjectsHeld.first} -> ${growth.liveObjectsHeld.last} (${growth.liveObjectsHeld.delta >= 0 ? '+' : ''}${growth.liveObjectsHeld.delta})`,
  ];
  let verdict;
  if (!latencyGrows) {
    verdict = LATENCY_VERDICTS.FLAT;
    reasons.push(`neither grew by x${growthRatio}: this Set did not reproduce the slowdown`);
  } else if (objectsGrow) {
    verdict = LATENCY_VERDICTS.OBJECTS;
    reasons.push('latency grew and held objects climbed with it: hypothesis (b), the bridge leaks; (a) is not excluded');
  } else {
    verdict = LATENCY_VERDICTS.PREPARES;
    reasons.push('latency grew over a flat object count: hypothesis (a), Live slows with the prepares themselves');
  }
  return { verdict, growth, reasons };
}

const COLUMNS = [
  ['label', 10, (row) => row.label ?? `reset ${row.reset}`],
  ['total ms', 9, (row) => (Number.isFinite(row.totalMs) ? String(Math.round(row.totalMs)) : '-')],
  ['tempo ms', 9, (row) => (Number.isFinite(row.tempoReadMs) ? row.tempoReadMs.toFixed(3) : '-')],
  ['objects', 8, (row) => (Number.isFinite(row.liveObjectsHeld) ? String(row.liveObjectsHeld) : '-')],
  ['created', 8, (row) => (Number.isFinite(row.liveObjectsCreated) ? String(row.liveObjectsCreated) : '-')],
  ['calls', 7, (row) => (Number.isFinite(row.calls) ? String(row.calls) : '-')],
  ['prepares', 9, (row) => (Number.isFinite(row.prepares) ? String(row.prepares) : '-')],
  ['since launch', 13, (row) => (Number.isFinite(row.sinceLaunchMs) ? `${Math.round(row.sinceLaunchMs / 1000)} s` : '-')],
];

function phasesText(phases) {
  if (!phases || typeof phases !== 'object') return '';
  return Object.entries(phases)
    .filter(([, value]) => Number.isFinite(value))
    .map(([phase, value]) => `${phase} ${Math.round(value)}`)
    .join(' · ');
}

/** A fixed-width table: baseline, preflight and every Reset, both counters on every row. */
export function formatLatencyTable(rows) {
  const header = [...COLUMNS.map(([title, width]) => title.padEnd(width)), 'phases ms'].join(' ');
  const lines = rows.map((row) => [
    ...COLUMNS.map(([, width, cell]) => cell(row).padEnd(width)),
    phasesText(row.phases),
  ].join(' ').trimEnd());
  return [header.trimEnd(), ...lines].join('\n');
}
