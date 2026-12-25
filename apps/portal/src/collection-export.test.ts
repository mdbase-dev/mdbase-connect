import { unzipSync } from "fflate";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  buildCollectionZip,
  collectCollectionFiles,
  CollectionExportUnauthenticatedError,
  CollectionExportUnavailableError,
  exportCollectionAsZip,
  normalizeArchivePath,
  sanitizeZipFilename,
  triggerZipDownload,
  type CollectionExportProgress,
  type ExportableCollectionClient
} from "./collection-export";
import { connect, mdbaseError, type FileView, type QueryResult, type RecordView } from "@mdbase-dev/sdk/thin-client";

vi.mock("@mdbase-dev/sdk/thin-client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@mdbase-dev/sdk/thin-client")>();
  return { ...actual, connect: vi.fn(actual.connect) };
});

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function streamFromChunks(chunks: readonly Uint8Array[]): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk);
      controller.close();
    }
  });
}

function makeFakeClient(input: {
  resources?: ReadonlyArray<{ path: string; text: string }>;
  records?: ReadonlyArray<{ id: string; path: string; document: string }>;
  files?: ReadonlyArray<{ id: string; path: string; bytes: Uint8Array; chunks?: readonly Uint8Array[] }>;
  resourcePageSize?: number;
  recordPageSize?: number;
  filePageSize?: number;
  resetRecordCursorOnce?: boolean;
  incompleteQuery?: boolean;
  incompleteResourceInventory?: boolean;
  incompleteFileInventory?: boolean;
}): ExportableCollectionClient {
  const resources = input.resources ?? [];
  const records = input.records ?? [];
  const files = input.files ?? [];
  const resourcePageSize = input.resourcePageSize ?? 64;
  const recordPageSize = input.recordPageSize ?? 500;
  const filePageSize = input.filePageSize ?? 100;
  let didReset = false;

  const resourceByPath = new Map(resources.map((entry) => [entry.path, entry]));
  const recordById = new Map(records.map((entry) => [entry.id, entry]));
  const fileById = new Map(files.map((entry) => [entry.id, entry]));

  return {
    resources: {
      async list(o = {}) {
        const start = o.cursor ? Number(o.cursor) : 0;
        const slice = resources.slice(start, start + resourcePageSize);
        const next = start + slice.length;
        const complete = next >= resources.length;
        if (input.incompleteResourceInventory) {
          return {
            resources: slice.map((entry) => ({
              path: entry.path,
              revision: "rev",
              size: encoder.encode(entry.text).byteLength,
              state: "confirmed" as const
            })),
            complete: false
          };
        }
        return {
          resources: slice.map((entry) => ({
            path: entry.path,
            revision: "rev",
            size: encoder.encode(entry.text).byteLength,
            state: "confirmed" as const,
            ...(o.text ? { text: entry.text } : {})
          })),
          complete,
          ...(complete ? {} : { cursor: String(next) })
        };
      },
      async get(path) {
        const found = resourceByPath.get(path);
        if (!found) throw new Error(`Missing resource ${path}`);
        return {
          path: found.path,
          revision: "rev",
          size: encoder.encode(found.text).byteLength,
          state: "confirmed" as const,
          text: found.text
        };
      }
    },
    async *pages(_query, o = {}) {
      let start = 0;
      for (;;) {
        if (input.resetRecordCursorOnce && start > 0 && !didReset) {
          didReset = true;
          await o.onReset?.({
            reason: "cursor_stale",
            error: new Error("stale") as never,
            pagesYielded: 1
          });
          start = 0;
          continue;
        }
        const slice = records.slice(start, start + recordPageSize);
        const next = start + slice.length;
        const hasMore = next < records.length;
        const page: QueryResult = {
          records: slice.map((entry) => ({
            id: entry.id,
            path: entry.path,
            revision: "rev",
            frontmatter: {},
            types: [],
            state: { status: "confirmed", confirmedSeq: 1 }
          })) as unknown as RecordView[],
          complete: !input.incompleteQuery,
          asOf: 1,
          hasMore,
          ...(hasMore ? { cursor: String(next) } : {})
        };
        yield page;
        if (!hasMore) return;
        start = next;
      }
    },
    async get(ref) {
      const id = typeof ref === "string" ? ref : "id" in ref ? ref.id : "";
      const found = recordById.get(id);
      if (!found) throw new Error(`Missing record ${id}`);
      return {
        id: found.id,
        path: found.path,
        revision: "rev",
        frontmatter: {},
        document: found.document,
        types: [],
        state: { status: "confirmed", confirmedSeq: 1 }
      } as unknown as RecordView;
    },
    files: {
      async listPage(o = {}) {
        const start = o.cursor ? Number(o.cursor) : 0;
        const slice = files.slice(start, start + filePageSize);
        const next = start + slice.length;
        const complete = next >= files.length;
        const views: FileView[] = slice.map((entry) => ({
          id: entry.id,
          path: entry.path,
          size: entry.bytes.byteLength,
          digest: "sha256:00",
          media: "other",
          state: "materialized",
          confirmedSeq: 1
        }));
        if (input.incompleteFileInventory) {
          return { files: views, complete: false };
        }
        return {
          files: views,
          complete,
          ...(complete ? {} : { cursor: String(next) })
        };
      },
      downloadStream(ref) {
        const id = typeof ref === "string" ? ref : "id" in ref ? ref.id : "";
        const found = fileById.get(id);
        if (!found) throw new Error(`Missing file ${id}`);
        const chunks = found.chunks ?? [found.bytes];
        const stream = streamFromChunks(chunks);
        const view: FileView = {
          id: found.id,
          path: found.path,
          size: found.bytes.byteLength,
          digest: "sha256:00",
          media: "other",
          state: "materialized",
          confirmedSeq: 1
        };
        return Object.assign(stream, { file: Promise.resolve(view) });
      }
    }
  };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.mocked(connect).mockReset();
});

