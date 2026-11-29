import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";

const root = new URL("../../../../", import.meta.url);
const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8" });
const [base, head] = process.argv.slice(2);
assert.ok(base && head, "Pass the base and candidate commit SHAs");

function load(revision) {
  const sha = git("rev-parse", "--verify", `${revision}^{commit}`).trim();
  const source = git("show", `${sha}:apps/portal/src/AccountManagement.tsx`);
  // Run the actual render-time projection from each commit without loading React.
  const lines = source.match(/^  const otherSessions = .*;\n([\s\S]*?)^  const canPasswordDelete = /m)?.[1];
  assert.match(lines ?? "", /const visibleSessions = /, `Session projection missing at ${sha}`);
  return { sha, filter: new Function("sessions", "sessionQuery", "i18n", `${lines}\nreturn visibleSessions;`) };
}

function fixtures(size) {
  const names = ["Safari", "Firefox in Zürich", "İstanbul Browser", "Chrome", "Chromium", "Chrome", "Chrome", "Chrome"];
  return Array.from({ length: size }, (_, i) => ({
    id: `session-${i}`,
    client_name: `${names[i % names.length]} ${i}`,
    current: i === 0
  }));
}

function batch(filter, rows, query, i18n, expected, repeats) {
  const outputs = new Array(repeats);
  const start = performance.now();
  for (let i = 0; i < repeats; i++) outputs[i] = filter(rows, query, i18n);
  const microseconds = (performance.now() - start) * 1000 / repeats;
  for (const output of outputs) {
    assert.equal(output.length, expected.length);
    for (let i = 0; i < expected.length; i++) {
      if (output[i] !== expected[i]) assert.strictEqual(output[i], expected[i]);
    }
  }
  return microseconds;
}

function summarize(samples) {
  const sorted = samples.toSorted((a, b) => a - b);
  const middle = sorted.length / 2;
  return { median: (sorted[middle - 1] + sorted[middle]) / 2, p95: sorted[Math.ceil(sorted.length * 0.95) - 1] };
}

const revisions = [load(base), load(head)];
const cases = [
  { name: "empty", query: "", locale: "en", matches: size => size },
  { name: "whitespace", query: "  \t\u00a0 ", locale: "en", matches: size => size },
  { name: "many matches", query: "  CHROM \t", locale: "en", matches: size => size * 5 / 8 },
  { name: "few matches", query: "  zÜRICH ", locale: "de", matches: size => size / 8 },
  { name: "no matches", query: "Unknown browser", locale: "en", matches: () => 0 },
  { name: "locale-specific case", query: "  İSTANBUL ", locale: "tr", matches: size => size / 8 }
];
const warmupPairs = 12;
const measuredPairs = 40;
console.log(JSON.stringify({ base: revisions[0].sha, head: revisions[1].sha, node: process.version, units: "µs", warmupPairs, measuredPairs }));
for (const size of [32, 1000, 10000]) {
  const rows = fixtures(size);
  const repeats = Math.ceil(32_000 / size);
  for (const { name, query, locale, matches } of cases) {
    const i18n = { locale };
    const expected = revisions[0].filter(rows, query, i18n);
    assert.equal(expected.length, matches(size));
    const samples = [[], []];
    for (let pair = 0; pair < warmupPairs + measuredPairs; pair++) {
      for (const side of pair % 2 === 0 ? [0, 1] : [1, 0]) {
        const time = batch(revisions[side].filter, rows, query, i18n, expected, repeats);
        if (pair >= warmupPairs) samples[side].push(time);
      }
    }
    const [main, candidate] = samples.map(summarize);
    console.log(JSON.stringify({ size, query: name, matches: expected.length, main, candidate }));
  }
}
