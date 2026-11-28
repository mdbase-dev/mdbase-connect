// Pass a baseline snapshot.mts extracted from the comparison revision.
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { retainCollections as candidate } from "../src/renderer/snapshot.mts";
const { retainCollections: baseline } = await import(pathToFileURL(resolve(process.argv[2])));
for (const count of [12, 5000, 10000]) {
  const previous = Array.from({ length: count }, (_, i) => ({
    id: String(i), name: `Collection ${i}`, root: `/collections/${i}`, state: "ready",
    notices: [], sync: { pending: 0, holds: 0, connection: "online", confirmed_through: i }
  }));
  const next = structuredClone(previous);
  const iterations = Math.ceil(50000 / count);
  const samples = [[], []];
  for (let pair = -2; pair < 15; pair++) {
    for (const index of pair % 2 ? [1, 0] : [0, 1]) {
      const fn = [baseline, candidate][index];
      const start = performance.now();
      for (let i = 0; i < iterations; i++) {
        if (fn(previous, next) !== previous) throw new Error("Lost stable snapshot");
      }
      if (pair >= 0) samples[index].push((performance.now() - start) / iterations);
    }
  }
  for (const [index, times] of samples.entries()) {
    times.sort((a, b) => a - b);
    console.log(count, ["baseline", "candidate"][index], "median/p95 ms", times[7].toFixed(4), times[14].toFixed(4));
  }
}
