// @vitest-environment jsdom
// Live rooms (ADR 0015) under a real editor: CodeMirror 6 bound to the room's
// text with y-codemirror.next. What the simulation cannot show is here: the
// cursor and the undo history across a peer's typing and across a change that
// arrives from the log.
import { Compartment, EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { yCollab, yUndoManagerKeymap } from "y-codemirror.next";
import * as Y from "yjs";
import { Hub, type Session } from "./room.fixture.js";

/** How an app binds an editor to a room: the room's text through `yCollab`,
 * rebound whenever the room takes another document, and read-only unless the
 * room is live. Cursors of other people come from presence, not from here. */
function editor(session: Session): EditorView {
  const room = session.room;
  const binding = new Compartment();
  const bound = () => {
    const text = room.text;
    return [text ? yCollab(text, null, { undoManager: new Y.UndoManager(text) }) : [], EditorState.readOnly.of(room.status !== "live" || !session.member.writer)];
  };
  const view = new EditorView({ doc: room.text?.toString() ?? "", extensions: [binding.of(bound())], parent: document.body });
  let text = room.text;
  room.subscribe(() => {
    const changed = room.text !== text;
    text = room.text;
    view.dispatch({
      // Another document: show its text, and forget the undo history of the last.
      changes: changed && text ? { from: 0, to: view.state.doc.length, insert: text.toString() } : undefined,
      effects: binding.reconfigure(bound()),
    });
  });
  return view;
}

/** Run the binding's undo or redo command, as its keymap does. The commands
 * always report that they handled the key, so say whether the text changed. */
function history(view: EditorView, binding: number): boolean {
  const before = shown(view);
  yUndoManagerKeymap[binding]!.run!(view);
  return shown(view) !== before;
}
const undo = (view: EditorView): boolean => history(view, 0);
const redo = (view: EditorView): boolean => history(view, 1);
function shown(view: EditorView): string {
  return view.state.doc.toString();
}
const type = (view: EditorView, at: number, insert: string): void =>
  view.dispatch({ changes: { from: at, insert }, selection: { anchor: at + insert.length }, userEvent: "input.type" });

async function exchange(hub: Hub): Promise<void> {
  for (let i = 0; i < 4; i++) {
    await vi.advanceTimersByTimeAsync(50);
    while (hub.deliver());
  }
}

// jsdom has no layout. CodeMirror measures text when a frame runs.
Range.prototype.getClientRects = () => [] as unknown as DOMRectList;

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
  document.body.replaceChildren();
});

describe("an editor bound to a room", () => {
  it("shows a peer's typing as it happens and saves once", async () => {
    const hub = new Hub("one\n");
    const a = hub.open("a");
    const b = hub.open("b");
    await hub.settle();
    const [va, vb] = [editor(a), editor(b)];
    type(va, 4, "two\n");
    type(vb, 0, "zero\n");
    await exchange(hub);
    expect(shown(va)).toBe("zero\none\ntwo\n");
    expect(shown(vb)).toBe(shown(va));
    expect(hub.log).toHaveLength(1);
    await hub.settle(10_000);
    expect(hub.body).toBe("zero\none\ntwo\n");
    expect(hub.log).toHaveLength(2);
    expect(shown(va)).toBe(hub.body);
  });

  it("keeps the cursor on the same text when others change the note", async () => {
    const hub = new Hub("one\ntwo\n");
    const a = hub.open("a");
    const b = hub.open("b");
    await hub.settle();
    const [va, vb] = [editor(a), editor(b)];
    type(va, 7, " and");
    const before = (view: EditorView): string => shown(view).slice(0, view.state.selection.main.head);
    expect(before(va)).toBe("one\ntwo and");
    // A peer types above the cursor.
    type(vb, 0, "zero\n");
    await exchange(hub);
    expect(before(va)).toBe("zero\none\ntwo and");
    // A writer outside the room changes the line above, and it arrives from the log.
    hub.append("one!\ntwo\nthree\n");
    hub.advance(a);
    expect(shown(va)).toBe("zero\none!\ntwo and\nthree\n");
    expect(before(va)).toBe("zero\none!\ntwo and");
    type(va, va.state.selection.main.head, " more");
    expect(shown(va)).toBe("zero\none!\ntwo and more\nthree\n");
  });

  it("undoes only what this person typed, across peers and the log", async () => {
    const hub = new Hub("one\n");
    const a = hub.open("a");
    const b = hub.open("b");
    await hub.settle();
    const [va, vb] = [editor(a), editor(b)];
    type(va, 3, " mine");
    await exchange(hub);
    type(vb, 0, "theirs\n");
    await exchange(hub);
    hub.append("one\noutside\n");
    hub.advance(a);
    hub.advance(b);
    expect(shown(va)).toBe("theirs\none mine\noutside\n");
    expect(undo(va)).toBe(true);
    expect(shown(va)).toBe("theirs\none\noutside\n");
    // Nothing else of this person's to undo: the peer's line and the outside
    // change are not in this editor's history.
    expect(undo(va)).toBe(false);
    expect(redo(va)).toBe(true);
    expect(shown(va)).toBe("theirs\none mine\noutside\n");
    expect(undo(va)).toBe(true);
    await hub.settle(10_000);
    expect(hub.body).toBe("theirs\none\noutside\n");
    expect(shown(vb)).toBe(hub.body);
  });

  it("undoes typing whose checkpoint has already come back from the log", async () => {
    const hub = new Hub("one\n");
    const a = hub.open("a");
    const va = editor(a);
    type(va, 4, "two\n");
    await hub.settle();
    expect(hub.body).toBe("one\ntwo\n");
    expect(undo(va)).toBe(true);
    expect(shown(va)).toBe("one\n");
    await hub.settle();
    expect(hub.body).toBe("one\n");
  });

  it("is read-only while the room moves to another document, then follows it", async () => {
    const hub = new Hub("one\n");
    const a = hub.open("a", { link: false });
    const va = editor(a);
    type(va, 4, "from a\n");
    hub.append("zero\none\n");
    const b = hub.open("b");
    const vb = editor(b);
    const readOnly: boolean[] = [];
    a.room.subscribe(() => readOnly.push(va.state.readOnly));
    hub.setLink(a, true);
    await hub.settle(5_000);
    expect(readOnly).toEqual([true, true, false]);
    expect(shown(va)).toBe("zero\none\nfrom a\n");
    expect(shown(vb)).toBe(shown(va));
    // The history of the document it left is gone with it.
    expect(undo(va)).toBe(false);
    type(va, 0, "x");
    await exchange(hub);
    expect(shown(vb)).toBe("xzero\none\nfrom a\n");
    expect(undo(va)).toBe(true);
    expect(shown(va)).toBe("zero\none\nfrom a\n");
  });

  it("shows a viewer the room without letting it type", async () => {
    const hub = new Hub("one\n");
    const a = hub.open("a");
    const v = hub.open("v", { writer: false });
    await hub.settle();
    const [va, vv] = [editor(a), editor(v)];
    expect(vv.state.readOnly).toBe(true);
    type(va, 4, "two\n");
    await exchange(hub);
    expect(shown(vv)).toBe("one\ntwo\n");
  });
});
