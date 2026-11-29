import assert from "node:assert/strict";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const [baseline, candidate] = process.argv.slice(2);
assert(baseline && candidate, "Usage: node benchmarks/command-palette.mjs <main CommandPalette.js> <candidate CommandPalette.js>");

const load = async (file) => (await import(pathToFileURL(resolve(file)).href)).matchingCommands;
const matchers = await Promise.all([load(baseline), load(candidate)]);
const sizes = [100, 1_000, 10_000];
const pairs = 40;
const warmup = 12;
const showAll = ["navigation"];
const entries = [
  ["Atlas collection", "collections"],
  ["Review Atlas access", "approvals"],
  ["Atlas archive", "collections"],
  ["Notes workspace", "collections"],
  ["Rename Atlas collection", "actions"],
  ["Beacon browser", "sessions"],
  ["Mira device", "computers"],
  ["Archive viewer", "apps"],
];
const navigation = ["Home", "Collections", "Apps", "Computers", "Account", "Overview", "Storage", "Access"];
const run = () => {};

function fixture(size) {
  return Array.from({ length: size }, (_, index) => {
    const [label, group] = entries[index % entries.length];
    const destination = navigation[index - (size - navigation.length)];
    return Object.freeze({
      id: `cmd-${index}`,
      label: destination ? `Go to ${destination}` : `${label} ${String(index).padStart(5, "0")}${index % 512 === 1 ? " Western Orbit" : ""}`,
      group: destination ? "navigation" : group,
      detail: index % 3 === 0 ? "Synced by Montréal · Western region" : "Hosted · Helsinki",
      keywords: index % 2 === 0 ? "orbit shared record" : "orbit private",
      context: index < 3 ? "Active collection" : index === 3 ? "" : undefined,
      run,
    });
  });
}

function sample(match, commands, queries, repeats) {
  const outputs = new Array(queries.length * repeats);
  let index = 0;
  const start = performance.now();
  for (let repeat = 0; repeat < repeats; repeat++) {
    for (const query of queries) outputs[index++] = match(commands, query, showAll);
  }
  return { us: (performance.now() - start) * 1_000 / outputs.length, outputs };
}

function stats(samples) {
  const sorted = [...samples].sort((a, b) => a - b);
  const middle = sorted.length / 2;
  return [(sorted[middle - 1] + sorted[middle]) / 2, sorted[Math.ceil(sorted.length * 0.95) - 1]];
}

console.log(`Node ${process.version}, locale ${Intl.DateTimeFormat().resolvedOptions().locale}, ${pairs} pairs after ${warmup} warm-up pairs`);
console.log("| Commands | Query | Main median (µs) | PR median (µs) | Main p95 (µs) | PR p95 (µs) |");
console.log("| ---: | --- | ---: | ---: | ---: | ---: |");
for (const size of sizes) {
  const commands = Object.freeze(fixture(size));
  const byId = new Map(commands.map((command) => [command.id, command]));
  const tail = commands[size - navigation.length - 1];
  const workloads = [
    ["Browse", ["", "   "]],
    ["Common label", ["a", "at", "atlas", "atlas collection"]],
    ["Mixed metadata", ["western", "western orbit", "montréal orbit", "orbit private"]],
    ["Specific label", [tail.label, tail.label.split(" ").at(-1), "go to storage", "mira 00006"]],
    ["No results", ["missing-item", "atlas nowhere", "nonexistent 0123", "[typo]"]],
  ];
  for (const [workload, queries] of workloads) {
    const times = [[], []];
    const repeats = size === 100 ? 64 : size === 1_000 ? 16 : 2;
    for (let pair = 0; pair < warmup + pairs; pair++) {
      const first = pair % 2;
      const results = [];
      for (const index of [first, 1 - first]) {
        results[index] = sample(matchers[index], commands, queries, repeats);
        if (pair >= warmup) times[index].push(results[index].us);
      }
      for (let i = 0; i < results[0].outputs.length; i++) {
        const expected = results[0].outputs[i];
        const actual = results[1].outputs[i];
        assert.deepStrictEqual(actual, expected, `${size}/${workload} pair ${pair}, query ${JSON.stringify(queries[i % queries.length])}`);
        for (const command of actual) {
          const original = byId.get(command.id);
          if (original.context) {
            assert.notStrictEqual(command, original);
          } else {
            assert.strictEqual(command, original);
          }
        }
      }
    }
    const [[baseMedian, baseP95], [prMedian, prP95]] = times.map(stats);
    const values = [baseMedian, prMedian, baseP95, prP95].map((value) => value.toFixed(2));
    console.log(`| ${size} | ${workload} | ${values.join(" | ")} |`);
  }
}
