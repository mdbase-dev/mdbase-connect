// Runs the room simulation (sim.mjs) over a range of seeds and reports failures.
// Not part of any workspace: copy this folder to a scratch directory, then
//   npm install yjs@13.6.27
//   node run.mjs [runs] [first seed] [json options]
// Options: steps, loss, maxMembers, appendBias, and the two controls
// `randomIds` (imports are not deterministic) and `merged` (a checkpoint made
// against an older entry is merged by lines instead of refused).
import { run } from "./sim.mjs";

const [runs = "300", first = "1", options = "{}"] = process.argv.slice(2);
const opt = JSON.parse(options);
const total = {};
let failed = 0, threw = 0;
const examples = [];
for (let seed = Number(first); seed < Number(first) + Number(runs); seed++) {
  let r;
  try {
    r = run(seed, opt);
  } catch (error) {
    threw++; failed++;
    if (examples.length < 5) examples.push(`seed ${seed}: threw ${error.message}`);
    continue;
  }
  for (const [k, v] of Object.entries(r.stats)) total[k] = (total[k] ?? 0) + v;
  if (!r.ok) {
    failed++;
    if (examples.length < 5) examples.push(`seed ${seed}: ${r.problems.slice(0, 3).join("; ")}`);
  }
}
console.log(JSON.stringify({ runs: Number(runs), failed, threw, options: opt, total }, null, 1));
for (const e of examples) console.log(e);
process.exit(failed ? 1 : 0);