describe("sanitizeZipFilename", () => {
  it("produces safe .zip filenames from collection names", () => {
    expect(sanitizeZipFilename("Work Notes")).toBe("Work Notes.zip");
    expect(sanitizeZipFilename("Q4 / 2026: Roadmap?*")).toBe("Q4 - 2026- Roadmap.zip");
    expect(sanitizeZipFilename("   ...   ")).toBe("collection.zip");
    expect(sanitizeZipFilename("archive.zip")).toBe("archive.zip");
    expect(sanitizeZipFilename("Line\nBreak\tName")).toBe("Line Break Name.zip");
  });
});

describe("normalizeArchivePath", () => {
  it("accepts collection-relative POSIX paths and rejects traversal", () => {
    expect(normalizeArchivePath("mdbase.yaml")).toBe("mdbase.yaml");
    expect(normalizeArchivePath("_types/task.md")).toBe("_types/task.md");
    expect(normalizeArchivePath("projects/2026/roadmap.md")).toBe("projects/2026/roadmap.md");
    expect(normalizeArchivePath("/leading/slash.md")).toBe("leading/slash.md");
    expect(() => normalizeArchivePath("../secret.md")).toThrow(/Invalid archive path/);
    expect(() => normalizeArchivePath("a/../b.md")).toThrow(/Invalid archive path/);
    expect(() => normalizeArchivePath("a\\b.md")).toThrow(/Invalid archive path/);
    expect(() => normalizeArchivePath("")).toThrow(/Invalid archive path/);
  });
});

