/**
 * The SDK against the real `runtime.wasm` (built by `cargo xtask wasm`).
 * Missing or incompatible artifacts fail: the SDK CI job builds it before tests.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { connect, Float64, inProcessConnector } from "../src/thin-client.js";
import { WasmRuntime } from "../src/runtime/wasm.js";
import { uuidv7 } from "../src/values.js";

const path = process.env.MDBN_RUNTIME_WASM ?? join(import.meta.dirname, "../../../target/wasm/runtime.wasm");
const KNOWN = new Set(["host_now_ms", "host_random", "host_local_date", "host_default_zone"]);
let mod: WebAssembly.Module;
try {mod = new WebAssembly.Module(readFileSync(path));}
catch {throw new Error(`runtime.wasm is missing or invalid at ${path}; build it with cargo xtask wasm before running SDK integration tests.`);}
if (!WebAssembly.Module.exports(mod).some(e => e.name === "rt_info") ||
    !WebAssembly.Module.imports(mod).every(i => i.module === "env" && i.kind === "function" && KNOWN.has(i.name)) ||
    WebAssembly.Module.exports(mod).some(e => e.name === "rt_host_take")) {
  throw new Error(`runtime.wasm has an incompatible client ABI at ${path}; build the default runtime with cargo xtask wasm.`);
}

describe("runtime.wasm", () => {
  it("returns effective collection settings after edits to mdbase.yaml", async () => {
    const rt = await WasmRuntime.instantiate(readFileSync(path));
    rt.open({collection: uuidv7(), replicaId: uuidv7(), deviceId: uuidv7(), mode: "local_only", signSecretKey: crypto.getRandomValues(new Uint8Array(32)), kemSecretKey: crypto.getRandomValues(new Uint8Array(32))});
    const client = await connect({app: {name: "catalog-settings", version: "1"}, connector: inProcessConnector(rt), reconnect: false});
    const config = (timezone: string) => `spec_version: '0.3.0'
x-private: internal
settings:
  timezone: ${timezone}
  types_folder: Types
  contracts_folder: Contracts
  record_extensions: [.md, .markdown]
  validation: warn
  explicit_type_keys: [kind]
  id_field: uid
  exclude: ['drafts/**']
  x-private: internal
`;
    try {
      expect((await client.describe()).settings).toMatchObject({timezone: null});
      for (const timezone of ["Australia/Melbourne", "Asia/Tokyo"]) {
        const write = await client.resources.put("mdbase.yaml", config(timezone));
        await write.confirmed;
        expect((await client.describe()).settings).toEqual({
          timezone, types_folder: "Types", contracts_folder: "Contracts", record_extensions: ["md", "markdown"],
          validation: "warn", explicit_type_keys: ["kind"], id_field: "uid", exclude: ["drafts/**"],
        });
      }
    } finally {
      client.close();
      rt.dispose();
    }
  });

  it("preserves frontmatter when adding a body after a closing delimiter at EOF", async () => {
    const rt = await WasmRuntime.instantiate(readFileSync(path));
    rt.open({collection: uuidv7(), replicaId: uuidv7(), deviceId: uuidv7(), mode: "local_only", signSecretKey: crypto.getRandomValues(new Uint8Array(32)), kemSecretKey: crypto.getRandomValues(new Uint8Array(32))});
    const c = await connect({app: {name: "body-update", version: "1"}, connector: inProcessConnector(rt), reconnect: false});
    try {
      const document = "---\ntitle: peer\n---";
      const created = await c.create({path: "note.md", document});
      await created.confirmed;
      const include = {body: true, document: true};
      const before = await c.get(created.recordId, {include});
      await (await c.update(before, {body: "Mine\n"})).confirmed;
      expect(await c.get(created.recordId, {include})).toMatchObject({
        document: document + "\nMine\n", frontmatter: {title: "peer"}, body: "Mine\n",
      });
    } finally {c.close(); rt.dispose();}
  });

  it("keeps a frontmatter-shaped body intact after a confirmed update", async () => {
    const rt = await WasmRuntime.instantiate(readFileSync(path));
    rt.open({collection: uuidv7(), replicaId: uuidv7(), deviceId: uuidv7(), mode: "local_only", signSecretKey: crypto.getRandomValues(new Uint8Array(32)), kemSecretKey: crypto.getRandomValues(new Uint8Array(32))});
    const client = await connect({app: {name: "body-round-trip", version: "1"}, connector: inProcessConnector(rt), reconnect: false});
    try {
      const created = await client.create({path: "note.md", body: "Original\n"});
      const include = {body: true, document: true};
      const before = await client.get(created.records[0]!.id, {include});
      expect(before.document).toBe("Original\n");
      const body = "---\ntitle: this is my body\n---\nlater\n";
      const write = await client.update(before, {body});
      await write.confirmed;
      const after = await client.get(before.id, {include});
      expect(after.document).toBe(`---\n---\n${body}`);
      expect(after.frontmatter).toEqual({});
      expect(after.body).toBe(body);
    } finally {client.close(); rt.dispose();}
  });

  it("refuses a guarded update of a deleted ID but still restores it for an ordinary update", async () => {
    const rt = await WasmRuntime.instantiate(readFileSync(path));
    rt.open({collection: uuidv7(), replicaId: uuidv7(), deviceId: uuidv7(), mode: "local_only", signSecretKey: crypto.getRandomValues(new Uint8Array(32)), kemSecretKey: crypto.getRandomValues(new Uint8Array(32))});
    const client = await connect({app: {name: "guarded-update", version: "1"}, connector: inProcessConnector(rt), reconnect: false});
    try {
      const created = await client.create({path: "entry.md", body: "original"});
      const seen = await client.get(created.records[0]!.id, {include: {body: true}});
      await client.delete(seen);
      const changes = {body: "edited", ifRevision: seen.revision};
      const refused = await client.update(seen, {...changes, requireLive: true}, {conflictMode: "reject"});
      await expect(refused.confirmed).rejects.toMatchObject({code: "not_found", reason: "deleted"});
      expect(await client.find(seen.id)).toBeNull();
      await client.update(seen, changes, {conflictMode: "reject"});
      expect((await client.get(seen.id, {include: {body: true}})).body).toBe("edited");
    } finally {client.close(); rt.dispose();}
  });
  it("carries no account-key or log proof signer: those exist only in the app runtime", () => {
    const names = WebAssembly.Module.exports(mod).map(e => e.name);
    expect(names.filter(n => n.startsWith("rt_app_"))).toEqual([]);
    expect(names).not.toContain("rt_app_account_key_fetch_sign");
  });
  it("creates and moves path-stored values through the real SDK and WASM planner", async () => {
    const rt = await WasmRuntime.instantiate(readFileSync(path));
    rt.open({collection: uuidv7(), replicaId: uuidv7(), deviceId: uuidv7(), mode: "local_only", signSecretKey: crypto.getRandomValues(new Uint8Array(32)), kemSecretKey: crypto.getRandomValues(new Uint8Array(32))});
    const c = await connect({app: {name: "path-fields", version: "1"}, connector: inProcessConnector(rt), reconnect: false});
    try {
      await c.resources.put("_types/task.md", `---
kind: mdbase.type
name: task
schema:
  dialect: json-schema-2020-12
  value:
    type: object
    required: [title]
    properties:
      title: {type: string}
collection:
  path:
    pattern: 'tasks/{title}.md'
    fields: [title]
---
`);
      const created = await c.create({type: "task", frontmatter: {title: "Old?"}});
      expect(created.records).toHaveLength(1);
      const seen = await c.get(created.records[0]!.id, {include: {document: true}});
      expect(seen.path).toBe("tasks/Old.md");
      expect(seen.frontmatter.title).toBe("Old");
      expect(seen.document).not.toContain("title:");
      const updated = await c.update(seen, {patch: {title: "New"}, updateRefs: false});
      expect(updated.records[0]!.path).toBe("tasks/New.md");
      const after = await c.get(seen.id, {include: {document: true}});
      expect(after.frontmatter.title).toBe("New");
      expect(after.document).not.toContain("title:");
    } finally {c.close(); rt.dispose();}
  });

  it("accepts a write based on the plain reading of exact stored values", async () => {
    const rt = await WasmRuntime.instantiate(readFileSync(path));
    rt.open({collection: uuidv7(), replicaId: uuidv7(), deviceId: uuidv7(), mode: "local_only", signSecretKey: crypto.getRandomValues(new Uint8Array(32)), kemSecretKey: crypto.getRandomValues(new Uint8Array(32))});
    const c = await connect({app: {name: "plain-base", version: "1"}, connector: inProcessConnector(rt), reconnect: false});
    try {
      const created = await c.create({path: "notes/a.md", frontmatter: {rating: new Float64(1), nested: {z: new Float64(2), a: [new Float64(3)]}, keep: new Float64(4)}});
      const seen = await c.get(created.records[0]!.id, {include: {document: true}});
      // The store holds floats; the app reads numbers and writes from that reading.
      expect(seen.document).toContain("rating: 1.0");
      expect(seen.frontmatter).toEqual({rating: 1, nested: {z: 2, a: [3]}, keep: 4});
      const op = c.updateOp(seen, {patch: {rating: 2}, unset: ["nested"]});
      expect(op.base).toEqual([{key: "rating", observed: 1}, {key: "nested", observed: new Map<string, unknown>([["z", 2], ["a", [3]]])}]);
      const write = await c.update(seen, {patch: {rating: 2}, unset: ["nested"]});
      expect(write.receipt.problem).toBeUndefined();
      expect(write.receipt.conflicts ?? []).toEqual([]);
      const after = await c.get(seen.id, {include: {document: true}});
      expect(after.frontmatter).toEqual({rating: 2, keep: 4});
      // The field nobody wrote keeps its exact form.
      expect(after.document).toContain("keep: 4.0");
      // The base is really compared: the same write from the stale reading loses.
      const stale = await c.update(seen, {patch: {rating: 5}});
      expect(stale.receipt.conflicts).toEqual([{kind: "field", id: seen.id, field: "rating", base: {form: "value", value: 1}, kept: {form: "value", value: 2}, lost: {form: "value", value: 5}}]);
      expect((await c.get(seen.id)).frontmatter.rating).toBe(2);
    } finally {c.close(); rt.dispose();}
  });

  it("reports info for the shared-runtime registry", async () => {
    const rt = await WasmRuntime.instantiate(readFileSync(path));
    const info = rt.info();
    expect(info.abiMajor).toBe(1);
    expect(info.serves).toContainEqual({ major: 1, minor: 0 });
    expect(info.sem.major).toBeGreaterThanOrEqual(1);
  });

  it("serves version-one canonical contract inspection through the actual WASM frame path", async () => {
    const rt = await WasmRuntime.instantiate(readFileSync(path));
    rt.open({ collection: uuidv7(), replicaId: uuidv7(), deviceId: uuidv7(), mode: "local_only", signSecretKey: crypto.getRandomValues(new Uint8Array(32)), kemSecretKey: crypto.getRandomValues(new Uint8Array(32)) });
    const c = await connect({ app: { name: "contract-reader", version: "1" }, connector: inProcessConnector(rt), reconnect: false });
    const contract = { id: "mdbase.person", version: "2.0.0" };
    try {
      await expect(c.queryContract(contract)).rejects.toMatchObject({ code: "not_found", reason: "data_contract_not_found" });
      await c.resources.put("_contracts/person.md", "---\nkind: mdbase.contract\ncontract_type: record\nid: mdbase.person\nversion: 2.0.0\nrecord_schema:\n  dialect: json-schema-2020-12\n  value:\n    type: object\n    properties:\n      name: {type: string}\n---\n");
      await c.resources.put("_types/contact.md", "---\nkind: mdbase.type\nname: aliasContact\nschema:\n  dialect: json-schema-2020-12\n  value:\n    type: object\n    properties:\n      full_name: {type: string}\nimplements:\n  - contract: mdbase.person\n    version: 2.0.0\n    fields: {'/name': '/full_name'}\n---\n");
      const write = await c.create({ path: "people/a.md", type: "aliasContact", frontmatter: { full_name: "Projected", name: "Not the mapped name" } });
      const result = await c.queryContract(contract);
      expect(result.version).toBe(1); expect(result.page.complete).toBe(true);
      expect(result.records).toHaveLength(1); expect(result.records[0]!.id).toBe(write.records[0]!.id);
      expect(result.records[0]!.implementations[0]).toMatchObject({ typeName: "aliasContact", issues: [] });
      expect(result.records[0]!.implementations[0]!.fields.name).toBe("Projected");
      const terminal = await c.queryContract(contract, { pageSize: 1 });
      expect(terminal.records).toEqual(result.records);
      expect(terminal.page.hasMore).toBe(false);
      expect(terminal.page.cursor).toBeUndefined();
      await c.create({ path: "people/b.md", type: "aliasContact", frontmatter: { full_name: "Second" } });
      await expect(c.queryContract(contract, { pageSize: 1 })).rejects.toMatchObject({ code: "upgrade_required", reason: "contract_query_cursor_required" });
      const exact = await c.queryContract(contract, { pageSize: 2 });
      expect(exact.records).toHaveLength(2);
      expect(exact.page.hasMore).toBe(false);
      const ordered = await c.queryContract(contract, { pageSize: 2, orderBy: [{ field: "name", direction: "desc" }] });
      expect(ordered.records.map(r => r.implementations[0]!.fields.name)).toEqual(["Second", "Projected"]);
    } finally { c.close(); rt.dispose(); }
  });

  it("opens a replica and answers hello through the frame layer", async () => {
    const rt = await WasmRuntime.instantiate(readFileSync(path));
    rt.open({
      collection: uuidv7(),
      replicaId: uuidv7(),
      deviceId: uuidv7(),
      mode: "local_only",
      signSecretKey: crypto.getRandomValues(new Uint8Array(32)),
      kemSecretKey: crypto.getRandomValues(new Uint8Array(32)),
    });
    const c = await connect({ app: { name: "t", version: "0" }, connector: inProcessConnector(rt), reconnect: false });
    expect(c.hello.version.major).toBe(1);
    // A live query is served by the real replica through the frame layer.
    const live = c.live({});
    await live.ready;
    expect(live.stale).toBe(false);
    // Planning has shipped. Local-only acknowledges its local Store, not a log
    // acceptance/save guarantee. Refuse the old pending/not_implemented escape.
    const w = await c.create({ path: "a.md", body: "hi" });
    expect((await c.getStatus()).mode).toBe("local_only");
    expect(w.state).toBe("confirmed");
    expect((await w.confirmed).state).toBe("confirmed");
    expect(w.records).toHaveLength(1);
    const record = await c.get(w.records[0]!.id, { include: { body: true } });
    expect(record.path).toBe("a.md");
    expect(record.body).toBe("hi");
    c.close();
    rt.dispose();
  });
});
