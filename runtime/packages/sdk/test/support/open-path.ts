import { expect, vi } from "vitest";
import type { MdbaseClient } from "../../src/client.js";
import { MemoryReplica, type MemoryReplicaOptions } from "../../src/testing/memory-replica.js";
import type { FilesApi } from "../../src/files.js";
import { portPair, type Connector } from "../../src/transport/port.js";
import { clientFrame, helloParams, helloResult, openUploadResult } from "../../src/wire.js";

// The SDK negotiates API 1.4. File identity arrived in 1.1 and
// file scope and file-change classification in 1.2. Only the methods
// exercised by the matrix are modeled (replica-client-api.md §§4, 10 and 12).
export const apiMinors = [4, 1, 0] as const;
export type ApiMinor = typeof apiMinors[number];

// The three writes in expectOpenData bring the collection to 501. Seeding
// the existing rows avoids 498 extra writes per transport and API version.
const existingPaths = Array.from({length: 498}, (_, i) => `notes/${String(i).padStart(3, "0")}.md`);
export function openPathReplica(options: MemoryReplicaOptions = {}) {
  const replica = new MemoryReplica({...options, confirmDelayMs: 0});
  for (const path of existingPaths) replica.seed({path});
  return replica;
}

export function wireProducer(base: Connector, minor: ApiMinor): Connector {
  return {
    description: base.description,
    async open(hello, signal) {
      const request = clientFrame.dec(hello);
      if (request.kind !== "request" || request.method !== "hello") throw new Error("expected hello");
      expect(helloParams.dec(request.params).versions).toContainEqual({major: 1, minor});
      const opened = await base.open(hello, signal);
      const frame = clientFrame.dec(opened.helloResponse);
      if (frame.kind !== "response" || frame.result === undefined) throw new Error("test hello missing");
      const result = helloResult.dec(frame.result);
      if (minor < 2) delete result.grant.fileFolders;
      frame.result = helloResult.enc({ ...result, version: { major: 1, minor } });
      const helloResponse = clientFrame.enc(frame);
      if (minor !== 0) return {...opened, helloResponse};

      // An actual 1.0 open_upload response has no file_id. Changing just
      // the hello would let a modern response turn this cell green.
      const [client, server] = portPair(), uploads = new Set<number>();
      server.onframe = raw => {
        const frame = clientFrame.dec(raw);
        if (frame.kind === "request" && frame.method === "open_upload") uploads.add(frame.id);
        opened.port.send(raw);
      };
      opened.port.onframe = raw => {
        const frame = clientFrame.dec(raw);
        if (frame.kind === "response" && uploads.delete(frame.id) && frame.result !== undefined) {
          const reply = openUploadResult.dec(frame.result);
          delete reply.fileId;
          server.send(clientFrame.enc({...frame, result: openUploadResult.enc(reply)}));
        } else server.send(raw);
      };
      server.onclose = () => opened.port.close();
      opened.port.onclose = () => server.close();
      return {port: client, helloResponse};
    },
  };
}

/** Seed through this connection too: the data assertions exercise the client
 * returned by the path under test, including its bound FilesApi. */
export async function expectOpenData(records: MdbaseClient, files: FilesApi, minor: ApiMinor) {
  expect(records.link).toBe("open");
  expect(records.hello.version).toEqual({major: 1, minor});
  const seen: string[] = [];
  const watch = records.watchChanges(batch => seen.push(...batch.changes.map(change => change.path)));
  try {
    await watch.ready;
    expect(watch.state).toBe("active");
    const changing = records.pages({limit: 2});
    const first = await changing.next();
    if (first.done) throw new Error("expected a first page");
    expect(first.value.records.map(record => record.path)).toEqual(existingPaths.slice(0, 2));
    for (const path of ["alpha.md", "beta.md", "gamma.md"]) {
      const write = await records.create({path, body: path});
      await expect(write.confirmed).resolves.toMatchObject({state: "confirmed", mutation: write.mutationId});
    }
    await vi.waitFor(() => expect(seen).toContain("gamma.md"));
    await expect(changing.next()).rejects.toMatchObject({code: "invalid_request", reason: "cursor_stale"});
    const pages: string[][] = [];
    for await (const page of records.pages({})) pages.push(page.records.map(record => record.path));
    expect(pages.map(page => page.length)).toEqual([500, 1]);
    expect(pages.flat()).toEqual(["alpha.md", "beta.md", "gamma.md", ...existingPaths]);
    await expect(records.get({path: "gamma.md"}, {include: {body: true}})).resolves.toMatchObject({path: "gamma.md", body: "gamma.md"});
    const bytes = Uint8Array.of(3, 1, 4);
    if (minor < 2) {
      expect(() => files.watch(() => {})).toThrow(expect.objectContaining({code: "upgrade_required", reason: "change_entity_unsupported"}));
    }
    if (minor === 0) {
      await expect(files.upload("figure.bin", bytes)).rejects.toMatchObject({code: "upgrade_required", reason: "file_upload_identity_unsupported"});
    } else {
      const fileChanges: string[] = [];
      const fileWatch = minor >= 2 ? files.watch(batch => fileChanges.push(...batch.changes.map(change => change.path))) : null;
      try {
        await fileWatch?.ready;
        const upload = await files.upload("figure.bin", bytes);
        await expect(upload.confirmed).resolves.toMatchObject({ state: "confirmed", mutation: upload.mutationId });
        const listed = [];
        for await (const file of files.list({})) listed.push({id: file.id, path: file.path});
        expect(listed).toEqual([{id: upload.fileId, path: "figure.bin"}]);
        await expect(files.download(upload.fileId)).resolves.toEqual(bytes);
        if (fileWatch) await vi.waitFor(() => expect(fileChanges).toContain("figure.bin"));
      } finally { fileWatch?.(); }
    }
  } finally { watch(); }
  expect(watch.state).toBe("closed");
}