describe("collectCollectionFiles and buildCollectionZip", () => {
  it("exports config, type definitions, nested Markdown records with YAML frontmatter, and non-Markdown binary files byte-for-byte", async () => {
    const configYaml = "spec_version: \"0.2.1\"\ntypes_folder: _types\n";
    const taskType = "---\nname: task\nfields:\n  status:\n    type: enum\n    values: [open, done]\n---\n";
    const noteDoc = "---\ntype: note\ntitle: Welcome — 日本語\ntags:\n  - alpha\n  - beta\n---\n\n# Hello\r\n\r\nExact bytes preserved.\n";
    const nestedTaskDoc = "---\ntype: task\nstatus: open\n---\n\nShip collection export.\n";
    const oversizedMarkdown = encoder.encode("---\ntitle: Big Note\n---\n\nUnindexed markdown body.\n");
    const pngBytes = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0xff, 0x7f, 0x80]);
    const pdfPart1 = Uint8Array.from([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37, 0x0a]);
    const pdfPart2 = Uint8Array.from([0x00, 0x01, 0x02, 0xfe, 0xff]);
    const pdfBytes = Uint8Array.from([...pdfPart1, ...pdfPart2]);
    const emptyBytes = new Uint8Array(0);

    const client = makeFakeClient({
      resources: [
        { path: "mdbase.yaml", text: configYaml },
        { path: "_types/task.md", text: taskType },
        { path: "_contracts/example.json", text: "{\"version\":1}\n" }
      ],
      records: [
        { id: "00000000-0000-7000-8000-000000000001", path: "welcome.md", document: noteDoc },
        { id: "00000000-0000-7000-8000-000000000002", path: "projects/2026/tasks/export.md", document: nestedTaskDoc }
      ],
      files: [
        { id: "00000000-0000-7000-8000-000000000101", path: "assets/images/logo.png", bytes: pngBytes },
        { id: "00000000-0000-7000-8000-000000000102", path: "docs/nested/spec.pdf", bytes: pdfBytes, chunks: [pdfPart1, pdfPart2] },
        { id: "00000000-0000-7000-8000-000000000103", path: "attachments/empty.bin", bytes: emptyBytes },
        { id: "00000000-0000-7000-8000-000000000104", path: "archive/large-note.md", bytes: oversizedMarkdown }
      ],
      resourcePageSize: 1,
      recordPageSize: 1,
      filePageSize: 2,
      resetRecordCursorOnce: true
    });

    const progressEvents: CollectionExportProgress[] = [];
    const close = vi.fn();
    const result = await exportCollectionAsZip({
      baseUrl: "https://connect.mdbase.dev",
      collectionId: "11111111-1111-4111-8111-111111111111",
      collectionName: "My Notes",
      mode: "cloud_copy",
      onProgress: (event) => progressEvents.push(event),
      openClient: async () => ({ client, close })
    });

    expect(close).toHaveBeenCalledTimes(1);
    expect(result.filename).toBe("My Notes.zip");
    expect(result.fileCount).toBe(9);
    expect(progressEvents[0]).toEqual({ phase: "connecting" });
    expect(progressEvents.at(-1)).toEqual({ phase: "building_zip", files: 9 });

    const unzipped = unzipSync(result.bytes);
    expect(Object.keys(unzipped).sort()).toEqual([
      "_contracts/example.json",
      "_types/task.md",
      "archive/large-note.md",
      "assets/images/logo.png",
      "attachments/empty.bin",
      "docs/nested/spec.pdf",
      "mdbase.yaml",
      "projects/2026/tasks/export.md",
      "welcome.md"
    ]);
    expect(decoder.decode(unzipped["mdbase.yaml"])).toBe(configYaml);
    expect(decoder.decode(unzipped["_types/task.md"])).toBe(taskType);
    expect(decoder.decode(unzipped["_contracts/example.json"])).toBe("{\"version\":1}\n");
    expect(decoder.decode(unzipped["welcome.md"])).toBe(noteDoc);
    expect(decoder.decode(unzipped["projects/2026/tasks/export.md"])).toBe(nestedTaskDoc);
    expect(Array.from(unzipped["assets/images/logo.png"])).toEqual(Array.from(pngBytes));
    expect(Array.from(unzipped["docs/nested/spec.pdf"])).toEqual(Array.from(pdfBytes));
    expect(Array.from(unzipped["attachments/empty.bin"])).toEqual([]);
    expect(Array.from(unzipped["archive/large-note.md"])).toEqual(Array.from(oversizedMarkdown));
  });

  it("produces a valid empty zip for an empty collection", () => {
    const bytes = buildCollectionZip(new Map());
    expect(unzipSync(bytes)).toEqual({});
  });

  it("refuses incomplete snapshots or inventories instead of silently exporting partial files", async () => {
    await expect(collectCollectionFiles(makeFakeClient({
      resources: [{ path: "mdbase.yaml", text: "spec_version: \"0.2.1\"\n" }],
      incompleteResourceInventory: true
    }))).rejects.toThrow(/incomplete/i);

    await expect(collectCollectionFiles(makeFakeClient({
      records: [{ id: "00000000-0000-7000-8000-000000000001", path: "a.md", document: "hi" }],
      incompleteQuery: true
    }))).rejects.toThrow(/initial sync/i);

    await expect(collectCollectionFiles(makeFakeClient({
      files: [{ id: "00000000-0000-7000-8000-000000000101", path: "a.bin", bytes: new Uint8Array([1]) }],
      incompleteFileInventory: true
    }))).rejects.toThrow(/incomplete/i);
  });

  it("always closes the client session when collection reading fails", async () => {
    const close = vi.fn();
    const failingClient = makeFakeClient({
      resources: [{ path: "mdbase.yaml", text: "spec_version: \"0.2.1\"\n" }],
      incompleteResourceInventory: true
    });
    await expect(exportCollectionAsZip({
      baseUrl: "https://connect.mdbase.dev",
      collectionId: "11111111-1111-4111-8111-111111111111",
      collectionName: "Broken",
      mode: "cloud_copy",
      openClient: async () => ({ client: failingClient, close })
    })).rejects.toThrow();
    expect(close).toHaveBeenCalledTimes(1);
  });
});

