import {readdirSync, readFileSync, statSync} from "node:fs";
import {join} from "node:path";
import {describe, expect, it} from "vitest";
import {requestClass} from "../src/request-deadline.js";
// @ts-expect-error untyped build script
import {framesAt, pinnedCommit, servedMethods} from "../scripts/runtime-methods.mjs";

const manifest = JSON.parse(readFileSync(new URL("../scripts/runtime-methods.json", import.meta.url), "utf8")) as {source: {commit: string}; methods: string[]};
const SRC = new URL("../src/", import.meta.url).pathname;

/** Replica methods the SDK requests that the pinned runtime does not serve.
 * Each entry is a known gap, not a silent fallback; fix it (or its caller) and
 * remove it here. Adding a new unserved request fails this test. */
const UNSERVED: Record<string, string> = {
  report_witnesses: "proposed; best effort, an unknown_method answer is ignored",
  describe_typing: "not in the native frame dispatch",
  account_key_setup: "not in the native frame dispatch",
  account_key_status: "not in the native frame dispatch",
  account_key_unlock: "not in the native frame dispatch",
  recovery_key_create: "not in the native frame dispatch",
  recovery_key_import: "not in the native frame dispatch",
  recovery_key_status: "not in the native frame dispatch",
};

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap(name => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return name === "testing" ? [] : sources(path);
    return path.endsWith(".ts") ? [path] : [];
  });
}

/** Literal method names sent to the replica through a client call or session
 * request; the CP authority and application worker are other servers. */
function requested(): Map<string, string> {
  const out = new Map<string, string>();
  for (const file of sources(SRC)) {
    const text = readFileSync(file, "utf8");
    for (const m of text.matchAll(/([\w.]+)\.(?:call|request)(?:<[^>]*>)?\(\s*"([a-z][a-z0-9_]*)"/g)) {
      if (/(authority|worker)$/.test(m[1]!)) continue;
      out.set(m[2]!, file.slice(SRC.length));
    }
  }
  return out;
}

describe("SDK ↔ pinned native runtime methods", () => {
  it("the method manifest belongs to the pinned native runtime", () => {
    expect(manifest.source.commit).toBe(pinnedCommit());
  });

  const frames = framesAt(manifest.source.commit) as string | null;
  it.skipIf(frames === null)("the manifest matches the pinned commit's frame dispatch", () => {
    expect(servedMethods(frames)).toEqual(manifest.methods);
  });

  it("assigns an explicit deadline class to every raw replica method", () => {
    // Session.open owns the initial handshake budget. This table covers calls
    // through the raw request path, including a caller sending hello there.
    const methods = {
      read: ["app_bases_execute_v1", "app_bases_list_views_v1", "app_bases_read_view_source_v1",
        "backlinks", "changes", "describe", "describe_typing", "get", "get_contract_v1", "get_file",
        "get_materialization", "get_resource", "get_status", "list_conflicts", "list_files",
        "list_holds", "list_pending", "list_resources", "query", "query_contract_v1", "read_file",
        "record_history", "record_version", "validate"],
      write: ["submit"],
      receipt: ["await", "receipt"],
      setup: ["app_collection_setup_v1"],
      control: ["abort_upload", "account_key_setup", "account_key_status", "account_key_unlock",
        "ack_chunks", "applied_prefix", "approve_device", "approve_grant", "cancel", "cancel_stream",
        "commit_upload", "evict_file", "fence_report", "fetch_file", "hello", "map_contract_write_v1",
        "new_type_file", "open_upload", "pending_devices", "pending_grants", "plan_type_pack_v1",
        "presence_join", "presence_leave", "presence_update", "recovery_key_create",
        "recovery_key_import", "recovery_key_status", "reject_device", "report_witnesses",
        "resolve_hold", "resolve_links", "room_join", "room_leave", "room_send",
        "set_materialization", "subscribe", "subscribe_conflicts", "subscribe_holds",
        "subscribe_presence", "subscribe_status", "unsubscribe", "unsubscribe_presence",
        "upload_chunk"],
    } satisfies Partial<Record<ReturnType<typeof requestClass>, string[]>>;
    const expected = new Set([...manifest.methods, ...requested().keys()]);
    expect(Object.values(methods).flat().sort()).toEqual([...expected].sort());
    for (const [kind, names] of Object.entries(methods)) {
      for (const name of names) expect(requestClass(name), name).toBe(kind);
    }
  });

  it("every replica request the SDK makes is served by the pinned runtime", () => {
    const served = new Set(manifest.methods);
    const missing = [...requested()].filter(([method]) => !served.has(method) && !(method in UNSERVED));
    expect(missing.map(([method, file]) => `${method} (${file})`)).toEqual([]);
    // A gap that was fixed, or is no longer requested, leaves the allowlist too.
    const stale = Object.keys(UNSERVED).filter(method => served.has(method) || !requested().has(method));
    expect(stale).toEqual([]);
  });
});
