import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const packageDir = fileURLToPath(new URL("../", import.meta.url));
const [, , ref, pairCount = "63"] = process.argv;
const pairs = Number(pairCount);
assert(ref && Number.isInteger(pairs) && pairs >= 31,
  "Usage: node packages/i18n/benchmarks/interpolation.mjs <baseline-ref> [pairs >= 31]");

function git(...args) {
  return execFileSync("git", args, { cwd: root, encoding: "utf8" });
}

const baseline = git("rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`).trim();
const english = { messages: {
  heading: ["Collections"],
  open: ["Open ", ["name"]],
  available: ["Available in ", ["name"], " (", ["count", "number"], ")"],
} };
const french = { messages: {
  heading: ["Collections"],
  open: ["Ouvrir ", ["name"]],
  available: ["Disponible dans ", ["name"], " (", ["count", "number"], ")"],
} };

async function translator(runtime, locale) {
  const { i18n, selectLocale } = runtime.createI18nRuntime({ english, loadLocale: async () => french });
  await selectLocale(locale);
  return i18n._;
}

function fixture(size, escapedPaths) {
  return Array.from({ length: size }, (_, index) => {
    const name = escapedPaths || index % 13 === 0
      ? String.raw`C:\x41dir\u0042\Équipe ${index}`
      : `Team notes / Équipe ${index}`;
    if (index % 6 === 1) return ["heading"];
    if (index % 3 === 0) return [{ id: "available", values: { name, count: index + 1000 } }];
    return ["open", { name }];
  });
}

function sample(translate, inputs, iterations) {
  let output;
  const cpuStart = process.threadCpuUsage();
  const start = performance.now();
  for (let i = 0; i < iterations; i++) {
    output = inputs.map(([id, values]) => translate(id, values));
  }
  const wallMs = (performance.now() - start) / iterations;
  const { user, system } = process.threadCpuUsage(cpuStart);
  return { wallMs, cpuMs: (user + system) / 1000 / iterations, output };
}

function stats(values) {
  const sorted = values.toSorted((a, b) => a - b);
  const median = (sorted[Math.floor((sorted.length - 1) / 2)] + sorted[Math.floor(sorted.length / 2)]) / 2;
  const p95 = sorted[Math.ceil(sorted.length * 0.95) - 1];
  return [median, p95].map((ms) => ms.toFixed(5)).join(" / ");
}

// A sibling directory of src/ preserves the package's relative imports and
// resolves the baseline and candidate against the same installed dependencies.
const scratch = await mkdtemp(join(packageDir, ".bench-"));
try {
  const baselinePath = join(scratch, "runtime.ts");
  await writeFile(baselinePath, git("show", `${baseline}:packages/i18n/src/runtime.ts`));
  const modules = await Promise.all([import(pathToFileURL(baselinePath)), import("../src/runtime.ts")]);
  console.log(`Baseline ${baseline} | Node ${process.version}, ICU ${process.versions.icu}`);
  console.log(`${pairs} alternating pairs per fixture after 10 warm-up pairs. Times are median / p95 ms per batch.`);
  console.log("| Workload | Messages | Baseline CPU | Candidate CPU | Baseline wall | Candidate wall |\n| --- | ---: | ---: | ---: | ---: | ---: |");
  for (const [workload, locale, escapedPaths] of [["Mixed (en)", "en", false], ["Escaped paths (fr)", "fr", true]]) {
    const variants = await Promise.all(modules.map((module) => translator(module, locale)));
    for (const size of [12, 32, 1000, 10000]) {
      const inputs = fixture(size, escapedPaths);
      const iterations = Math.ceil(16000 / size);
      const timings = [[], []];
      for (let pair = -10; pair < pairs; pair++) {
        const samples = [];
        for (const side of pair % 2 === 0 ? [0, 1] : [1, 0]) {
          const { wallMs, cpuMs, output } = sample(variants[side], inputs, iterations);
          if (pair >= 0) timings[side].push({ wallMs, cpuMs });
          samples[side] = output;
        }
        assert.deepStrictEqual(samples[0], samples[1], `${workload}, ${size}, pair ${pair}`);
        const bytes = samples.map((output) => Buffer.from(JSON.stringify(output)));
        assert.ok(bytes[0].equals(bytes[1]), `UTF-8 output differs for ${workload}, ${size}, pair ${pair}`);
      }
      const formatted = ["cpuMs", "wallMs"].flatMap((metric) =>
        timings.map((values) => stats(values.map((sample) => sample[metric]))));
      console.log(`| ${workload} | ${size} | ${formatted.join(" | ")} |`);
    }
  }
  console.log("Every pair matched deeply and byte for byte, including warm-ups.");
} finally {
  await rm(scratch, { recursive: true, force: true });
}
