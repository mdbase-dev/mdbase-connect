import "../../src/styles.css";
import "@mdbase-dev/ui/tokens.css";
import "@mdbase-dev/ui/controls.css";
import "@mdbase-dev/ui/screens.css";
import "@mdbase-dev/ui/toast.css";
import { useState } from "react";
import { createRoot } from "react-dom/client";
import { LocaleProvider } from "@mdbase-dev/i18n/react";
import { createMdbase, mdbaseError } from "@mdbase-dev/sdk";
import { MemoryReplica, createTestApp } from "@mdbase-dev/sdk/testing";
import { connect } from "@mdbase-dev/sdk/thin-client";
import { DirectEditor } from "../../direct/DirectEditor";
import { SdkEditorRoot } from "../../src/SdkEditorRoot";
import { editorLocaleRuntime } from "../../src/i18n/runtime";
import type { NoteVersion } from "../../src/model";
import { AppErrorBoundary } from "../../src/AppErrorBoundary";
import manifest from "../../public/.well-known/mdbase-app.json";

const params = new URLSearchParams(location.search);
const scenario = params.get("scenario");
const root = createRoot(document.getElementById("root")!);
const life = new AbortController();
const allow = async () => true;

function render(content: React.ReactNode) {
  root.render(<LocaleProvider runtime={editorLocaleRuntime}>{content}</LocaleProvider>);
}

async function reapprovalFixture() {
  // Exercise the mounted Editor boundary with the SDK's public test front door.
  // The fixture controls the Portal outcome and the order of tab snapshots.
  const channel = new BroadcastChannel("editor-reapproval-fixture");
  if (scenario === "reauth-portal") {
    render(<button onClick={() => channel.postMessage("approved")}>Approve access</button>);
    return;
  }
  const fixture = await createTestApp({ collections: [{ id: "55555555-5555-4555-8555-555555555555", name: "Shared notes",
    records: [{ path: "note.md", body: "Before re-approval" }] }] });
  Object.assign(window, { reapprovalFixture: fixture });
  const ready = fixture.mdbase.getSnapshot();
  if (ready.phase.kind !== "ready" || ready.signIn?.state !== "paired") throw new Error("Expected a paired open collection");
  const previous = ready.phase.connection;
  const replacement = { ...previous, generation: crypto.randomUUID(),
    scope: { ...previous.scope, installation: "replacement-installation" }, isCurrent: () => true };
  const reapproved = { ...ready, signIn: { ...ready.signIn, installationId: replacement.scope.installation } };
  let completeApproval!: () => void;
  const approval = new Promise<void>((resolve) => { completeApproval = resolve; });
  fixture.controls.setHandler("approve", () => {
    window.open("?scenario=reauth-portal", "reauth-portal");
    fixture.controls.publishSnapshot({ ...fixture.mdbase.getSnapshot(), status: "authorizing", problem: null });
    return approval;
  });
  fixture.controls.setHandler("assess", () => reapproved);
  channel.onmessage = ({ data }) => {
    if (data === "removed") {
      fixture.controls.publishSnapshot({ ...ready, status: "blocked", problem: "installation_scope_removed",
        selectedCollectionId: null, collections: [] });
    }
    if (data === "approved") {
      fixture.controls.setConnections([replacement]);
      fixture.controls.publishSnapshot(scenario === "reauth-follower" ? { ...reapproved, status: "blocked",
        problem: "application_readiness_unavailable",
        readiness: { ...reapproved.readiness, assessment: null } } : reapproved);
      completeApproval();
    }
  };
  render(<AppErrorBoundary><SdkEditorRoot sdk={fixture.mdbase} /></AppErrorBoundary>);
}

