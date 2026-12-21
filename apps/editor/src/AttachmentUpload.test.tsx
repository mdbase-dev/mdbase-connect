import { act, renderHook } from "./test/locale";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { attachmentUploadFailure, availableAttachmentPath, useAttachmentUpload } from "./AttachmentUpload";
import { MdbaseConnectError } from "./connect-types";
import { connectProblem } from "./connect-types";
import { CollectionMutationScope } from "./collection-mutation-scope";
import { closeNativeFixtures, readyFixture } from "./test/native-fixture";
import { NativeEditorGateway } from "./native-gateway";
import { UnconfirmedFileUpload } from "./gateway";
import { FileInventoryController } from "./file-inventory-controller";
import { NoteSession } from "./note-session";

afterEach(closeNativeFixtures);

async function harness() {
  const { mdbase, connection, client } = await readyFixture();
  const gateway = new NativeEditorGateway(mdbase, connection);
  onTestFinished(() => gateway.dispose());
  const inventory = new FileInventoryController(gateway);
  const scope = new CollectionMutationScope();
  scope.changeOwner(gateway.sessionSnapshot().connections[0]!.collectionId);
  await gateway.create({ path: "Notes/note.md", title: "Note", body: "Body", properties: {} });
  let active: NoteSession | undefined = new NoteSession(await gateway.openNote("Notes/note.md"), () => []);
  const setNotice = vi.fn();
  const hook = renderHook(() => useAttachmentUpload({ gateway, inventory, scope,
    activeSession: () => active, setNotice }));
  return { client, gateway, inventory, scope, setNotice, ...hook, changeNote: () => { active = undefined; } };
}

describe("attachment failure copy and recovery", () => {
  it.each([
    [new Error("The gateway file exceeds this hosted collection’s per-file limit."), "scan.pdf is too large to upload."],
    [new Error("Gateway file exceeds the 25 MB limit."), "scan.pdf is larger than the 25 MB limit."],
    [new Error("File exceeds limit: 26214400 bytes."), "scan.pdf is larger than the 26214400 bytes limit."],
    [new Error("Unsupported media type in gateway validation"), "scan.pdf is a file type that can’t be uploaded."],
    [new MdbaseConnectError(connectProblem("not_authorized", "Relay grant does not authorize add"), { status: 403 }), "You don’t have permission to upload scan.pdf."],
    [new Error("Object upload failed with HTTP 403."), "You don’t have permission to upload scan.pdf."],
    [new Error("Object upload failed with HTTP 415."), "scan.pdf is a file type that can’t be uploaded."],
    [new Error("Object upload failed with HTTP 413."), "scan.pdf is too large to upload."],
    [new Error("The note is no longer editable."), "Couldn’t upload scan.pdf."],
    [new Error("Gateway invariant failed at private/storage/key"), "Couldn’t upload scan.pdf."]
  ])("permanent errors are plain language and never retryable (%s)", (error, message) => {
    expect(attachmentUploadFailure("scan.pdf", error)).toEqual({ message, retryable: false });
    expect(message).not.toMatch(/gateway|relay|private\/storage/iu);
  });

  it.each([
    new TypeError("Failed to fetch"),
    new Error("Network request failed at gateway"),
    new DOMException("Request timed out at gateway", "TimeoutError"),
    new Error("Object upload failed with HTTP 503."),
    new MdbaseConnectError(connectProblem("timeout", "Relay deadline exceeded")),
    new MdbaseConnectError(connectProblem("temporarily_unavailable", "The file transfer could not be completed."), { cause: new TypeError("Failed to fetch") }),
    new MdbaseConnectError(connectProblem("hosted_provider_unavailable", "Provider response failed"), { status: 502 })
  ])("offers Retry for transient errors (%s)", (error) => {
    const failure = attachmentUploadFailure("scan.pdf", error);
    expect(failure.retryable).toBe(true);
    expect(failure.message).toContain("scan.pdf");
    expect(failure.message).not.toMatch(/gateway|relay|provider|HTTP|deadline/iu);
  });

  it("never retries an ambiguous write even with a 5xx status", () => {
    const error = new MdbaseConnectError(connectProblem("temporarily_unavailable", "Commit interrupted", { operationOutcome: "unknown" }), { status: 503 });
    expect(attachmentUploadFailure("scan.pdf", error)).toEqual({
      message: "Couldn’t confirm whether scan.pdf was uploaded. Check the collection’s files before uploading again.", retryable: false
    });
  });
});

