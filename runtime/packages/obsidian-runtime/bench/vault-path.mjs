// node bench/vault-path.mjs <base> <head> <base-first|head-first>
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { stripTypeScriptTypes } from "node:module";

const [base, head, order] = process.argv.slice(2);
assert.ok(["base-first", "head-first"].includes(order));
async function validator(ref) {
  const src = execFileSync("git", ["show", ref + ":runtime/packages/obsidian-runtime/src/vault/types.ts"], { encoding: "utf8" });
  const js = stripTypeScriptTypes(src, { mode: "transform" });
  return (await import("data:text/javascript;base64," + Buffer.from(js).toString("base64"))).checkRelPath;
}
const variants = await Promise.all([base, head].map(validator));
function outcome(validate, path) {
  try { validate(path); return null; }
  catch (e) { return [e.name, e.kind, e.detail, e.message]; }
}
for (const segment of ["", ".", "..", "...", ".hidden", "a.b", "研究", "\u2028", "\u2029", "\\", ":", ...Array.from({length: 33}, (_, i) => String.fromCharCode(i === 32 ? 127 : i))]) {
  for (const prefix of ["", "/", "folder/"]) {
    for (const suffix of ["", "/", "/file.md"]) {
      const path = prefix + segment + suffix;
      assert.deepEqual(outcome(variants[1], path), outcome(variants[0], path));
    }
  }
}
for (const size of [32, 1000, 10000]) {
  const paths = Array.from({ length: size }, (_, i) => `projects/研究/notes-${i % 7}/café-${i}.md`);
  for (const hit of [true, false]) {
    const index = new Map(hit ? paths.map((p, i) => [p, i]) : []);
    const expected = paths.map(p => index.get(p));
    const samples = [[], []];
    const batch = Math.ceil(10000 / size);
    for (let pair = 0; pair < 48; pair++) {
      const first = (pair + Number(order === "head-first")) % 2;
      for (const variant of [first, 1 - first]) {
        const validate = variants[variant];
        const start = performance.now();
        const results = Array.from({length: batch}, () => paths.map(path => {
          validate(path);
          return index.get(path);
        }));
        const elapsed = (performance.now() - start) / batch;
        for (const result of results) assert.deepEqual(result, expected);
        if (pair >= 8) samples[variant].push(elapsed);
      }
    }
    const stats = samples.map(values => {
      values.sort((a, b) => a - b);
      return [(values[19] + values[20]) / 2, values[37]];
    });
    console.log(JSON.stringify({size, hit, stats}));
  }
}
