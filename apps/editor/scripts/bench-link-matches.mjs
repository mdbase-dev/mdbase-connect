import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const [base, head, pairCount = "48"] = process.argv.slice(2);
const pairs = Number(pairCount);
assert(base && head && Number.isSafeInteger(pairs) && pairs >= 20 && pairs % 2 === 0,
  "Usage: node apps/editor/scripts/bench-link-matches.mjs BASE HEAD [even pair count >= 20]");

const warmups = 20;
const source = "apps/editor/src";
const git = (...args) => execFileSync("git", args, {
  cwd: join(import.meta.dirname, "../../.."),
  maxBuffer: 32 * 1024 * 1024
});
const revisions = [base, head].map(ref => git("rev-parse", "--verify", `${ref}^{commit}`).toString().trim());
const scratch = mkdtempSync(join(tmpdir(), "editor-link-matches-"));
const sourceUrl = pathToFileURL(scratch + "/").href;
const unusedLocalization = "data:text/javascript," + encodeURIComponent(`
  function unexpected() { throw new Error("Unexpected localization in link matching benchmark"); }
  export const t = unexpected;
  export const i18n = { get locale() { return unexpected(); } };
`);
const loader = registerHooks({
  resolve(specifier, context, next) {
    if (context.parentURL?.startsWith(sourceUrl)) {
      if (specifier === "@lingui/core" || specifier === "@lingui/core/macro") return next(unusedLocalization, context);
      if (specifier.startsWith("./") && !specifier.endsWith(".ts")) return next(specifier + ".ts", context);
    }
    return next(specifier, context);
  }
});

async function load(revision, name) {
  const directory = join(scratch, name);
  mkdirSync(directory);
  execFileSync("tar", ["-xf", "-", "-C", directory], {
    input: git("archive", "--format=tar", revision, source, "apps/editor/package.json")
  });
  return (await import(pathToFileURL(join(directory, source, "links.ts")).href)).linkMatches;
}

function fixture(count) {
  const folders = ["Projects", "Archive", "Café", "研究", "Notes 📚", "Reading", "People", "Journal"];
  return Array.from({ length: count }, (_, index) => {
    const folder = `${folders[index % folders.length]}/Team ${index % 19}`;
    return {
      path: `${folder}/Note ${index}.md`,
      title: `Note ${index}`,
      aliases: index % 4 === 0 ? [] : [`Memo ${index}`, `Café 東京 📚 ${index}`],
      types: index % 3 === 0 ? ["reference"] : ["memo"]
    };
  });
}

function measure(run, repeats) {
  const output = new Array(repeats);
  const start = process.threadCpuUsage();
  for (let repeat = 0; repeat < repeats; repeat++) output[repeat] = run();
  const { user, system } = process.threadCpuUsage(start);
  return { ms: (user + system) / 1000 / repeats, output };
}

function percentile(samples, fraction) {
  const sorted = samples.toSorted((left, right) => left - right);
  if (fraction === 0.5) return (sorted[sorted.length / 2 - 1] + sorted[sorted.length / 2]) / 2;
  return sorted[Math.ceil(sorted.length * fraction) - 1];
}

try {
  const versions = await Promise.all([load(revisions[0], "base"), load(revisions[1], "head")]);
  console.log(`Node ${process.version} | base ${revisions[0]} | head ${revisions[1]} | ${warmups} warm-up pairs + ${pairs} measured pairs | main-thread CPU ms per query`);
  console.log("| Query | Notes | Main median | Head median | Δ median | Main p95 | Head p95 | Δ p95 |");
  console.log("|---|---:|---:|---:|---:|---:|---:|---:|");
  for (const count of [60, 1_000, 10_000]) {
    const suggestions = fixture(count);
    const context = {
      currentPath: "Projects/Team 0/Source.md",
      recentPaths: [suggestions[3].path, suggestions[2].path],
      excludedPaths: new Set([suggestions[0].path])
    };
    const workloads = [
      { name: "Empty", query: "" },
      { name: "Common title prefix", query: "note" },
      { name: "Specific title", query: "note 42" },
      { name: "Exact alias", query: "memo 42" },
      { name: "Unicode alias prefix", query: "CAFÉ 東京 📚" },
      { name: "Folder path prefix", query: "projects/team 0/" },
      { name: "Fuzzy title", query: "nt42" },
      { name: "Type-filtered miss", query: "unmatched", type: "memo" }
    ];
    const repeats = Math.ceil(12_000 / count);
    for (const { name, query, type } of workloads) {
      const runs = versions.map(linkMatches => () => linkMatches(suggestions, query, type, 50, context));
      const samples = [[], []];
      for (let pair = 0; pair < warmups + pairs; pair++) {
        const first = pair % 2;
        const left = measure(runs[first], repeats);
        const right = measure(runs[1 - first], repeats);
        assert.deepStrictEqual(right.output, left.output, `${name}, ${count} notes, pair ${pair + 1}`);
        assert.equal(JSON.stringify(right.output), JSON.stringify(left.output));
        if (pair >= warmups) {
          samples[first].push(left.ms);
          samples[1 - first].push(right.ms);
        }
      }
      const stats = [0.5, 0.95].flatMap(fraction => {
        const [main, candidate] = samples.map(times => percentile(times, fraction));
        return [main.toFixed(4), candidate.toFixed(4), `${((candidate / main - 1) * 100).toFixed(1)}%`];
      });
      console.log(`| ${name} | ${count} | ${stats.join(" | ")} |`);
    }
  }
} finally {
  loader.deregister();
  rmSync(scratch, { recursive: true, force: true });
}
