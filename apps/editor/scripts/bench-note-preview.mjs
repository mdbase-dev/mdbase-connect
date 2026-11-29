import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { stripTypeScriptTypes } from "node:module";
import { performance } from "node:perf_hooks";

const [base, head, order] = process.argv.slice(2);
assert(base && head && ["base-first", "head-first"].includes(order),
  "Usage: node apps/editor/scripts/bench-note-preview.mjs BASE HEAD base-first|head-first");

const git = (...args) => execFileSync("git", args, {
  cwd: new URL("../../..", import.meta.url),
  encoding: "utf8"
}).trimEnd();
const revisions = [base, head].map(ref => git("rev-parse", "--verify", `${ref}^{commit}`));

async function load(revision) {
  // Load the React-free excerpt code verbatim from the committed TSX.
  const source = git("show", `${revision}:apps/editor/src/NotePreview.tsx`);
  const excerpt = source.match(/^(?:const previewTitleCollator[^\n]*\n\n)?export function notePreviewExcerpt\([\s\S]+?^}/m);
  const cleanup = source.match(/^function cleanMarkdown\([\s\S]+?^}/m);
  assert(excerpt && cleanup, `Excerpt source changed shape at ${revision}`);
  const code = stripTypeScriptTypes(`${excerpt[0]}\n${cleanup[0]}`);
  return (await import(`data:text/javascript,${encodeURIComponent(code)}`)).notePreviewExcerpt;
}

const versions = await Promise.all(revisions.map(load));
const warmups = 12;
const pairs = 40;
const workloads = {
  "Early excerpt": (i, title, separator) => [
    `# ${title}`,
    `**Draft ${i}** refers to [[Project|the project]] and its review notes.`,
    ...Array.from({ length: 12 + i % 12 }, (_, j) => `Later paragraph ${j} contains [a link](https://example.com).`)
  ].join(separator),
  "Late excerpt": (i, title, separator) => [
    `# ${title}`, "```ts\nignored()\n```", "~~~\nignored, too\n~~~",
    "<hr>", `> ${title.normalize("NFD")}`,
    `![Sketch ${i}](sketch.png) ${"A longer line with words to clip. ".repeat(10)}`
  ].join(separator),
  "Title-only miss": (_i, title, separator) => [
    `# ${title}`, `**${title.toUpperCase()}**`, title.normalize("NFD"), "<hr>"
  ].join(separator),
  "No visible text": (i) => ["", "<hr>", "```\nignored()\n```", "\r\n\r\n"][i % 4]
};

function percentile(values, fraction) {
  const sorted = values.toSorted((a, b) => a - b);
  return fraction === 0.5
    ? (sorted[sorted.length / 2 - 1] + sorted[sorted.length / 2]) / 2
    : sorted[Math.ceil(sorted.length * fraction) - 1];
}

console.log(`${process.version} | base ${revisions[0]} | head ${revisions[1]} | ${order} | ${warmups} warm-up and ${pairs} measured pairs`);
console.log("| Workload | Notes | Main median (ms) | Head median (ms) | Main p95 (ms) | Head p95 (ms) |");
console.log("|---|---:|---:|---:|---:|---:|");
for (const [name, body] of Object.entries(workloads)) {
  for (const count of [32, 1_000, 10_000]) {
    const inputs = Array.from({ length: count }, (_, i) => {
      const title = `Café ${i} 研究`;
      return { title, body: body(i, title, ["\n\n", "\r\n \r\n", "\n\u00a0\n"][i % 3]), limit: [42, 104, 280][i % 3] };
    });
    const repeats = Math.ceil(1_000 / count);
    const outputs = versions.map(() => new Array(repeats * count));
    const samples = versions.map(() => []);
    for (let pair = 0; pair < warmups + pairs; pair++) {
      const first = (pair + Number(order === "head-first")) % 2;
      for (const version of [first, 1 - first]) {
        const excerpt = versions[version];
        const output = outputs[version];
        const start = performance.now();
        let index = 0;
        for (let repeat = 0; repeat < repeats; repeat++) {
          for (const input of inputs) output[index++] = excerpt(input.body, input.title, input.limit);
        }
        if (pair >= warmups) samples[version].push((performance.now() - start) / repeats);
      }
      assert.deepStrictEqual(outputs[1], outputs[0], `${name}, ${count} notes, pair ${pair + 1}`);
    }
    const times = [0.5, 0.95].flatMap(fraction => samples.map(values => percentile(values, fraction).toFixed(4)));
    console.log(`| ${name} | ${count} | ${times.join(" | ")} |`);
  }
}
