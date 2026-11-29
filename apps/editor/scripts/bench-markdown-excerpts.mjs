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
  "Usage: node --expose-gc apps/editor/scripts/bench-markdown-excerpts.mjs BASE HEAD [even pair count >= 20]");

const sizes = [60, 1_000, 10_000];
const warmups = 16;
const descriptor = {
  name: "note",
  definition: {},
  collection: { display: { name_field: "title", description_field: "/summary/text" } },
  schema: { type: "object" },
  extensions: {}
};
const noteTypes = [descriptor];
const source = "apps/editor/src";
const git = (...args) => execFileSync("git", args, {
  cwd: join(import.meta.dirname, "../../.."),
  maxBuffer: 32 * 1024 * 1024
});
const revisions = [base, head].map(ref => git("rev-parse", "--verify", `${ref}^{commit}`).toString().trim());
const scratch = mkdtempSync(join(tmpdir(), "editor-markdown-"));
const sourceUrl = pathToFileURL(scratch + "/").href;
// Load the real TypeScript from both commits. Neither translation path is
// part of these projections, so fail if a fixture starts exercising one.
const unusedLocalization = "data:text/javascript," + encodeURIComponent(`
  function unexpected() { throw new Error("Unexpected localization in Markdown benchmark"); }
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
  return import(pathToFileURL(join(directory, source, "note.ts")).href);
}

function makeNote(index) {
  const path = `Projects ${index % 12}/研究 ${index % 53}/Note ${index}.md`;
  const frontmatter = {
    title: index % 10 === 0 ? `Title ${index}` : index,
    summary: { text: index % 13 === 0 ? "A description supplied by the note's type." : [] },
    tags: [`area/project-${index % 30}`]
  };
  const newline = index % 5 === 0 ? "\r\n" : "\n";
  const opening = index % 4 === 0
    ? ["", "~~~md", "## Inside a fence", "~~~", "![[Assets/cover.png]]", "| Column | Value |"]
    : [""];
  const paragraph = [
    "The **café** team shares a [[Roadmap#Next|roadmap]] and a [changelog](https://example.org).",
    "Take the résumé of the next release to the team and record their decisions. 📓",
    "- [ ] Review the proposal with the 研究 group before the end of the week."
  ];
  const shortBody = [`# Title ${index}`, ...opening, ...paragraph].join(newline);
  const length = index % 20 === 0 ? 900 : index % 5 === 0 ? 80 : 3 + index % 12;
  const tail = Array.from({ length }, (_, line) => line % 10 === 0
    ? `## Section ${line + 1}`
    : paragraph[(index + line) % paragraph.length]);
  const note = { path, frontmatter, effectiveFrontmatter: frontmatter, types: index % 3 === 0 ? ["note"] : [],
    file: { path, tags: ["inline/review"] } };
  return {
    short: { ...note, body: shortBody },
    mixed: { ...note, body: [shortBody, ...tail].join(newline) },
    opaque: { ...note,
      path: `Annotations/研究/45007168-741e-4bf3-abfd-${index.toString(16).padStart(12, "0")}.md`,
      types: [],
      body: [...opening, ...paragraph, ...tail].join(newline)
    },
    skipped: [...opening, "---", "~~~md", ...tail, "~~~"].join(newline),
    snippet: paragraph.slice(0, 1 + index % paragraph.length).join(newline)
  };
}

function measure(run, repeats) {
  global.gc();
  const output = new Array(repeats);
  const start = process.threadCpuUsage();
  for (let i = 0; i < repeats; i++) output[i] = run();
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
  console.log(`Node ${process.version} | base ${revisions[0]} | head ${revisions[1]} | ${warmups} warm-up pairs + ${pairs} measured pairs | main-thread CPU ms per vault`);
  console.log("| Projection | Notes | Main median | Head median | Δ median | Main p95 | Head p95 | Δ p95 |");
  console.log("|---|---:|---:|---:|---:|---:|---:|---:|");
  for (const count of sizes) {
    const notes = Array.from({ length: count }, (_, index) => makeNote(index));
    const repeats = Math.ceil(1200 / count);
    const cases = {
      "Excerpt, mixed": ({ noteExcerpt }) => { const types = [descriptor]; return notes.map(note => noteExcerpt(note.mixed, types)); },
      "Excerpt, short": ({ noteExcerpt }) => { const types = [descriptor]; return notes.map(note => noteExcerpt(note.short, types)); },
      "Opaque title, mixed": ({ noteTitle }) => notes.map(note => noteTitle(note.opaque, noteTypes)),
      "Bounded, no prose": ({ markdownPlainText }) => notes.map(note => markdownPlainText(note.skipped, "", 160)),
      "Unbounded snippet": ({ markdownPlainText }) => notes.map(note => markdownPlainText(note.snippet))
    };
    for (const [name, run] of Object.entries(cases)) {
      const samples = [[], []];
      const runs = versions.map(version => () => run(version));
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
        const [main, head] = samples.map(times => percentile(times, fraction));
        return [main.toFixed(4), head.toFixed(4), `${((head / main - 1) * 100).toFixed(1)}%`];
      });
      console.log(`| ${name} | ${count} | ${stats.join(" | ")} |`);
    }
  }
} finally {
  loader.deregister();
  rmSync(scratch, { recursive: true, force: true });
}
