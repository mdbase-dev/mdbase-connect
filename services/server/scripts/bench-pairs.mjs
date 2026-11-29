export async function samplePairs(measured, run) {
  const samples = { before: [], after: [] };
  for (let pair = -6; pair < measured; pair++) {
    for (const variant of pair % 2 ? ["after", "before"] : ["before", "after"]) {
      const result = await run(variant, pair);
      if (pair >= 0) samples[variant].push(result);
    }
  }
  return samples;
}

export function percentile(runs, key, fraction) {
  const sorted = runs.map(row => row[key]).sort((a, b) => a - b);
  return sorted[Math.ceil(sorted.length * fraction) - 1];
}