describe("file downloads across a dropped link", () => {
  const file = { id: "00000000-0000-7000-8000-000000000201", path: "Attachments/big.bin", bytes: new Uint8Array([7, 8, 9]) };

  function droppingClient(drops: number) {
    const client = makeFakeClient({ files: [file] });
    const original = client.files.downloadStream.bind(client.files);
    let calls = 0;
    const downloadStream: typeof client.files.downloadStream = (ref, o) => {
      calls += 1;
      if (calls > drops) return original(ref, o);
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new Uint8Array([7]));
          controller.error(mdbaseError("unavailable", "connection to the replica closed"));
        }
      });
      return Object.assign(stream, { file: Promise.resolve({} as FileView) });
    };
    return { client: { ...client, files: { ...client.files, downloadStream } }, calls: () => calls };
  }

  it("downloads a file again from the start after the link drops mid-stream", async () => {
    const { client, calls } = droppingClient(2);
    const files = await collectCollectionFiles(client);
    expect(calls()).toBe(3);
    expect([...files.get(file.path)!]).toEqual([7, 8, 9]);
  });

  it("names the file when its download keeps failing", async () => {
    const { client, calls } = droppingClient(Number.POSITIVE_INFINITY);
    await expect(collectCollectionFiles(client)).rejects.toThrow("Could not read Attachments/big.bin: connection to the replica closed");
    expect(calls()).toBe(3);
  });
});

