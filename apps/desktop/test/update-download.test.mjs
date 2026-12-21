import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { access, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { createRequire } from "node:module";
import test from "node:test";

const require = createRequire(import.meta.url);
const {
  artifactMatches,
  downloadArtifact,
  downloadBytes
} = require("../dist/main/update-download.js");

function response(body, url = "https://downloads.example/artifact", headers = {}) {
  const value = new Response(body, { status: 200, headers });
  Object.defineProperty(value, "url", { value: url });
  return value;
}

function artifact(bytes, overrides = {}) {
  return {
    name: "update.zip",
    url: "https://downloads.example/update.zip",
    sigstore_url: "https://downloads.example/update.zip.sigstore.json",
    sha256: createHash("sha256").update(bytes).digest("hex"),
    size: bytes.length,
    kind: "zip",
    ...overrides
  };
}

test("artifact download streams, reports progress, and atomically verifies digest", async () => {
  const directory = await mkdtemp(join(tmpdir(), "mdbase-update-download-"));
  const destination = join(directory, "update.zip");
  const bytes = Buffer.alloc(128 * 1024, 17);
  const progress = [];
  await writeFile(destination, "corrupt cache entry");
  await downloadArtifact(
    artifact(bytes),
    destination,
    (value) => progress.push(value),
    async () =>
      response(bytes, "https://cdn.example/update.zip", {
        "content-length": String(bytes.length)
      })
  );
  assert.deepEqual(await readFile(destination), bytes);
  assert.equal(progress.at(-1), 100);
  assert.equal(await artifactMatches(destination, artifact(bytes)), true);
});

test("digest mismatch removes partial output and cannot become a staged artifact", async () => {
  const directory = await mkdtemp(join(tmpdir(), "mdbase-update-download-"));
  const destination = join(directory, "update.zip");
  const bytes = Buffer.from("tampered update");
  await assert.rejects(
    downloadArtifact(
      artifact(bytes, { sha256: "0".repeat(64) }),
      destination,
      () => undefined,
      async () =>
        response(bytes, "https://cdn.example/update.zip", {
          "content-length": String(bytes.length)
        })
    ),
    /signed digest/
  );
  await assert.rejects(access(destination));
  assert.deepEqual(await readdir(directory), []);
});

test("declared and streamed size mismatches fail closed", async () => {
  const directory = await mkdtemp(join(tmpdir(), "mdbase-update-download-"));
  const bytes = Buffer.from("update");
  await assert.rejects(
    downloadArtifact(
      artifact(bytes),
      join(directory, "declared.zip"),
      () => undefined,
      async () =>
        response(bytes, "https://cdn.example/update.zip", {
          "content-length": String(bytes.length + 1)
        })
    ),
    /size does not match/
  );
  await assert.rejects(
    downloadArtifact(
      artifact(bytes),
      join(directory, "streamed.zip"),
      () => undefined,
      async () => response(Buffer.concat([bytes, Buffer.from("extra")]))
    ),
    /exceeds its signed size/
  );
});

test("signature downloads enforce size, TLS after redirects, and timeout", async () => {
  await assert.rejects(
    downloadBytes(
      "https://downloads.example/bundle",
      4,
      async () =>
        response("12345", "https://cdn.example/bundle", { "content-length": "5" })
    ),
    /too large/
  );
  await assert.rejects(
    downloadBytes(
      "https://downloads.example/bundle",
      10,
      async () => response("{}", "http://attacker.example/bundle")
    ),
    /insecure URL/
  );
  await assert.rejects(
    downloadBytes(
      "https://downloads.example/bundle",
      10,
      async (_url, options) =>
        new Promise((_resolve, reject) => {
          options.signal.addEventListener("abort", () =>
            reject(new DOMException("timed out", "AbortError"))
          );
        }),
      5
    ),
    /timed out/
  );
});

test("the overall check signal cancels signature and artifact bodies before their request timeout", async () => {
  const directory = await mkdtemp(join(tmpdir(), "mdbase-update-download-"));
  for (const kind of ["signature", "artifact"]) {
    const controller = new AbortController();
    const started = Promise.withResolvers();
    const destination = join(directory, "cancelled.zip");
    const transport = async (_url, { signal }) => {
      const body = new ReadableStream({
        start(stream) {
          stream.enqueue(Buffer.from("partial"));
          signal.addEventListener("abort", () => stream.error(signal.reason), { once: true });
        }
      });
      const response = new Response(body);
      Object.defineProperty(response, "url", { value: "https://downloads.example/update" });
      started.resolve();
      return response;
    };
    const pending = kind === "signature"
      ? downloadBytes("https://downloads.example/bundle", 100, transport, 60_000, controller.signal)
      : downloadArtifact(artifact(Buffer.from("partial archive")), destination, () => {}, transport, 60_000, controller.signal);
    const rejected = assert.rejects(pending, /check deadline/);
    await started.promise;
    controller.abort(new Error("check deadline"));
    await rejected;
    await assert.rejects(readFile(destination), { code: "ENOENT" });
    assert.deepEqual(await readdir(directory), []);
  }
});

test("an archive can make steady progress for longer than one request timeout", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "mdbase-update-download-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const bytes = Buffer.from("abcdefghijklmnopqrstuvwx");
  const destination = join(directory, "update.zip");
  const transport = async (_url, { signal }) => {
    let offset = 0;
    return response(new ReadableStream({
      async pull(stream) {
        await delay(50, undefined, { signal });
        stream.enqueue(bytes.subarray(offset, offset + 1));
        offset++;
        if (offset === bytes.length) stream.close();
      }
    }));
  };
  // At least 1.2 seconds of transfer, with just 50 ms between chunks.
  await downloadArtifact(artifact(bytes), destination, () => {}, transport, 1_000);
  assert.deepEqual(await readFile(destination), bytes);
});

test("an archive that stops sending bytes times out and discards its partial file", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "mdbase-update-download-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const transport = async (_url, { signal }) => response(new ReadableStream({
    start(stream) {
      stream.enqueue(Buffer.from("a"));
      signal.addEventListener("abort", () => stream.error(signal.reason), { once: true });
    }
  }));
  await assert.rejects(downloadArtifact(artifact(Buffer.from("ab")), join(directory, "update.zip"),
    () => {}, transport, 50), { name: "AbortError" });
  assert.deepEqual(await readdir(directory), []);
});

test("cached artifacts are rehashed rather than trusted by filename or length", async () => {
  const directory = await mkdtemp(join(tmpdir(), "mdbase-update-download-"));
  const destination = join(directory, "update.zip");
  const expected = Buffer.from("expected");
  await writeFile(destination, Buffer.from("tampered"));
  assert.equal(
    await artifactMatches(
      destination,
      artifact(expected, { size: Buffer.byteLength("tampered") })
    ),
    false
  );
});