describe("shared attachment pipeline", () => {
  it("uses the existing note-relative Attachments convention, sanitizes names and dedupes normalized paths", () => {
    expect(availableAttachmentPath("Notes/note.md", "Screenshot.png", new Set(["notes/attachments/screenshot.png"])))
      .toBe("Notes/Attachments/Screenshot (2).png");
    expect(availableAttachmentPath("note.md", "../bad<>[name].png", new Set())).toBe("Attachments/-bad-name-.png");
    expect(availableAttachmentPath("note.md", "", new Set())).toBe("Attachments/attachment");
    expect(availableAttachmentPath("note.md", "cafe\u0301.png", new Set(["attachments/café.png"])))
      .toBe("Attachments/café (2).png");
  });

  it("keeps an attachment confirmed after an inventory snapshot was taken", async () => {
    const { result, inventory, gateway } = await harness();
    const snapshot = await gateway.listFiles();
    let deliver!: () => void;
    const delayed = new Promise<void>(resolve => { deliver = resolve; });
    vi.spyOn(gateway, "listFiles").mockImplementationOnce(async ({ onProgress } = {}) => {
      await delayed;
      onProgress?.({ files: snapshot, complete: true });
      return snapshot;
    });
    const refresh = inventory.reload();
    await act(async () => result.current.attach([new File(["paid"], "receipt.txt", { type: "text/plain" })]));
    const confirmed = inventory.getSnapshot().files;
    expect(confirmed).toEqual([expect.objectContaining({ path: "Notes/Attachments/receipt.txt" })]);
    expect(result.current.insertion?.text).toBe("[receipt.txt](<Attachments/receipt.txt>)");

    deliver();
    expect(await refresh).toEqual(confirmed);
    expect(inventory.getSnapshot().files).toEqual(confirmed);
    expect(await gateway.listFiles()).toEqual(confirmed);
  });

  it("accepts one menu or paste upload at a time and reserves a new path for the next selection", async () => {
    const { result, inventory, gateway } = await harness();
    const upload = vi.spyOn(gateway, "uploadFile");
    const screenshot = new File(["pixels"], "Screenshot.png", { type: "image/png" });
    let reference!: string;
    await act(async () => {
      const menu = result.current.attach([screenshot]);
      await expect(result.current.uploadReference(screenshot)).rejects.toThrow();
      expect(upload).toHaveBeenCalledTimes(1);
      await menu;
      reference = await result.current.uploadReference(screenshot);
    });
    expect(upload.mock.calls.map(([path]) => path)).toEqual([
      "Notes/Attachments/Screenshot.png", "Notes/Attachments/Screenshot (2).png"
    ]);
    expect(result.current.insertion?.text).toBe("![Screenshot.png](<Attachments/Screenshot.png>)");
    expect(reference).toBe("![Screenshot (2).png](<Attachments/Screenshot (2).png>)");
    expect(inventory.getSnapshot().files).toHaveLength(2);
  });

  it("keeps confirmed note links when a stopped batch still has a file awaiting confirmation", async () => {
    const { result, gateway, scope, inventory } = await harness();
    const send = gateway.uploadFile.bind(gateway);
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const upload = vi.spyOn(gateway, "uploadFile").mockImplementation(async (path, source, options) => {
      if (path.endsWith("waiting.txt")) {
        options?.onProgress?.({ phase: "uploading", transferredBytes: 1, totalBytes: 1 });
        await gate;
        options?.signal?.throwIfAborted();
      }
      return send(path, source, options);
    });
    const files = ["first.txt", "waiting.txt", "skipped.txt"].map(name => new File(["x"], name));
    let batch!: Promise<void>;
    try {
      act(() => { batch = result.current.attach(files); });
      await act(async () => { await vi.waitFor(() => expect(upload).toHaveBeenCalledTimes(2)); });
      await act(async () => {
        result.current.stop();
        await batch;
        await scope.drain();
      });
      expect(result.current.insertion?.text).toBe("[first.txt](<Attachments/first.txt>)");
      expect(result.current.upload).toBeUndefined();
      expect(upload.mock.calls[1]?.[2]?.signal?.aborted).toBe(false);
      await act(async () => { release(); await upload.mock.results[1]!.value; });
      expect(inventory.getSnapshot().files.map(file => file.path)).toEqual([
        "Notes/Attachments/first.txt", "Notes/Attachments/waiting.txt"
      ]);
      expect(result.current.insertion?.text).toBe("[first.txt](<Attachments/first.txt>)");
      expect(upload).toHaveBeenCalledTimes(2);
    } finally { release(); }
  });

  it("reserves an unanswered upload's path until its original operation settles", async () => {
    const { result, inventory, gateway } = await harness();
    const send = gateway.uploadFile.bind(gateway);
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    const upload = vi.spyOn(gateway, "uploadFile").mockImplementationOnce(async (...args) => {
      throw new UnconfirmedFileUpload(crypto.randomUUID(), new DOMException("Stalled", "TimeoutError"),
        held.then(() => send(...args)));
    });
    try {
      await act(async () => {
        await result.current.uploadFiles([new File(["first"], "same.txt")]);
        await result.current.uploadFiles([new File(["second"], "same.txt")]);
      });
      expect(inventory.getSnapshot().files.map(file => file.path)).toEqual(["Attachments/same (2).txt"]);
      release();
      await vi.waitFor(() => expect(inventory.getSnapshot().files).toHaveLength(2));
      expect(upload).toHaveBeenCalledTimes(2);
      for (const file of inventory.getSnapshot().files) {
        expect(await (await gateway.readFile(file)).text()).toBe(file.path === "Attachments/same.txt" ? "first" : "second");
      }
    } finally { release(); }
  });

  it("stops the current file without aborting the previous file's late receipt", async () => {
    const { result, client, gateway, inventory } = await harness();
    let releaseReceipt!: () => void;
    const heldReceipt = new Promise<void>(resolve => { releaseReceipt = resolve; });
    const receipt = client.awaitReceipt.bind(client);
    const firstReceipt = vi.spyOn(client, "awaitReceipt").mockImplementationOnce(async (...args) => {
      await heldReceipt;
      args[1]?.signal?.throwIfAborted();
      return receipt(...args);
    });
    const session = client.currentSession();
    const request = session.request.bind(session);
    let releaseChunk!: () => void;
    const heldChunk = new Promise<void>(resolve => { releaseChunk = resolve; });
    let chunks = 0;
    vi.spyOn(session, "request").mockImplementation(async (method, params, options) => {
      if (method === "upload_chunk" && ++chunks === 2) {
        await heldChunk;
        options?.signal?.throwIfAborted();
      }
      return request(method, params, options);
    });
    const upload = vi.spyOn(gateway, "uploadFile");
    const upsert = vi.spyOn(inventory, "upsert");
    vi.useFakeTimers();
    try {
      let batch!: Promise<void>;
      act(() => { batch = result.current.uploadFiles(["a.txt", "b.txt", "skip.txt"].map(name => new File([name], name))); });
      await act(async () => {
        await vi.waitFor(() => expect(firstReceipt).toHaveBeenCalledOnce());
        await vi.advanceTimersByTimeAsync(45_001);
        await vi.waitFor(() => expect(chunks).toBe(2));
      });
      await act(async () => { result.current.stop(); await batch; });
      expect(upload).toHaveBeenCalledTimes(2);
      expect(upload.mock.calls[1]![2]!.signal!.aborted).toBe(true);
      expect(upload.mock.calls[0]![2]!.signal!.aborted).toBe(false);
      await act(async () => {
        releaseChunk();
        releaseReceipt();
        await vi.waitFor(() => expect(upsert).toHaveBeenCalledWith(expect.objectContaining({ path: "Attachments/a.txt" })));
      });
      vi.useRealTimers();
      const [original] = inventory.getSnapshot().files;
      expect(inventory.getSnapshot().files.map(file => file.path)).toEqual(["Attachments/a.txt"]);
      expect(await (await gateway.readFile(original!)).text()).toBe("a.txt");
    } finally { releaseReceipt(); releaseChunk(); vi.useRealTimers(); }
  });

  it("releases the path without publishing when late readback has a different confirmed sequence", async () => {
    const { result, client, gateway, inventory } = await harness();
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    const get = client.files.get.bind(client.files);
    const readback = vi.spyOn(client.files, "get").mockImplementationOnce(async (...args) => {
      const file = await get(...args);
      await held;
      return { ...file, confirmedSeq: file.confirmedSeq + 1 };
    });
    const upload = vi.spyOn(gateway, "uploadFile");
    const upsert = vi.spyOn(inventory, "upsert");
    const source = new File(["data"], "same.txt");
    vi.useFakeTimers();
    try {
      let batch!: Promise<void>;
      act(() => { batch = result.current.uploadFiles([source]); });
      await act(async () => {
        await vi.waitFor(() => expect(readback).toHaveBeenCalledOnce());
        await vi.advanceTimersByTimeAsync(45_001);
        await batch;
      });
      const failure = await upload.mock.results[0]!.value.catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(UnconfirmedFileUpload);
      if (!(failure instanceof UnconfirmedFileUpload)) throw failure;
      release();
      await expect(failure.confirmation).rejects.toThrow(/does not confirm this upload/);
      expect(upsert).not.toHaveBeenCalled();
      vi.useRealTimers();
      // A retry can now select the original path. The replica still owns the file.
      await act(async () => { await result.current.uploadFiles([source]); });
      expect(upload.mock.calls.map(([path]) => path)).toEqual(["Attachments/same.txt", "Attachments/same.txt"]);
    } finally { release(); vi.useRealTimers(); }
  });

  it("keeps the pending name in its collection across reset and fences publication by the original scope", async () => {
    const { result, gateway, scope, inventory } = await harness();
    const owner = scope.token().collectionId;
    const source = new File(["old"], "same.txt");
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    const send = gateway.uploadFile.bind(gateway);
    const confirmation = held.then(() => send("Attachments/same.txt", source));
    const upload = vi.spyOn(gateway, "uploadFile").mockRejectedValueOnce(
      new UnconfirmedFileUpload(crypto.randomUUID(), new DOMException("Stalled", "TimeoutError"), confirmation));
    const upsert = vi.spyOn(inventory, "upsert");
    try {
      await act(async () => { await result.current.uploadFiles([source]); });
      for (const selected of ["another-collection", owner]) {
        act(() => { result.current.reset(); scope.changeOwner(selected); });
        upload.mockRejectedValueOnce(new Error("Stopped before writing"));
        await act(async () => { await result.current.uploadFiles([source]); });
      }
      expect(upload.mock.calls.map(([path]) => path)).toEqual([
        "Attachments/same.txt", "Attachments/same.txt", "Attachments/same (2).txt"
      ]);
      await act(async () => { release(); await confirmation; });
      expect(upsert).not.toHaveBeenCalled();
      expect(result.current.upload).toBeUndefined();
      expect(result.current.insertion).toBeUndefined();
      await act(async () => { await result.current.uploadFiles([source]); });
      expect(upload.mock.calls[3]![0]).toBe("Attachments/same.txt");
    } finally { release(); }
  });

  it("leaves file size/type validation to the gateway, reports errors, and reuses a failed reservation on retry", async () => {
    const { result, gateway, inventory } = await harness();
    const upload = vi.spyOn(gateway, "uploadFile");
    upload.mockRejectedValueOnce(new Error("Unsupported media type or file too large."));
    const source = new File(["content"], "paper.pdf", { type: "application/pdf" });
    await act(async () => {
      await expect(result.current.uploadReference(source)).rejects.toThrow("Unsupported media type or file too large.");
      expect(await result.current.uploadReference(source)).toBe("![[Notes/Attachments/paper.pdf]]");
    });
    expect(upload.mock.calls.map(([path]) => path)).toEqual(["Notes/Attachments/paper.pdf", "Notes/Attachments/paper.pdf"]);
    expect(upload.mock.calls[0]?.[1]).toBe(source);
    expect(inventory.getSnapshot().files).toHaveLength(1);
  });

  it("drains a transfer while frozen without publishing it to another collection or blocking the switch", async () => {
    const { result, gateway, scope, inventory } = await harness();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const original = gateway.uploadFile.bind(gateway);
    vi.spyOn(gateway, "uploadFile").mockImplementation(async (...args) => { await gate; return original(...args); });
    let upload!: Promise<string>;
    act(() => { upload = result.current.uploadReference(new File(["pixels"], "image.png", { type: "image/png" })); });
    const failure = expect(upload).rejects.toThrow("The file was uploaded");
    scope.freeze();
    await act(async () => { release(); await scope.drain(); await failure; });
    expect(inventory.getSnapshot().files.map(file => file.path)).toEqual(["Notes/Attachments/image.png"]);
    scope.changeOwner("other");
    act(() => result.current.reset());
    expect(result.current.insertion).toBeUndefined();
  });

  it("uses the same plain-language error copy for menu uploads", async () => {
    const { result, gateway, setNotice } = await harness();
    vi.spyOn(gateway, "uploadFile").mockRejectedValue(new Error("The file exceeds this gateway’s per-file limit."));
    await act(async () => result.current.attach([new File(["pdf"], "scan.pdf", { type: "application/pdf" })]));
    expect(setNotice).toHaveBeenLastCalledWith("scan.pdf is too large to upload.");
  });

  it("carries on past a rejected file and names every file that failed", async () => {
    const { result, gateway, setNotice } = await harness();
    const original = gateway.uploadFile.bind(gateway);
    const upload = vi.spyOn(gateway, "uploadFile").mockImplementation(async (path, ...rest) => {
      if (/\.(?:md|json)$/u.test(path)) throw new Error("rejected");
      return original(path, ...rest);
    });
    const names = ["pic.png", "note.md", "plain.txt", "data.json", "page.html"];
    await act(async () => result.current.attach(names.map((name) => new File(["x"], name))));
    expect(upload).toHaveBeenCalledTimes(5);
    expect(result.current.insertion?.text).toBe([
      "![pic.png](<Attachments/pic.png>)", "[plain.txt](<Attachments/plain.txt>)", "[page.html](<Attachments/page.html>)"
    ].join("\n"));
    expect(setNotice).toHaveBeenLastCalledWith(
      "Uploaded 3 of 5 files. Couldn’t upload note.md. Files ending in .md are notes, so they can’t be attached. Couldn’t upload data.json."
    );
  });

  it("names every failed file when nothing uploads", async () => {
    const { result, gateway, setNotice } = await harness();
    vi.spyOn(gateway, "uploadFile").mockRejectedValue(new Error("rejected"));
    await act(async () => result.current.attach([new File(["x"], "a.json"), new File(["x"], "b.json")]));
    expect(result.current.insertion).toBeUndefined();
    expect(setNotice).toHaveBeenLastCalledWith("Couldn’t upload a.json. Couldn’t upload b.json.");
  });

  it("drops a queued insertion once an editor has inserted it", async () => {
    const { result } = await harness();
    await act(async () => result.current.attach([new File(["x"], "plain.txt")]));
    act(() => result.current.insertion!.applied());
    expect(result.current.insertion).toBeUndefined();
  });

  it("ties a queued insertion to the note editor it was uploaded for", async () => {
    const { result } = await harness();
    await act(async () => result.current.attach([new File(["x"], "plain.txt")]));
    const editorKey = result.current.insertion!.editorKey;
    act(() => result.current.keepInsertionFor(editorKey));
    expect(result.current.insertion?.text).toBe("[plain.txt](<Attachments/plain.txt>)");
    act(() => result.current.keepInsertionFor("another note"));
    expect(result.current.insertion).toBeUndefined();
  });

  it("does not insert into a different note after an in-flight upload", async () => {
    const { result, gateway, changeNote, inventory } = await harness();
    const original = gateway.uploadFile.bind(gateway);
    vi.spyOn(gateway, "uploadFile").mockImplementation(async (...args) => { changeNote(); return original(...args); });
    await act(async () => {
      await expect(result.current.uploadReference(new File(["hi"], "document.txt")))
        .rejects.toThrow("The file was uploaded, but the note changed");
    });
    expect(inventory.getSnapshot().files).toHaveLength(1); // a committed attachment survives independently
    expect(result.current.insertion).toBeUndefined();
  });

  it("uploads files directly into the collection without requiring or editing a note", async () => {
    const { result, gateway, inventory, setNotice, changeNote } = await harness();
    changeNote(); // no active note session
    const upload = vi.spyOn(gateway, "uploadFile");
    const html = new File(["<h1>Hi</h1>"], "page.html", { type: "text/html" });
    await act(async () => {
      await result.current.uploadFiles([html]);
      await result.current.uploadFiles([html], "Resources");
    });
    expect(upload.mock.calls.map(([path]) => path)).toEqual(["Attachments/page.html", "Resources/page.html"]);
    expect(result.current.insertion).toBeUndefined();
    expect(inventory.getSnapshot().files.map((file) => file.path)).toEqual(["Attachments/page.html", "Resources/page.html"]);
    expect(setNotice).toHaveBeenLastCalledWith("Uploaded “Resources/page.html”.", "success");
  });

  it("names the committed path after a duplicate upload in the selected folder", async () => {
    const { result, inventory, setNotice } = await harness();
    const file = new File(["scan"], "scan.pdf", { type: "application/pdf" });
    await act(async () => {
      await result.current.uploadFiles([file], "Resources");
      await result.current.uploadFiles([file], "Resources");
    });
    expect(inventory.getSnapshot().files.map(item => item.path)).toEqual(["Resources/scan (2).pdf", "Resources/scan.pdf"]);
    expect(setNotice).toHaveBeenLastCalledWith("Uploaded “Resources/scan (2).pdf”.", "success");
  });

  it("reports an interrupted collection upload and drains without starting the remaining files", async () => {
    const { result, gateway, scope, setNotice, inventory } = await harness();
    const original = gateway.uploadFile.bind(gateway);
    let release!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    const upload = vi.spyOn(gateway, "uploadFile").mockImplementation(async (...args) => { await pending; return original(...args); });
    let transfer!: Promise<void>;
    act(() => { transfer = result.current.uploadFiles([new File(["a"], "a.txt"), new File(["b"], "b.txt")]); });
    scope.freeze();
    await act(async () => { release(); await transfer; await scope.drain(); });
    expect(upload).toHaveBeenCalledTimes(1);
    expect(result.current.upload).toBeUndefined();
    expect(inventory.getSnapshot().files.map(file => file.path)).toEqual(["Attachments/a.txt"]);
    expect(setNotice).toHaveBeenLastCalledWith("Uploaded 1 of 2 files. Collection mutations are temporarily disabled.");
  });
});
