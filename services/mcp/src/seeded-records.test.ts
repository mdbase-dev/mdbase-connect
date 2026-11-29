import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { keyPairFromSecret, mdbaseError, type MdbaseClient } from "@mdbase-dev/sdk/thin-client";
import { expect, it, vi } from "vitest";
import type { ConnectGateway } from "./connect.js";
import { createMcpServer } from "./mcp.js";
import { NextGateway, type NextConnection } from "./next-gateway.js";
import type { OAuthService } from "./oauth.js";

const connectionId = "01911111-1111-7111-8111-111111111111";
const grantId = "4c18af2e-b04a-4b77-b83e-493c3695962e";
const connection: NextConnection = {
  id: connectionId, upstream_url: "https://connect.example", collection_id: "notes",
  display_name: "Notes", operations: ["create", "update", "delete", "rename", "query"],
  key_handle: "key", native: { collection: "notes", authorizationGrant: grantId }
};

type ModelRecord = { path: string; body: string; rank: number; revision: string };

function view({ path, body, rank, revision }: ModelRecord) {
  return { id: revision, path, body, revision, types: ["note"], frontmatter: { rank } };
}

function confirmed(record?: ModelRecord) {
  return { records: [], confirmed: Promise.resolve({ state: "confirmed", records: record ? [view(record)] : [] }) };
}

