// @vitest-environment-options {"url":"https://editor.mdbase.dev/"}
import { afterEach, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "./test/locale";
import userEvent from "@testing-library/user-event";
import { MdbaseEntry } from "../node_modules/@mdbase-dev/sdk/dist/application/entry.js";
import { applicationDeclaration } from "../node_modules/@mdbase-dev/sdk/dist/application/declaration.js";
import { compileApplicationManifest } from "../node_modules/@mdbase-dev/sdk/dist/application/manifest.js";
import { fileAccessDeclaration, fileAccessGate } from "../node_modules/@mdbase-dev/sdk/dist/application/file-access.js";
import { bindFileAccess } from "../node_modules/@mdbase-dev/sdk/dist/files.js";
import sdkPackage from "../node_modules/@mdbase-dev/sdk/package.json";
import manifest from "../public/.well-known/mdbase-app.json";
import { App } from "./App";
import { NativeEditorGateway } from "./native-gateway";
import { closeNativeFixtures, readyFixture } from "./test/native-fixture";

afterEach(closeNativeFixtures);

// Existing ordinary installation, with its original manifest and no recorded
// file_actions. Use the installed SDK's entry and FilesApi gate; only the
// Worker/Connect response and popup are scripted.
async function installation(decision: "granted" | "declined" | "cancelled") {
  const { mdbase, connection } = await readyFixture({}, replica => replica.seed({ path: "Notes/plan.md", body: "Plan" }));
  const declaration = { id: manifest.id, name: manifest.name, origin: manifest.homepage.replace(/\/$/, ""), environment: "production" as const, manifest };
  const entry = new MdbaseEntry(declaration, { session: { build: "test", host: false }, followVisibility: false });
  let state: "granted" | "declined" | "expired" | undefined;
  const consented: "add"[] = [];
  const snapshot = () => ({
    selectedCollectionId: connection.id, collections: [{ collectionId: connection.id, fileActions: consented }],
    fileAccess: state && { requestId: "request", state }
  });
  Object.assign(entry, { runtime: {
    close: async () => {}, connection: () => connection, getNativeSnapshot: snapshot, queue: (run: () => unknown) => run(),
    requestFileAccess: () => {
      state = decision === "cancelled" ? "expired" : decision;
      if (state === "granted") consented.push("add");
      return snapshot();
    }
  } });
  const files = fileAccessDeclaration(compileApplicationManifest(applicationDeclaration(declaration)))!;
  bindFileAccess(connection.files, fileAccessGate(files, () => consented));
  const popup = vi.spyOn(window, "open").mockReturnValue({ closed: false, close: vi.fn() } as unknown as Window);
  vi.spyOn(window, "focus").mockImplementation(() => {});
  const requestAccess = vi.fn(entry.mdbase.requestAccess);
  const reauthorize = vi.fn(mdbase.reauthorize);
  const gateway = new NativeEditorGateway({ ...mdbase, requestAccess, reauthorize }, connection);
  const view = render(<App gateway={gateway} />);
  const list = await screen.findByRole("listbox", { name: "Collection notes and files" });
  const drop = (files: readonly File[]) => fireEvent.drop(list, { dataTransfer: { types: ["Files"], files } });
  const close = async () => { view.unmount(); gateway.dispose(); await entry.mdbase.close(); };
  return { close, popup, requestAccess, reauthorize, gateway, consented, files: connection.files, drop };
}

it("uploads two selections on the original approval, asking once per gesture and reusing the first decision", async () => {
  const f = await installation("granted");
  try {
    const legacy = sdkPackage.version === "0.2.104";
    const legacyActions = ["add", "delete", "list", "move", "read", "replace"];
    const actions = () => [...(f.files.grant?.actions ?? [])].sort();
    expect(actions()).toEqual(legacy ? legacyActions : ["list", "read"]);
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "New menu" }));
    expect(screen.getByRole("menuitem", { name: /Upload files/ })).toBeEnabled();
    await user.keyboard("{Escape}");
    for (const name of ["first.txt", "second.txt"]) {
      f.drop([new File(["text"], name)]);
      expect(f.requestAccess).toHaveBeenCalledWith({ files: ["add"] }, expect.objectContaining({ reason: expect.any(String) }));
      await waitFor(async () => expect(await f.gateway.listFiles()).toContainEqual(expect.objectContaining({ path: `Attachments/${name}` })));
      expect(actions()).toEqual(legacy ? legacyActions : ["add", "list", "read"]);
    }
    expect(f.requestAccess).toHaveBeenCalledTimes(2);
    const prompts = legacy ? 0 : 1;
    expect(f.popup).toHaveBeenCalledTimes(prompts);
    expect(f.consented).toHaveLength(prompts);
    expect(f.reauthorize).not.toHaveBeenCalled();
  } finally { await f.close(); }
});

it.skipIf(sdkPackage.version === "0.2.104").each([
  ["declined", "Attachment access was declined."], ["cancelled", "Attachment access request cancelled."]
] as const)("reports %s and uploads no files", async (decision, message) => {
  const f = await installation(decision);
  try {
    const upload = vi.spyOn(f.gateway, "uploadFile");
    f.drop([new File(["text"], "first.txt"), new File(["text"], "second.txt")]);
    expect(await screen.findByText(message)).toBeVisible();
    expect(f.requestAccess).toHaveBeenCalledOnce();
    expect(f.popup).toHaveBeenCalledOnce();
    expect(upload).not.toHaveBeenCalled();
    expect(f.reauthorize).not.toHaveBeenCalled();
  } finally { await f.close(); }
});
