// Pass the baseline and candidate mutation-fingerprint.js paths and AB or BA.
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const [baselinePath, candidatePath, order] = process.argv.slice(2);
assert.ok(baselinePath && candidatePath && ["AB", "BA"].includes(order));
const apis = await Promise.all([baselinePath, candidatePath].map(
  path => import(pathToFileURL(resolve(path)))
));

function batch(api, inputs) {
  return inputs.map(input => api.canonicalMutationInput(input));
}

function stats(samples) {
  samples.sort((a, b) => a - b);
  const middle = samples.length / 2;
  return {
    median: (samples[middle - 1] + samples[middle]) / 2,
    p95: samples[Math.ceil(samples.length * 0.95) - 1]
  };
}

for (const size of [32, 1000, 10000]) {
  const inputs = Array.from({ length: size }, (_, i) => ({
    path: `notes/${i}.md`,
    frontmatter: { title: `Meeting ${i} café 資料 🗂`, tags: ["work", "meetings"] },
    body: [
      "# Planning notes\n\nDiscuss next steps and assign owners.\n",
      "# Planning notes\n\nDiscuss café, 資料 and 🗂. Review next steps and assign owners.\n"
    ][i % 2].repeat(4 + i % 13)
  }));
  const expected = batch(apis[0], inputs);
  const expectedBytes = Buffer.from(expected.join(""));
  const samples = [[], []];
  const warmups = size === 32 ? 100 : 14;
  for (let pair = 0; pair < warmups + 80; pair++) {
    const baselineFirst = (pair % 2 === 0) === (order === "AB");
    for (const index of baselineFirst ? [0, 1] : [1, 0]) {
      const start = performance.now();
      const output = batch(apis[index], inputs);
      const ms = performance.now() - start;
      assert.deepStrictEqual(output, expected);
      assert.ok(Buffer.from(output.join("")).equals(expectedBytes));
      if (pair >= warmups) samples[index].push(ms);
    }
  }
  const [baseline, candidate] = samples.map(stats);
  console.log(JSON.stringify({ node: process.version, size, order, baseline, candidate }));
}