describe("portal export grant handshake and cleanup", () => {
  const collectionId = "22222222-2222-4222-8222-222222222222";
  const applicationId = "33333333-3333-4333-8333-333333333333";
  const grantId = "44444444-4444-4444-8444-444444444444";
  const manifestDigest = "a".repeat(64);

  it("surfaces unavailable Private collections and always revokes the ephemeral grant", async () => {
    const calls: Array<{ method: string; path: string; body?: string }> = [];
    let state = "";
    const fetcher = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      const method = init?.method ?? "GET";
      const bodyText = typeof init?.body === "string"
        ? init.body
        : init?.body instanceof URLSearchParams
          ? init.body.toString()
          : undefined;
      calls.push({ method, path: url.pathname, body: bodyText });
      if (url.pathname === "/v1/apps/register") {
        return Response.json({ application: { id: applicationId, manifest_digest: manifestDigest } });
      }
      if (url.pathname === "/oauth/authorization_request") {
        const params = new URLSearchParams(bodyText);
        state = params.get("state") ?? "";
        const auth = JSON.parse(params.get("application_authorization") ?? "{}");
        return Response.json({
          authorization_id: auth.binding.authorization_id,
          authorization_uri: `https://connect.mdbase.dev/oauth/authorize?request_id=${auth.binding.authorization_id}`,
          expires_in: 600
        });
      }
      if (url.pathname === "/oauth/authorize") {
        return new Response(null, { status: 302, headers: { location: "/authorize/ok" } });
      }
      if (url.pathname.endsWith("/approve")) {
        return Response.json({ ok: true });
      }
      if (url.pathname.endsWith("/status")) {
        return Response.json({
          status: "approved",
          redirect_uri: `https://connect.mdbase.dev/export-callback?code=auth-code&state=${encodeURIComponent(state)}`
        });
      }
      if (url.pathname === "/oauth/token") {
        return Response.json({ access_token: "tok-1", grant_id: grantId, collection_id: collectionId });
      }
      if (url.pathname === `/v1/next/collections/${collectionId}/route`) {
        return Response.json({
          collection: collectionId,
          grant: grantId,
          targets: [],
          availability: { state: "unavailable", reason: "device_offline" }
        });
      }
      if (url.pathname === `/v1/grants/${grantId}` && method === "DELETE") {
        return Response.json({ ok: true, revocation_status: "revoked" });
      }
      return new Response("not found", { status: 404 });
    });

    const err = await exportCollectionAsZip({
      baseUrl: "https://connect.mdbase.dev",
      collectionId,
      collectionName: "Private Vault",
      mode: "private",
      fetch: fetcher as unknown as typeof fetch
    }).catch((e) => e);

    expect(err).toBeInstanceOf(CollectionExportUnavailableError);
    expect((err as CollectionExportUnavailableError).reason).toBe("device_offline");
    expect(calls.some((call) => call.method === "DELETE" && call.path === `/v1/grants/${grantId}`)).toBe(true);
    const approveCall = calls.find((call) => call.path.endsWith("/approve"));
    expect(JSON.parse(approveCall!.body!)).toMatchObject({
      collection_id: collectionId,
      file_actions: ["list", "read"]
    });
  });

  function hostedControlPlane() {
    const calls: Array<{ method: string; path: string }> = [];
    let state = "";
    let grants = 0;
    const fetcher = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      const method = init?.method ?? "GET";
      const bodyText = init?.body instanceof URLSearchParams ? init.body.toString() : undefined;
      calls.push({ method, path: url.pathname });
      if (url.pathname === "/v1/apps/register") {
        return Response.json({ application: { id: applicationId, manifest_digest: manifestDigest } });
      }
      if (url.pathname === "/oauth/authorization_request") {
        const params = new URLSearchParams(bodyText);
        state = params.get("state") ?? "";
        const auth = JSON.parse(params.get("application_authorization") ?? "{}");
        return Response.json({ authorization_id: auth.binding.authorization_id, expires_in: 600 });
      }
      if (url.pathname === "/oauth/authorize") return new Response(null, { status: 302, headers: { location: "/authorize/ok" } });
      if (url.pathname.endsWith("/approve")) return Response.json({ ok: true });
      if (url.pathname.endsWith("/status")) {
        return Response.json({ status: "approved", redirect_uri: `https://connect.mdbase.dev/export-callback?code=c&state=${encodeURIComponent(state)}` });
      }
      if (url.pathname === "/oauth/token") {
        grants += 1;
        return Response.json({ access_token: `tok-${grants}`, grant_id: `${grantId.slice(0, -1)}${grants}` });
      }
      if (url.pathname === `/v1/next/collections/${collectionId}/route`) {
        return Response.json({
          collection: collectionId,
          grant: `${grantId.slice(0, -1)}${grants}`,
          targets: [{ kind: "hosted", device: "55555555-5555-4555-8555-555555555555", noise_pk: "ab".repeat(32), url: "wss://hosted.test/v1/hosted/app", online: false }],
          availability: { state: "available" }
        });
      }
      if (url.pathname.startsWith("/v1/grants/") && method === "DELETE") return Response.json({ ok: true });
      return new Response("not found", { status: 404 });
    });
    return { fetcher, calls };
  }

  const handshakeClosed = () => mdbaseError("unavailable", "connection closed during the handshake");

  it("waits on the same grant until the hosted replica admits it, on every export of a Cloud copy", async () => {
    const { fetcher, calls } = hostedControlPlane();
    const sessions: Array<{ close: ReturnType<typeof vi.fn> }> = [];
    vi.mocked(connect).mockImplementation(async () => {
      // The replica refuses each export's first hello: it has not read the new grant yet.
      if (vi.mocked(connect).mock.calls.length % 2 === 1) throw handshakeClosed();
      const session = Object.assign(makeFakeClient({ resources: [{ path: "mdbase.yaml", text: "spec_version: \"0.2.1\"\n" }] }), { close: vi.fn() });
      sessions.push(session);
      return session as never;
    });

    for (const attempt of [1, 2]) {
      const result = await exportCollectionAsZip({
        baseUrl: "https://connect.mdbase.dev",
        collectionId,
        collectionName: "Cloud notes",
        mode: "cloud_copy",
        fetch: fetcher as unknown as typeof fetch
      });
      expect(result.fileCount).toBe(1);
      expect(calls.filter((call) => call.path === "/oauth/token")).toHaveLength(attempt);
      expect(calls.filter((call) => call.method === "DELETE")).toHaveLength(attempt);
    }
    expect(vi.mocked(connect)).toHaveBeenCalledTimes(4);
    expect(vi.mocked(connect).mock.calls.every(([options]) => options.reconnect !== false)).toBe(true);
    expect(sessions.every((session) => session.close.mock.calls.length === 1)).toBe(true);
  });

  it("gives up and revokes the grant when the hosted replica never admits it", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      const { fetcher, calls } = hostedControlPlane();
      vi.mocked(connect).mockImplementation(async () => { throw handshakeClosed(); });
      let settled = false;
      const outcome = exportCollectionAsZip({
        baseUrl: "https://connect.mdbase.dev",
        collectionId,
        collectionName: "Cloud notes",
        mode: "cloud_copy",
        fetch: fetcher as unknown as typeof fetch
      }).then(() => null, (error: unknown) => error).finally(() => { settled = true; });
      // Key generation is real async work; the retry loop after it runs on fake time.
      await vi.waitFor(() => expect(vi.mocked(connect)).toHaveBeenCalled(), { timeout: 10_000 });
      for (let tick = 0; !settled && tick < 100; tick += 1) await vi.advanceTimersByTimeAsync(1_000);
      expect(settled).toBe(true);
      const error = await outcome;
      expect(error).toMatchObject({ code: "unavailable", message: "connection closed during the handshake" });
      expect(vi.mocked(connect).mock.calls.length).toBeGreaterThan(20);
      expect(calls.filter((call) => call.path === "/oauth/token")).toHaveLength(1);
      expect(calls.filter((call) => call.method === "DELETE")).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("inspects the live local connector offer and reports paused local collections", async () => {
    const fetcher = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      const bodyText = init?.body instanceof URLSearchParams ? init.body.toString() : undefined;
      if (url.pathname === "/v1/apps/register") {
        return Response.json({ application: { id: applicationId, manifest_digest: manifestDigest } });
      }
      if (url.pathname === "/oauth/authorization_request") {
        const params = new URLSearchParams(bodyText);
        const auth = JSON.parse(params.get("application_authorization") ?? "{}");
        return Response.json({
          authorization_id: auth.binding.authorization_id,
          authorization_uri: `https://connect.mdbase.dev/oauth/authorize?request_id=${auth.binding.authorization_id}`,
          expires_in: 600
        });
      }
      if (url.pathname === "/oauth/authorize") {
        return new Response(null, { status: 302, headers: { location: "/authorize/ok" } });
      }
      if (url.pathname.startsWith("/v1/authorization-requests/")) {
        return Response.json({
          collections: [],
          unavailable_connectors: [{ connector_id: "c1", connector_name: "Laptop", reason: "paused" }]
        });
      }
      return new Response("not found", { status: 404 });
    });

    const err = await exportCollectionAsZip({
      baseUrl: "https://connect.mdbase.dev",
      collectionId,
      collectionName: "Local Notes",
      mode: "local",
      fetch: fetcher as unknown as typeof fetch
    }).catch((e) => e);

    expect(err).toBeInstanceOf(CollectionExportUnavailableError);
    expect((err as CollectionExportUnavailableError).reason).toBe("connector_paused");
  });

  it("detects expired portal sessions when claiming export authorization", async () => {
    const fetcher = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      const bodyText = init?.body instanceof URLSearchParams ? init.body.toString() : undefined;
      if (url.pathname === "/v1/apps/register") {
        return Response.json({ application: { id: applicationId, manifest_digest: manifestDigest } });
      }
      if (url.pathname === "/oauth/authorization_request") {
        const params = new URLSearchParams(bodyText);
        const auth = JSON.parse(params.get("application_authorization") ?? "{}");
        return Response.json({
          authorization_id: auth.binding.authorization_id,
          authorization_uri: `https://connect.mdbase.dev/oauth/authorize?request_id=${auth.binding.authorization_id}`,
          expires_in: 600
        });
      }
      if (url.pathname === "/oauth/authorize") {
        return new Response(null, { status: 302, headers: { location: "/login?return_to=..." } });
      }
      return new Response("not found", { status: 404 });
    });

    await expect(exportCollectionAsZip({
      baseUrl: "https://connect.mdbase.dev",
      collectionId,
      collectionName: "Notes",
      mode: "cloud_copy",
      fetch: fetcher as unknown as typeof fetch
    })).rejects.toBeInstanceOf(CollectionExportUnauthenticatedError);
  });
});

describe("triggerZipDownload", () => {
  it("downloads an application/zip Blob and revokes the object URL", () => {
    vi.useFakeTimers();
    const createObjectURL = vi.fn((_obj: Blob | MediaSource) => "blob:export-test");
    const revokeObjectURL = vi.fn();
    vi.stubGlobal("URL", Object.assign(URL, { createObjectURL, revokeObjectURL }));
    const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => undefined);

    triggerZipDownload(new Uint8Array([0x50, 0x4b, 0x05, 0x06]), "Notes.zip");

    expect(createObjectURL).toHaveBeenCalledTimes(1);
    const blob = createObjectURL.mock.calls[0]?.[0] as Blob;
    expect(blob).toBeInstanceOf(Blob);
    expect(blob.type).toBe("application/zip");
    expect(click).toHaveBeenCalledTimes(1);
    expect(revokeObjectURL).not.toHaveBeenCalled();

    vi.advanceTimersByTime(10_000);
    expect(revokeObjectURL).toHaveBeenCalledWith("blob:export-test");
    vi.useRealTimers();
  });
});
