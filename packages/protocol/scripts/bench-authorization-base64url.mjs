// Pass baseline and candidate compiled application-authorization.js paths.
import assert from "node:assert/strict";
import { createECDH } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const paths = process.argv.slice(2);
assert.equal(paths.length, 2, "expected baseline and candidate application-authorization.js paths");
const versions = await Promise.all(paths.map(path => import(pathToFileURL(resolve(path)))));
const { binding } = JSON.parse(readFileSync(
  new URL("../test/fixtures/application-authorization-v4.json", import.meta.url), "utf8"
));

function bindings(count) {
  const ecdh = createECDH("prime256v1");
  return Array.from({ length: count }, (_, i) => {
    const privateKey = Buffer.alloc(32);
    privateKey.writeUInt32BE(100 + i, 28);
    ecdh.setPrivateKey(privateKey);
    const version = i % 2 ? 5 : 4;
    return {
      ...binding, protocol_version: version,
      contracts: { ...binding.contracts, authorization_binding: version },
      state: `notes/café/資料/🗂/${i}`,
      installation_signing_public_key: ecdh.getPublicKey().toString("base64url")
    };
  });
}

const workloads = {
  signing: (api, inputs) => inputs.map(input => api.authorizationSigningMessage(input)),
  async installation(api, inputs) {
    const output = [];
    for (const input of inputs) {
      output.push(await api.applicationInstallationIdFromPublicKey(input.installation_signing_public_key));
    }
    return output;
  }
};

function bytes(output) {
  return typeof output[0] === "string" ? Buffer.from(output.join("")) : Buffer.concat(output);
}

for (const size of [32, 1000, 10000]) {
  const inputs = bindings(size);
  for (const [workload, run] of Object.entries(workloads)) {
    const expected = await run(versions[0], inputs);
    const expectedBytes = bytes(expected);
    const samples = [[], []];
    const warmups = size === 32 ? 60 : 6;
    for (let pair = 0; pair < warmups + 40; pair++) {
      for (const index of pair % 2 ? [1, 0] : [0, 1]) {
        const start = performance.now();
        const output = await run(versions[index], inputs);
        const ms = performance.now() - start;
        assert.deepStrictEqual(output, expected);
        assert.ok(bytes(output).equals(expectedBytes));
        if (pair >= warmups) samples[index].push(ms);
      }
    }
    const [baseline, candidate] = samples.map(values => {
      values.sort((a, b) => a - b);
      return { median: (values[19] + values[20]) / 2, p95: values[37] };
    });
    console.log(JSON.stringify({ size, workload, unit: "ms/batch", baseline, candidate }));
  }
}