async function fixture() {
  const sdk = {
    close: vi.fn(), find: vi.fn(), create: vi.fn(), update: vi.fn(),
    rename: vi.fn(), delete: vi.fn(), receipt: vi.fn(), query: vi.fn()
  };
  const next = new NextGateway({
    keyStore: {} as ConstructorParameters<typeof NextGateway>[0]["keyStore"],
    noise: { get: async () => keyPairFromSecret(new Uint8Array(32).fill(7)) } as unknown as ConstructorParameters<typeof NextGateway>[0]["noise"],
    version: "test",
    fetch: async () => Response.json({ collection: "notes", grant: grantId, targets: [{ kind: "desktop" }] }),
    open: async () => sdk as unknown as MdbaseClient
  });
  const operation = vi.fn<(...args: Parameters<ConnectGateway["operation"]>) => Promise<unknown>>(async (_tenant, _id, op, input, options) =>
    next.run(connection, "access", op, input as Record<string, unknown>, options?.requestId ?? "read", options?.signal)
  );
  const server = createMcpServer(
    { clientId: "seeded", connectionSetId: "tenant", scopes: ["mdbase:read", "mdbase:write"] },
    { operation } as unknown as ConnectGateway,
    {} as OAuthService,
    { html: "", origin: "https://mcp.example" }
  );
  const client = new Client({ name: "seeded", version: "0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

  return {
    sdk, operation,
    async call(name: string, args: Record<string, unknown>, expected: unknown, label: string, isError = false) {
      const result = await client.callTool({ name, arguments: { connection_id: connectionId, ...args } });
      expect(Boolean(result.isError), label).toBe(isError);
      if (expected === undefined) {
        expect(result.structuredContent, label).toBeUndefined();
      } else if (name === "query_records" && !isError) {
        expect(result.structuredContent, label).toEqual(expected);
      } else {
        expect(result.structuredContent, label).toMatchObject(expected as object);
      }
      expect(result.content, label).toEqual([{ type: "text", text: expect.any(String) }]);
      const [text] = result.content as [{ text: string }];
      if (expected === undefined) expect(text.text, label).toMatch(/invalid|validation/i);
      else expect(JSON.parse(text.text), label).toEqual(result.structuredContent);
    },
    async close() { next.close(); await client.close(); }
  };
}

function generator(seed: number) {
  let state = seed;
  return (bound: number) => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return Math.floor(state / 0x100000000 * bound);
  };
}

it.each([0x2a, 0xc0ffee, 0x5eed])("preserves MCP record and query contracts through seeded history %i", async (seed) => {
  const draw = generator(seed);
  const { sdk, call, close } = await fixture();
  const model = new Map<string, ModelRecord>();
  const pathAt = (index: number) => `notes/${index}.md`;
  const writeMethods = [sdk.create, sdk.update, sdk.rename, sdk.delete];
  try {
    for (let step = 0; step < 48; step++) {
      // Start with two coexisting records, then edit, rename and delete one.
      const kind = [0, 0, 1, 2, 3][step] ?? draw(4);
      const path = pathAt([0, 1, 0, 0, 2][step] ?? draw(6));
      const target = pathAt(step === 3 ? 2 : draw(6));
      const current = model.get(path);
      const requestId = `01911111-1111-7111-8111-${String(step).padStart(12, "0")}`;
      const label = `seed=${seed} step=${step} kind=${kind} path=${path} target=${target}`;
      const stale = kind !== 0 && step >= 5 && draw(4) === 0;
      const ifRevision = stale ? "stale" : current?.revision;
      const record = { path: kind === 2 ? target : path, body: kind === 2 ? current?.body ?? "" : `body ${step}`,
        rank: kind === 2 ? current?.rank ?? 0 : draw(4), revision: `revision-${step}` };
      const args = [
        { path, frontmatter: { rank: record.rank }, body: record.body },
        { path, patch: { rank: record.rank }, body: record.body, if_revision: ifRevision },
        { from: path, to: target, update_refs: false, if_revision: ifRevision },
        { path, if_revision: ifRevision }
      ][kind];
      const collision = kind === 0 ? !!current : kind === 2 && model.has(target);
      const error = kind !== 0 && !current ? "record_not_found"
        : collision || stale ? "conflict" : undefined;

      sdk.find.mockReset().mockResolvedValue(current ? view(current) : null);
      sdk.receipt.mockReset().mockRejectedValue(mdbaseError("not_found", "No receipt"));
      for (const method of writeMethods) method.mockReset();
      const method = writeMethods[kind];
      if (error) method.mockRejectedValue(mdbaseError("conflict", "Replica internal conflict message"));
      else method.mockResolvedValue(confirmed(kind === 3 ? undefined : record));

      const outcome = kind === 3 ? { path, deleted: true }
        : { path: record.path, revision: record.revision, body: record.body, frontmatter: { rank: record.rank },
            ...(kind === 2 ? { from: path, to: target } : {}) };
      await call(["create_record", "update_record", "rename_record", "delete_record"][kind],
        { ...args, mutation_id: requestId }, error ? { error: { code: error, request_id: requestId } }
          : { mutation_receipt: { request_id: requestId }, outcome }, label, Boolean(error));

      if (kind !== 0) expect(sdk.find, label).toHaveBeenCalledExactlyOnceWith({ path }, expect.any(Object));
      const write = expect.objectContaining({ mutationId: requestId, wait: "confirmed" });
      const revision = ifRevision === undefined ? {} : { ifRevision };
      if (error === "record_not_found") expect(method, label).not.toHaveBeenCalled();
      else if (kind === 0) expect(method, label).toHaveBeenCalledExactlyOnceWith(
        { id: expect.any(String), path, frontmatter: { rank: record.rank }, body: record.body }, write);
      else if (kind === 1) expect(method, label).toHaveBeenCalledExactlyOnceWith(
        view(current!), { patch: { rank: record.rank }, body: record.body, ...revision }, write);
      else if (kind === 2) expect(method, label).toHaveBeenCalledExactlyOnceWith(
        view(current!), target, expect.objectContaining({ mutationId: requestId, wait: "confirmed", updateRefs: false, ...revision }));
      else expect(method, label).toHaveBeenCalledExactlyOnceWith(
        view(current!), expect.objectContaining({ mutationId: requestId, wait: "confirmed", ...revision }));

      if (!error) {
        if (kind === 2 || kind === 3) model.delete(path);
        if (kind !== 3) model.set(record.path, record);
      }

      const minimum = step < 2 ? 0 : draw(5);
      const direction = draw(2) === 0 ? "asc" : "desc";
      const order_by = [{ field: "rank", direction }, { field: "file.path", direction: "asc" }];
      const query = { types: ["note"], where: `rank >= ${minimum}`, order_by, select: ["rank"], limit: step < 2 ? 1 : draw(3) + 1 };
      const sorted = [...model.values()].filter(({ rank }) => rank >= minimum).sort(
        (a, b) => (direction === "asc" ? a.rank - b.rank : b.rank - a.rank) || a.path.localeCompare(b.path)
      );
      let cursor: string | undefined;
      for (let offset = 0; ; offset += query.limit) {
        const page = sorted.slice(offset, offset + query.limit);
        const nextCursor = offset + query.limit < sorted.length ? `opaque:${step}:${offset + query.limit}` : undefined;
        const continuation = cursor === undefined ? {} : { cursor };
        sdk.query.mockReset().mockResolvedValueOnce({
          records: page.map((entry) => ({ ...view(entry), values: { rank: entry.rank } })),
          complete: true, cursor: nextCursor, totalCount: sorted.length
        });
        await call("query_records", { ...query, ...continuation, pagination: "cursor", output: "metadata" }, {
          output: "metadata",
          results: page.map(({ path, revision, rank }) => ({ path, revision, types: ["note"], values: { rank } })),
          meta: { total_count: sorted.length, has_more: nextCursor !== undefined, ...(nextCursor ? { cursor: nextCursor } : {}) }
        }, `${label} page=${offset}`);
        expect(sdk.query, label).toHaveBeenCalledExactlyOnceWith(
          { ...query, ...continuation }, expect.objectContaining({ include: { effective: false, body: false } })
        );
        if (!nextCursor) break;
        cursor = nextCursor;
      }
    }
  } finally { await close(); }
});

it("distinguishes rejected MCP arguments from an authority cursor error", async () => {
  const { sdk, operation, call, close } = await fixture();
  try {
    // SDK validation errors are returned as MCP error results without structured content.
    for (const [name, args] of [
      ["query_records", { limit: 0 }], ["query_records", { limit: 1001 }],
      ["query_records", { where: 42 }], ["query_records", { cursor: "" }],
      ["create_record", { mutation_id: "not a UUID" }], ["update_record", { path: "notes/a.md" }],
      ["rename_record", { from: "notes/a.md", to: "" }], ["delete_record", { path: "" }]
    ] as const) {
      await call(name, args, undefined, name, true);
    }
    expect(operation).not.toHaveBeenCalled();

    await call("query_records", { output: "metadata", include_body: true },
      { error: { code: "invalid_request" } }, "incompatible query options", true);
    expect(sdk.query).not.toHaveBeenCalled();

    sdk.query.mockRejectedValueOnce(mdbaseError("invalid_request", "Replica internal cursor message", { reason: "cursor_stale" }));
    await call("query_records", { cursor: "opaque:stale" }, {
      error: { code: "cursor_stale", message: "The query cursor is no longer usable. Run the query again without the cursor." }
    }, "stale cursor", true);
    expect(sdk.query).toHaveBeenCalledOnce();
  } finally { await close(); }
});
