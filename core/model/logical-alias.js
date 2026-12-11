/** Choose the first unused Source, loop, or Clip alias for one Song. */
export function uniqueLogicalAlias(song, base) {
  const used = new Set([
    ...song.sources.map(({ alias }) => alias),
    ...song.sources.flatMap(({ loops }) => loops),
    ...song.assets.map(({ alias }) => alias),
  ]);
  if (!used.has(base)) return base;
  let suffix = 2;
  while (used.has(`${base} ${suffix}`)) suffix += 1;
  return `${base} ${suffix}`;
}