async function start() {
  if (scenario === "local-stack") {
    // Served only by the loopback CLI/Chromium runner, with its own build-time trust.
    const module = "/local-sdk/application/editor.js";
    const { sdk } = await import(/* @vite-ignore */ module);
    render(<SdkEditorRoot sdk={sdk} />);
    return;
  }
  if (scenario === "offline-replica" || scenario === "large-inventory") {
    // Keep the SDK test replica in the parent while the iframe reloads Editor.
    const fixture = await createTestApp({ collections: [{ name: "Offline notes",
      records: scenario === "large-inventory" ? Array.from({ length: 10_000 }, (_, index) => ({
        path: `note-${index}.md`, frontmatter: { title: `Note ${index}` }
      })) : [{ path: "note.md", body: "Base text" }] }] });
    const openOfflineClient = async () => {
      const records = await fixture.replica().client();
      const current = fixture.mdbase.connection(records.collection)!;
      fixture.controls.setConnections([{ ...current, generation: crypto.randomUUID(),
        records, files: records.files, isCurrent: () => true }]);
      return records;
    };
    Object.assign(window, { offlineFixture: fixture, openOfflineClient });
    render(<iframe title="Editor" style={{ width: "100%", height: "90vh" }}
      src="?scenario=offline-editor" />);
    return;
  }
  if (scenario === "offline-editor") {
    const parent = window.parent as Window & {
      offlineFixture: Awaited<ReturnType<typeof createTestApp>>;
      openOfflineClient(): ReturnType<MemoryReplica["client"]>;
    };
    const fixture = parent.offlineFixture;
    if (window.parent.location.search.includes("offline-replica")) {
      // Only the replica survives reload. Each frame has a new session and
      // must recover the pending edit from IndexedDB and its original receipt.
      const records = await parent.openOfflineClient();
      window.addEventListener("pagehide", () => { root.unmount(); records.close(); }, { once: true });
    }
    render(<SdkEditorRoot sdk={fixture.mdbase} />);
    return;
  }
  if (scenario === "pairing") {
    await import("../../direct/style.css");
    render(<main><DirectEditor allowed={allow} signal={life.signal} /></main>);
    return;
  }
  if (scenario === "tabs" || scenario === "bundled-settings" || scenario === "newest-note") {
    const origin = location.origin;
    const sdk = createMdbase({ id: manifest.id, name: manifest.name, origin, environment: "production",
      manifest: { ...manifest, homepage: origin, redirect_uris: [origin + "/"] }
    }, { privateCollections: true, unsynced: true });
    if (scenario !== "tabs") {
      await sdk.start();
      await sdk.unsynced.open();
      const phase = sdk.getSnapshot().phase;
      if (phase.kind !== "unsynced") throw Error("Expected the browser replica to be open");
      if (scenario === "newest-note") {
        for (const name of ["first", "second"]) {
          await (await phase.connection.records.create({ path: name + ".md", body: "Body of " + name })).confirmed;
        }
      } else {
        const folder = params.get("typesFolder");
        const source = "spec_version: '0.3.0'\n" + (folder ? `settings:\n  types_folder: ${JSON.stringify(folder)}\n` : "");
        await (await phase.connection.records.resources.put("mdbase.yaml", source)).confirmed;
      }
    }
    render(<SdkEditorRoot sdk={sdk} />);
    return;
  }
  if (scenario === "reauth-leader" || scenario === "reauth-follower" || scenario === "reauth-portal") {
    await reapprovalFixture();
    return;
  }
  const waitingToOpen = scenario === "private-wait";
  const fixture = await createTestApp({ collections: [{ name: "Test notes", contracts: [] }],
    phase: waitingToOpen ? { problem: "device_not_serving" } : "ready" });
  const snapshot = fixture.mdbase.getSnapshot();
  const connection = snapshot.selectedCollectionId && fixture.mdbase.connection(snapshot.selectedCollectionId);
  if (!connection || snapshot.signIn?.state !== "paired" || !snapshot.signIn.accountId) {
    throw Error("Expected a paired fixture with a selected collection");
  }
  const account = snapshot.signIn.accountId;
  const device = snapshot.signIn.deviceId;
  const typesFolder = params.get("typesFolder");
  const replica = new MemoryReplica({ collection: connection.id, settings: typesFolder ? { types_folder: typesFolder } : {} });
  replica.seed({ path: "notes/review.md", frontmatter: { title: "A review", type: "book", rating: 3 }, types: ["book"], body: "A review on disk." });
  replica.seedType("book", { schema: { value: { type: "object", properties: {
    rating: { type: "integer", minimum: 1, maximum: 5 }
  } } } });
  const transport = replica.connector();
  let serving = true;
  const client = await connect({
    app: { name: "Editor regression fixture", version: "test" },
    reconnect: { minDelayMs: 50, maxDelayMs: 100 },
    connector: {
      description: transport.description,
      open: async (hello, signal) => {
        if (!serving) throw mdbaseError("unavailable", "Fixture device offline", "no_device_online");
        return transport.open(hello, signal);
      }
    }
  });
  fixture.controls.setConnections([{ ...connection, records: client, files: client.files, isCurrent: () => true }]);
  const now = Date.now();
  const common = { path: "notes/review.md", kind: "edited" as const, author: { account, device } };
  const versions: NoteVersion[] = [
    { ...common, time: now, seq: 20, source: "api", deviceKind: "app_runtime" },
    { ...common, time: now - 15 * 60_000, seq: 19, source: "api", deviceKind: "app_runtime", author: { account, device: crypto.randomUUID() } },
    { ...common, time: now - 30 * 60_000, seq: 18, source: "external", deviceKind: "cli" }
  ];
  client.history.list = async () => ({ versions, from: 1, fromTime: now - 90 * 60_000 });
  if (scenario === "private-delete") {
    const collections = snapshot.collections.map((entry) => ({ ...entry, kind: "private" as const, role: "owner" as const }));
    fixture.controls.publishSnapshot({ ...fixture.mdbase.getSnapshot(), collections });
    fixture.controls.setHandler("deleteCollection", () => {
      throw mdbaseError("not_found", "Private collections are outside the installation catalog", "collection_delete_not_found");
    });
  }
  if (waitingToOpen || scenario === "private-reconnect") {
    const collections = snapshot.collections.map((entry) => ({ ...entry, kind: "private" as const, availability: { state: "available" as const } }));
    fixture.controls.publishSnapshot({ ...fixture.mdbase.getSnapshot(), collections });
    function Controls() {
      const [active, setActive] = useState(!waitingToOpen);
      return <button onClick={() => {
        setActive(!active);
        if (waitingToOpen) fixture.set("ready");
        else {
          serving = !active;
          if (!serving) replica.dropConnections();
        }
      }}>{active ? "Stop serving" : "Resume serving"}</button>;
    }
    render(<><Controls /><SdkEditorRoot sdk={fixture.mdbase} /></>);
    return;
  }
  render(<SdkEditorRoot sdk={fixture.mdbase} />);
}

void start();
