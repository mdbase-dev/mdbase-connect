import { act, render, screen } from "./test/locale";
import { EditorView } from "@codemirror/view";
import userEvent from "@testing-library/user-event";
import { lazy, Suspense, useState } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { CodeEditor } from "./CodeEditor";

vi.mock("./inline-pdf-viewer", () => ({
  mountInlinePdfViewer: vi.fn(() => ({ unmount: vi.fn() }))
}));

// Hold the mount callback across the user's choice of where to type.
let frames: Map<number, FrameRequestCallback>;
beforeEach(() => {
  frames = new Map();
  let nextId = 0;
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
    frames.set(++nextId, callback);
    return nextId;
  });
  vi.stubGlobal("cancelAnimationFrame", (id: number) => frames.delete(id));
});

function flushFrame() {
  act(() => {
    const pending = [...frames.values()];
    frames.clear();
    for (const callback of pending) callback(0);
  });
}

describe("CodeEditor mount focus ownership", () => {
  it("inserts an attachment's links through one pane of a split note only", async () => {
    type Insertion = NonNullable<Parameters<typeof CodeEditor>[0]["insertion"]>;
    function Split() {
      const [value, setValue] = useState("One two three.");
      const [insertion, setInsertion] = useState<Insertion>();
      const [focused, setFocused] = useState<"left" | "right">("right");
      const pane = (side: "left" | "right") =>
        <CodeEditor value={value} onChange={setValue} label={side} autoFocus={false} insertion={focused === side ? insertion : undefined} />;
      return <>
        <button onClick={() => setInsertion({ id: 1, text: "[plan.txt](<plan.txt>)", block: true, applied: () => setInsertion(undefined) })}>Attach</button>
        <button onClick={() => setFocused("left")}>Use left</button>
        {pane("left")}{pane("right")}
        <output>{value}</output>
      </>;
    }
    const user = userEvent.setup();
    render(<Split />);
    await user.click(screen.getByRole("button", { name: "Attach" }));
    const saved = screen.getByRole("status").textContent!;
    expect(saved.split("[plan.txt](<plan.txt>)")).toHaveLength(2);
    await user.click(screen.getByRole("button", { name: "Use left" }));
    expect(screen.getByRole("status").textContent).toBe(saved);
  });

  it("briefly marks only changed remote lines, clears on edits, and stays quiet while typing", () => {
    const { container, rerender } = render(<CodeEditor value={"One\nTwo\nThree"} label="Note body" autoFocus={false} remoteApplyToken={0} />);
    rerender(<CodeEditor value={"One\nChanged\nThree"} label="Note body" autoFocus={false} remoteApplyToken={1} />);
    expect([...container.querySelectorAll(".cm-remote-change")].map((line) => line.textContent)).toEqual(["Changed"]);
    rerender(<CodeEditor value={"One\nLocal edit\nThree"} label="Note body" autoFocus={false} remoteApplyToken={1} />);
    expect(container.querySelector(".cm-remote-change")).not.toBeInTheDocument();
    screen.getByRole("textbox", { name: "Note body" }).focus();
    rerender(<CodeEditor value={"One\nAnother change\nThree"} label="Note body" autoFocus={false} remoteApplyToken={2} />);
    expect(container.querySelector(".cm-remote-change")).not.toBeInTheDocument();
  });

  it("removes the remote mark after its brief display", () => {
    vi.useFakeTimers();
    try {
      const { container, rerender } = render(<CodeEditor value="Before" label="Note body" autoFocus={false} remoteApplyToken={0} />);
      rerender(<CodeEditor value="After" label="Note body" autoFocus={false} remoteApplyToken={1} />);
      expect(container.querySelector(".cm-remote-change")).toBeInTheDocument();
      act(() => { vi.advanceTimersByTime(900); });
      expect(container.querySelector(".cm-remote-change")).not.toBeInTheDocument();
    } finally { vi.useRealTimers(); }
  });

  it("keeps newer input when a delayed render supplies an older draft", () => {
    let current = { value: "Original", token: 0 };
    const props = {
      label: "Note body", autoFocus: false,
      valueIsCurrent: (value: string, token: number | undefined) => value === current.value && token === current.token,
      onChange: (value: string) => { current.value = value; }
    };
    const { rerender } = render(<CodeEditor {...props} value={current.value} remoteApplyToken={0} />);
    const view = EditorView.findFromDOM(screen.getByRole("textbox", { name: "Note body" }))!;
    act(() => view.dispatch({ changes: { from: view.state.doc.length, insert: " AB" } }));

    rerender(<CodeEditor {...props} value="Original A" remoteApplyToken={0} />);
    expect(view.state.doc.toString()).toBe("Original AB");

    current = { value: "Remote copy", token: 1 };
    rerender(<CodeEditor {...props} value={current.value} remoteApplyToken={1} />);
    expect(view.state.doc.toString()).toBe("Remote copy");
    rerender(<CodeEditor {...props} value="Original AB" remoteApplyToken={0} />);
    expect(view.state.doc.toString()).toBe("Remote copy");
  });

  it("keeps search typing out of the note when the lazy editor mounts later", async () => {
    let resolve!: (module: { default: typeof CodeEditor }) => void;
    const LazyEditor = lazy(() => new Promise<{ default: typeof CodeEditor }>((done) => { resolve = done; }));
    const onChange = vi.fn();
    render(<>
      <input aria-label="Search notes" />
      <Suspense fallback={<div>Loading editor</div>}>
        <LazyEditor value="Original note" label="Note body" onChange={onChange} autoFocus />
      </Suspense>
    </>);
    const search = screen.getByRole("textbox", { name: "Search notes" });
    search.focus();
    await act(async () => { resolve({ default: CodeEditor }); });
    expect(screen.getByRole("textbox", { name: "Note body" })).toBeInTheDocument();
    flushFrame();
    expect(search).toHaveFocus();
    await userEvent.keyboard("needle");
    expect(search).toHaveValue("needle");
    expect(screen.getByRole("textbox", { name: "Note body" })).toHaveTextContent("Original note");
    expect(onChange).not.toHaveBeenCalled();
  });

  it.each(["input", "textarea", "select", "contenteditable", "nested contenteditable"])(
    "preserves a different %s focused between mount and its frame", (kind) => {
      render(<>
        {kind === "input" ? <input aria-label="Other" />
          : kind === "textarea" ? <textarea aria-label="Other" />
          : kind === "select" ? <select aria-label="Other"><option>One</option></select>
          : <div contentEditable suppressContentEditableWarning tabIndex={0} aria-label="Other">
            {kind === "nested contenteditable" ? <span tabIndex={0} aria-label="Nested">Text</span> : "Text"}
          </div>}
        <CodeEditor value="Original note" label="Note body" autoFocus />
      </>);
      const other = screen.getByLabelText(kind === "nested contenteditable" ? "Nested" : "Other");
      other.focus();
      flushFrame();
      expect(other).toHaveFocus();
    }
  );

  it("preserves the listbox’s keyboard selection when a passive editor mounts later", async () => {
    let resolve!: (module: { default: typeof CodeEditor }) => void;
    const LazyEditor = lazy(() => new Promise<{ default: typeof CodeEditor }>((done) => { resolve = done; }));
    render(<>
      <div role="listbox" aria-label="Notes" tabIndex={0} />
      <Suspense fallback={<div>Loading editor</div>}><LazyEditor value="Original note" label="Note body" autoFocus={false} /></Suspense>
    </>);
    const list = screen.getByRole("listbox", { name: "Notes" });
    list.focus();
    await act(async () => { resolve({ default: CodeEditor }); });
    flushFrame();
    expect(list).toHaveFocus();
  });

  it("autofocuses an explicitly opened writer from the focused listbox", () => {
    render(<>
      <div role="listbox" aria-label="Notes" tabIndex={0} ref={(list) => list?.focus()} />
      <CodeEditor value="Original note" label="Note body" variant="writer" autoFocus />
    </>);
    flushFrame();
    expect(screen.getByRole("textbox", { name: "Note body" })).toHaveFocus();
  });

  it("still autofocuses after a plain click-to-open row rather than a focused composite listbox", () => {
    render(<>
      <div role="listbox" aria-label="Notes"><button role="option" aria-selected="false" ref={(button) => button?.focus()}>Open note</button></div>
      <CodeEditor value="Original note" label="Note body" autoFocus />
    </>);
    flushFrame();
    expect(screen.getByRole("textbox", { name: "Note body" })).toHaveFocus();
  });

  it("autofocuses when no editable control owns focus", () => {
    render(<CodeEditor value="Original note" label="Note body" autoFocus />);
    expect(document.body).toHaveFocus();
    flushFrame();
    expect(screen.getByRole("textbox", { name: "Note body" })).toHaveFocus();
  });

  it("preserves focus already owned by this view", () => {
    render(<CodeEditor value="Original note" label="Note body" autoFocus />);
    const body = screen.getByRole("textbox", { name: "Note body" });
    body.focus();
    flushFrame();
    expect(body).toHaveFocus();
  });

  it("does not focus a destroyed view from a pending frame", () => {
    const { unmount } = render(<CodeEditor value="Original note" label="Note body" autoFocus />);
    unmount();
    flushFrame();
    expect(document.body).toHaveFocus();
  });
});
