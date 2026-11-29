import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const [base, head, pairCount = "40"] = process.argv.slice(2);
const pairs = Number(pairCount);
assert(base && head && Number.isSafeInteger(pairs) && pairs >= 20 && pairs % 2 === 0 && global.gc,
  "Usage: node --expose-gc apps/editor/scripts/bench-note-outline.mjs BASE HEAD [even pair count >= 20]");

const warmups = 24;
const source = "apps/editor/src";
const git = (...args) => execFileSync("git", args, {
  cwd: join(import.meta.dirname, "../../.."),
  maxBuffer: 32 * 1024 * 1024
});
const revisions = [base, head].map(ref => git("rev-parse", "--verify", `${ref}^{commit}`).toString().trim());
const scratch = mkdtempSync(join(tmpdir(), "editor-outline-"));
const sourceUrl = pathToFileURL(scratch + "/").href;
const unusedLocalization = "data:text/javascript," + encodeURIComponent(`
  function unexpected() { throw new Error("Unexpected localization in Outline benchmark"); }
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
  const archive = git("archive", "--format=tar", revision, source, "apps/editor/package.json");
  execFileSync("tar", ["-xf", "-", "-C", directory], { input: archive });
  return (await import(pathToFileURL(join(directory, source, "note.ts")).href)).noteHeadings;
}

const prose = [
  "The café team prepared the [[Projects/研究/Roadmap|roadmap]] yesterday.",
  "    An indented example with #work/研究 tags.",
  "- [ ] Review the draft and record the decision.",
  " ",
  "> Quoted prose and markup."
];

function makeBodies(index) {
  const newline = index % 3 === 0 ? "\r\n" : "\n";
  const title = `# Project ${index} 🗂️`;
  const short = index % 5 === 0 ? prose.slice(0, 2) : [title, "", ...prose];
  const mixed = [title, index % 7 === 0 ? "tags: [work/研究" : ""];
  const paragraphs = index % 20 === 0 ? 160 : 6 + index % 18;
  for (let line = 0; line < paragraphs; line++) {
    mixed.push(line % 12 === 0 ? `  ## Section ${line} 研究 #` : prose[(index + line) % prose.length]);
  }
  const fenced = [title, "  ~~~ts"];
  for (let line = 0; line < 24 + index % 25; line++) {
    fenced.push(line % 4 === 0 ? `### Hidden ${line}` : prose[(index + line) % prose.length]);
  }
  fenced.push("```", "~~~ suffix", "    ~~~", "  ~~~", "## Visible");
  const outline = Array.from({ length: 6 + index % 15 }, (_, line) =>
    `${" ".repeat(line % 4)}${"#".repeat(1 + line % 6)} Section ${line} for note ${index} ###`);
  return { short, mixed, fenced, outline, newline };
}

function measure(run, repeats) {
  global.gc();
  const output = new Array(repeats);
  const start = process.threadCpuUsage();
  for (let repeat = 0; repeat < repeats; repeat++) output[repeat] = run();
  const { user, system } = process.threadCpuUsage(start);
  return { ms: (user + system) / 1000 / repeats, output };
}

function percentile(samples, fraction) {
  const sorted = samples.toSorted((a, b) => a - b);
  if (fraction === 0.5) return (sorted[sorted.length / 2 - 1] + sorted[sorted.length / 2]) / 2;
  return sorted[Math.ceil(sorted.length * fraction) - 1];
}

try {
  const versions = await Promise.all([load(revisions[0], "base"), load(revisions[1], "head")]);
  console.log(`Node ${process.version} | base ${revisions[0]} | head ${revisions[1]} | ${warmups} warm-up pairs + ${pairs} measured pairs | main-thread CPU ms per batch`);
  console.log("| Note bodies | Notes | Main median | Head median | Δ median | Main p95 | Head p95 | Δ p95 |");
  console.log("|---|---:|---:|---:|---:|---:|---:|---:|");
  for (const count of [60, 1_000, 10_000]) {
    const corpus = Array.from({ length: count }, (_, index) => makeBodies(index));
    const repeats = Math.ceil(4800 / count);
    for (const name of ["short", "mixed", "fenced", "outline"]) {
      const bodies = corpus.map(note => note[name].join(note.newline));
      const runs = versions.map(noteHeadings => () => bodies.map(noteHeadings));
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
