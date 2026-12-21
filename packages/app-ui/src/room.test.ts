// @vitest-environment jsdom
import { history, redo, undo } from "@codemirror/commands";
import { Compartment, EditorState, type Extension, type Text } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { roomBinding, showRoomPeers, showRoomText, type RoomBindingOptions, type RoomRange, type RoomSelection } from "./room.js";

// jsdom has no layout. CodeMirror measures text when a frame runs.
Range.prototype.getClientRects = () => [] as unknown as DOMRectList;

afterEach(() => document.body.replaceChildren());

/** Two people's copies of one room text, exchanging every change at once. */
function room(content: string): [Y.Text, Y.Text] {
  const [a, b] = [new Y.Doc(), new Y.Doc()];
  a.getText("body").insert(0, content);
  Y.applyUpdate(b, Y.encodeStateAsUpdate(a));
  a.on("update", (update: Uint8Array, origin: unknown) => origin !== "peer" && Y.applyUpdate(b, update, "peer"));
  b.on("update", (update: Uint8Array, origin: unknown) => origin !== "peer" && Y.applyUpdate(a, update, "peer"));
  return [a.getText("body"), b.getText("body")];
}

function editor(text: Y.Text, options: RoomBindingOptions = {}, before = "", extra: Extension = []): EditorView {
  const content = text.toString();
  return new EditorView({
    doc: before + content.slice(options.textFrom?.(content) ?? 0),
    extensions: [history(), roomBinding(text, options), extra],
    parent: document.body,
  });
}

const shown = (view: EditorView): string => view.state.doc.toString();
const type = (view: EditorView, at: number, insert: string): void =>
  view.dispatch({ changes: { from: at, insert }, selection: { anchor: at + insert.length }, userEvent: "input.type" });
const remove = (view: EditorView, from: number, to: number): void => view.dispatch({ changes: { from, to }, userEvent: "delete" });
/** The text before the cursor. */
const before = (view: EditorView): string => shown(view).slice(0, view.state.selection.main.head);

/** A buffer of the whole file: the room's text follows the frontmatter. */
const afterFrontmatter: RoomRange = {
  editorFrom: (doc: Text) => {
    const end = /^---\n[\s\S]*?\n---\n/.exec(doc.toString());
    return end ? end[0].length : 0;
  },
};
/** An editor that shows the heading in a field of its own. */
const afterHeading: RoomRange = { textFrom: (text) => /^# .*\n\n?/.exec(text)?.[0].length ?? 0 };

describe("an editor bound to a room's text", () => {
  it("puts typing into the text and shows what the text takes from others", () => {
    const [mine, theirs] = room("one\n");
    const [a, b] = [editor(mine), editor(theirs)];
    type(a, 4, "two\n");
    type(b, 0, "zero\n");
    expect(mine.toString()).toBe("zero\none\ntwo\n");
    expect(shown(a)).toBe("zero\none\ntwo\n");
    expect(shown(b)).toBe(shown(a));
    remove(b, 0, 5);
    expect(shown(a)).toBe("one\ntwo\n");
  });

  it("keeps the cursor on its text, also beside a line someone adds", () => {
    const [mine, theirs] = room("one\n\nthree\n");
    const a = editor(mine);
    a.dispatch({ selection: { anchor: 4 } });
    // An empty line added above the empty line the cursor is on.
    theirs.insert(3, "\n");
    expect(before(a)).toBe("one\n\n");
    theirs.doc!.transact(() => {
      theirs.insert(0, "zero\n");
      theirs.delete(theirs.length - 6, 6);
    });
    expect(shown(a)).toBe("zero\none\n\n\n");
    expect(before(a)).toBe("zero\none\n\n");
  });

  it("undoes only what was typed here", () => {
    const [mine, theirs] = room("one\n");
    const a = editor(mine);
    type(a, 3, " mine");
    theirs.insert(0, "theirs\n");
    expect(shown(a)).toBe("theirs\none mine\n");
    expect(undo(a)).toBe(true);
    expect(shown(a)).toBe("theirs\none\n");
    expect(theirs.toString()).toBe("theirs\none\n");
    expect(undo(a)).toBe(false);
    expect(redo(a)).toBe(true);
    expect(theirs.toString()).toBe("theirs\none mine\n");
  });

  it("shows what others type where the editor's own filter lets nothing be typed", () => {
    const [mine, theirs] = room("abc");
    const view = editor(mine, {}, "", EditorState.changeFilter.of(() => [0, 2]));
    theirs.insert(1, "X");
    expect(shown(view)).toBe("aXbc");
  });

  it("carries several changes of one transaction, each way and across both starts", () => {
    const [mine, theirs] = room("H|ab\ncd");
    const view = editor(mine, { textFrom: (text) => text.indexOf("|") + 1, editorFrom: (doc) => doc.toString().indexOf(":") + 1 }, "E:");
    const same = () => expect(shown(view).split(":")[1]).toBe(theirs.toString().split("|")[1]!.replace(/\r\n?/g, "\n"));
    view.dispatch({ changes: [{ from: 2, insert: "0" }, { from: 4, to: 5, insert: "1" }] });
    expect(theirs.toString()).toBe("H|0ab1cd");
    theirs.doc!.transact(() => {
      theirs.delete(2, 1);
      theirs.insert(2, "x");
      theirs.insert(theirs.length, "!");
    });
    expect(shown(view)).toBe("E:xab1cd!");
    view.dispatch({ changes: { from: 0, to: 3, insert: "Editor:z" } });
    same();
    theirs.doc!.transact(() => {
      theirs.delete(0, 3);
      theirs.insert(0, "Title|Z");
    });
    same();
    theirs.insert(theirs.length, "\r\n");
    same();
    theirs.insert(theirs.length - 1, "X");
    same();
    view.dispatch({ changes: [{ from: 7, insert: "a" }, { from: view.state.doc.length, insert: "b" }] });
    same();
  });

  it("refuses an editor that shows something else", () => {
    const [mine] = room("one\n");
    const errors: unknown[] = [];
    new EditorView({ doc: "two\n", extensions: [EditorView.exceptionSink.of((error) => errors.push(error)), roomBinding(mine)], parent: document.body });
    expect(String(errors[0])).toContain("does not show the room's text");
  });

  it("carries nothing either way once the host says the editor shows something else", () => {
    const [mine, theirs] = room("one\n");
    let shows = true;
    const view = editor(mine, { shows: () => shows });
    type(view, 4, "two\n");
    expect(theirs.toString()).toBe("one\ntwo\n");
    // The pane is given another file: its text must not reach the room.
    shows = false;
    view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: "another note\n" } });
    expect(theirs.toString()).toBe("one\ntwo\n");
    // Nor the room's text the pane, also if the host changes its answer.
    shows = true;
    theirs.insert(0, "zero\n");
    expect(mine.toString()).toBe("zero\none\ntwo\n");
    expect(shown(view)).toBe("another note\n");
    type(view, 0, "more ");
    expect(theirs.toString()).toBe("zero\none\ntwo\n");
  });

  it("leaves a change from the room unapplied when the host says so first", () => {
    const [mine, theirs] = room("one\n");
    let shows = true;
    const view = editor(mine, { shows: () => shows });
    shows = false;
    theirs.insert(4, "theirs\n");
    expect(shown(view)).toBe("one\n");
    type(view, 0, "mine ");
    expect(theirs.toString()).toBe("one\ntheirs\n");
  });

  it("is removed without complaint after the host said the editor shows something else", () => {
    const [mine, theirs] = room("one\n");
    const view = editor(mine, { shows: () => false });
    theirs.insert(0, "zero\n");
    const complaint = vi.spyOn(console, "error").mockImplementation(() => undefined);
    view.destroy();
    expect(complaint).not.toHaveBeenCalled();
    complaint.mockRestore();
  });

  it("moves an editor to another text", () => {
    const [first] = room("one\n");
    const [second, peer] = room("one\ntwo\n");
    const binding = new Compartment();
    const view = new EditorView({ doc: "one\n", extensions: [history(), binding.of(roomBinding(first))], parent: document.body });
    type(view, 4, "mine\n");
    view.dispatch({ ...showRoomText(view.state, second), effects: binding.reconfigure(roomBinding(second)) });
    expect(shown(view)).toBe("one\ntwo\n");
    expect(first.toString()).toBe("one\nmine\n");
    type(view, 0, "zero\n");
    expect(peer.toString()).toBe("zero\none\ntwo\n");
    expect(first.toString()).toBe("one\nmine\n");
  });
});

describe("a text that holds something other than characters", () => {
  it("shows its characters, through an embed and the changes after it", () => {
    const [mine, theirs] = room("one\n");
    const a = editor(mine);
    theirs.insertEmbed(4, { image: "x" });
    expect(shown(a)).toBe("one\n");
    theirs.insert(5, "two\n");
    expect(shown(a)).toBe(mine.toString());
    expect(shown(a)).toBe("one\ntwo\n");
    theirs.delete(4, 1);
    theirs.insert(0, "zero\n");
    expect(shown(a)).toBe("zero\none\ntwo\n");
    // With the embed gone, changes are carried one by one again.
    type(a, 0, "> ");
    expect(theirs.toString()).toBe("> zero\none\ntwo\n");
  });
});

describe("a room's text after the frontmatter of a whole file", () => {
  const file = "---\ntitle: A\n---\n";

  it("leaves the frontmatter out of the text", () => {
    const [mine, theirs] = room("one\n");
    const view = editor(mine, afterFrontmatter, file);
    type(view, file.length + 4, "two\n");
    expect(theirs.toString()).toBe("one\ntwo\n");
    theirs.insert(0, "zero\n");
    expect(shown(view)).toBe(`${file}zero\none\ntwo\n`);
    // A longer frontmatter moves the body, and the text does not change.
    type(view, 4, "tags: [x]\n");
    expect(theirs.toString()).toBe("zero\none\ntwo\n");
    type(view, shown(view).length, "three\n");
    theirs.insert(0, "first\n");
    expect(shown(view)).toBe("---\ntags: [x]\ntitle: A\n---\nfirst\nzero\none\ntwo\nthree\n");
    expect(theirs.toString()).toBe("first\nzero\none\ntwo\nthree\n");
  });

  it("takes what is left of the body when a change crosses into the frontmatter", () => {
    const [mine, theirs] = room("one\ntwo\n");
    const view = editor(mine, afterFrontmatter, file);
    // From inside the last frontmatter line to the middle of the body's first line.
    view.dispatch({ changes: { from: file.length - 4, to: file.length + 2, insert: "---\nO" } });
    expect(shown(view)).toBe("---\ntitle: A\n---\nOe\ntwo\n");
    expect(theirs.toString()).toBe("Oe\ntwo\n");
  });

  it("leaves out a block that a file without one gains in one change", () => {
    const [mine, theirs] = room("one\n");
    const view = editor(mine, afterFrontmatter);
    type(view, 0, file);
    expect(theirs.toString()).toBe("one\n");
    theirs.insert(0, "zero\n");
    expect(shown(view)).toBe(`${file}zero\none\n`);
    type(view, shown(view).length, "two\n");
    expect(theirs.toString()).toBe("zero\none\ntwo\n");
  });

  it("takes a block out of the text when its closing line is typed", () => {
    const [mine, theirs] = room("one\n");
    const view = editor(mine, afterFrontmatter);
    // Until the closing line ends, what is typed at the top is body.
    type(view, 0, "---\ntitle: A\n---");
    expect(theirs.toString()).toBe("---\ntitle: A\n---one\n");
    type(view, 16, "\n");
    expect(shown(view)).toBe(`${file}one\n`);
    expect(theirs.toString()).toBe("one\n");
    theirs.insert(3, "!");
    expect(shown(view)).toBe(`${file}one!\n`);
  });

  it("puts a block into the text when it stops being one", () => {
    const [mine, theirs] = room("one\n");
    const view = editor(mine, afterFrontmatter, file);
    remove(view, file.length - 2, file.length - 1);
    expect(theirs.toString()).toBe("---\ntitle: A\n--\none\n");
    type(view, file.length - 2, "-");
    expect(theirs.toString()).toBe("one\n");
  });
});

describe("an editor that leaves out the beginning of the text", () => {
  it("shows and edits only what follows", () => {
    const [mine, theirs] = room("# Title\n\none\n");
    const view = editor(mine, afterHeading);
    expect(shown(view)).toBe("one\n");
    type(view, 0, "zero\n");
    expect(theirs.toString()).toBe("# Title\n\nzero\none\n");
    theirs.insert(theirs.length, "two\n");
    expect(shown(view)).toBe("zero\none\ntwo\n");
  });

  it("follows the beginning when someone changes it", () => {
    const [mine, theirs] = room("# Title\n\none\n");
    const view = editor(mine, afterHeading);
    theirs.insert(7, " of the note");
    expect(shown(view)).toBe("one\n");
    type(view, 4, "two\n");
    expect(theirs.toString()).toBe("# Title of the note\n\none\ntwo\n");
    // The heading goes: its line is part of what the editor shows.
    theirs.delete(0, 2);
    expect(shown(view)).toBe("Title of the note\n\none\ntwo\n");
    type(view, 0, "x");
    expect(theirs.toString()).toBe("xTitle of the note\n\none\ntwo\n");
  });

  it("keeps a line typed at its own beginning", () => {
    const [mine, theirs] = room("# Title\none\n");
    const view = editor(mine, afterHeading);
    type(view, 0, "\n");
    expect(shown(view)).toBe("\none\n");
    expect(theirs.toString()).toBe("# Title\n\none\n");
  });
});

describe("a text with carriage returns", () => {
  it("is edited at the same places", () => {
    const [mine, theirs] = room("one\r\ntwo\r\nthree\r\n");
    const view = editor(mine);
    expect(shown(view)).toBe("one\ntwo\nthree\n");
    type(view, 8, "and ");
    expect(theirs.toString()).toBe("one\r\ntwo\r\nand three\r\n");
    // Joining two lines takes both characters of the break.
    remove(view, 3, 4);
    expect(theirs.toString()).toBe("onetwo\r\nand three\r\n");
    type(view, 3, "\n");
    expect(theirs.toString()).toBe("one\r\ntwo\r\nand three\r\n");
    theirs.insert(5, "2\r\n");
    expect(shown(view)).toBe("one\n2\ntwo\nand three\n");
    type(view, shown(view).length, "end");
    expect(theirs.toString()).toBe("one\r\n2\r\ntwo\r\nand three\r\nend");
  });

  it("keeps a lone carriage return a line break when the next line is joined to a line feed", () => {
    const [mine, theirs] = room("a\rb\nc");
    const view = editor(mine);
    remove(view, 2, 3);
    expect(shown(view)).toBe("a\n\nc");
    expect(theirs.toString()).toBe("a\n\nc");
  });

  it("keeps where the editor's part begins through a change that comes to nothing", () => {
    const [mine, theirs] = room("# H\nA\rB");
    const view = editor(mine, { textFrom: (text) => /^# .*\n\n?/.exec(text)![0].length });
    type(view, 0, "\n");
    theirs.doc!.transact(() => {
      theirs.insert(theirs.length, "x");
      theirs.delete(theirs.length - 1, 1);
    });
    type(view, shown(view).length, "!");
    expect(shown(view)).toBe("\nA\nB!");
    expect(theirs.toString()).toBe("# H\n\nA\rB!");
  });

  it("is shown line by line in an editor that reads only its own line separator", () => {
    const [mine, theirs] = room("a\r\nb");
    const view = editor(mine, {}, "", EditorState.lineSeparator.of("\r\n"));
    theirs.insert(theirs.length, "\r\nc");
    expect(view.state.doc.lines).toBe(3);
    const [next] = room("x\r\ny\r\nz\r\n");
    expect(view.state.update(showRoomText(view.state, next)).state.doc.lines).toBe(4);
  });

  it("types line feeds where the text has both", () => {
    const [mine, theirs] = room("one\r\ntwo\n");
    const view = editor(mine);
    type(view, 8, "three\n");
    expect(theirs.toString()).toBe("one\r\ntwo\nthree\n");
  });
});

describe("a part of the text that has no line yet", () => {
  const heading: RoomRange = { textFrom: (text) => /^# .*\r?\n\r?\n/.exec(text)?.[0].length ?? 0 };

  it("takes the line ending of the text before it", () => {
    const [mine, theirs] = room("# Title\r\n\r\n");
    const view = editor(mine, heading);
    type(view, 0, "first\nsecond");
    expect(theirs.toString()).toBe("# Title\r\n\r\nfirst\r\nsecond");
    undo(view);
    redo(view);
    expect(theirs.toString()).toBe("# Title\r\n\r\nfirst\r\nsecond");
  });

  it("keeps line feeds where the text before it has them", () => {
    const [mine, theirs] = room("# Title\n\n");
    const view = editor(mine, heading);
    type(view, 0, "first\nsecond");
    expect(theirs.toString()).toBe("# Title\n\nfirst\nsecond");
    const [mixed, other] = room("# Title\r\n\n");
    type(editor(mixed, { textFrom: () => 10 }), 0, "first\nsecond");
    expect(other.toString()).toBe("# Title\r\n\nfirst\nsecond");
  });
});

describe("the others' cursors", () => {
  const carets = (view: EditorView): string[] => [...view.dom.querySelectorAll(".cm-roomCaretName")].map((caret) => caret.textContent ?? "");
  /** The text before a peer's caret. */
  const beforeCaret = (view: EditorView): string => {
    const caret = view.dom.querySelector(".cm-roomCaret")!;
    return shown(view).slice(0, view.posAtDOM(caret));
  };

  it("are drawn where the others are and stay on their text", () => {
    const [mine, theirs] = room("one\ntwo\n");
    let published: RoomSelection | null = null;
    const b = editor(theirs, { onSelection: (selection) => (published = selection) });
    const a = editor(mine);
    b.dispatch({ selection: { anchor: 4, head: 7 } });
    a.dispatch({ effects: showRoomPeers.of([{ key: "b", name: "Bea", color: "#06c", selection: JSON.parse(JSON.stringify(published)) }]) });
    expect(carets(a)).toEqual(["Bea"]);
    expect(beforeCaret(a)).toBe("one\ntwo");
    expect(a.dom.querySelector(".cm-roomSelection")?.textContent).toBe("two");
    type(a, 0, "zero\n");
    expect(beforeCaret(a)).toBe("zero\none\ntwo");
    a.dispatch({ effects: showRoomPeers.of([]) });
    expect(carets(a)).toEqual([]);
  });

  it("are drawn for a cursor that was in the text before its editor was bound", () => {
    const [mine, theirs] = room("one\ntwo\n");
    const content = theirs.toString();
    let published: RoomSelection | null = null;
    new EditorView({
      doc: content,
      selection: { anchor: 4, head: 7 },
      extensions: roomBinding(theirs, { onSelection: (selection) => (published = selection) }),
      parent: document.body,
    });
    const a = editor(mine);
    a.dispatch({ effects: showRoomPeers.of([{ key: "b", name: "Bea", color: "#06c", selection: JSON.parse(JSON.stringify(published)) }]) });
    expect(beforeCaret(a)).toBe("one\ntwo");
    expect(a.dom.querySelector(".cm-roomSelection")?.textContent).toBe("two");
  });

  it("are drawn without a label for a peer that has no name", () => {
    const [mine, theirs] = room("one\ntwo\n");
    let published: RoomSelection | null = null;
    const b = editor(theirs, { onSelection: (selection) => (published = selection) });
    const a = editor(mine);
    b.dispatch({ selection: { anchor: 4 } });
    a.dispatch({ effects: showRoomPeers.of([{ key: "b", name: "", color: "#06c", selection: JSON.parse(JSON.stringify(published)) }]) });
    expect(beforeCaret(a)).toBe("one\n");
    expect(a.dom.querySelector(".cm-roomCaret")!.childElementCount).toBe(0);
  });

  it("follow text that was replaced by the same text", () => {
    const [mine, theirs] = room("ab\r\n");
    let published: RoomSelection | null = null;
    const view = editor(mine, { onSelection: (selection) => (published = selection) });
    view.dispatch({ selection: { anchor: 1 } });
    const before = published!;
    view.dispatch({ effects: showRoomPeers.of([{ key: "b", name: "Bea", color: "#06c", selection: before }]) });
    theirs.doc!.transact(() => {
      theirs.delete(0, 2);
      theirs.insert(0, "ab");
    });
    // The peer's caret was between characters that are gone: it is where they were.
    expect(beforeCaret(view)).toBe("");
    // This editor's cursor did not move, so it is published again, between the new ones.
    expect(published).not.toEqual(before);
    view.dispatch({ effects: showRoomPeers.of([{ key: "b", name: "Bea", color: "#06c", selection: published }]) });
    expect(beforeCaret(view)).toBe("a");
  });

  it("are placed through the ranges and line breaks of both editors", () => {
    const [mine, theirs] = room("# Title\r\n\r\none\r\ntwo\r\n");
    const heading: RoomRange = { textFrom: (text) => /^# .*\r\n\r\n/.exec(text)?.[0].length ?? 0 };
    let published: RoomSelection | null = null;
    const b = editor(theirs, { ...heading, onSelection: (selection) => (published = selection) });
    const a = editor(mine, afterFrontmatter, "---\na: 1\n---\n");
    b.dispatch({ selection: { anchor: 7 } });
    a.dispatch({ effects: showRoomPeers.of([{ key: "b", name: "Bea", color: "#06c", selection: published }]) });
    expect(beforeCaret(a)).toBe("---\na: 1\n---\n# Title\n\none\ntwo");
  });

  it("publish nothing for a cursor outside the room's text, and draw nothing for a value that is no selection", () => {
    const [mine] = room("one\n");
    const published: (RoomSelection | null)[] = [];
    const view = editor(mine, { ...afterFrontmatter, onSelection: (selection) => published.push(selection) }, "---\na: 1\n---\n");
    view.dispatch({ selection: { anchor: 13 } });
    view.dispatch({ selection: { anchor: 2 } });
    // It starts in the frontmatter.
    expect(published.map((selection) => selection === null)).toEqual([true, false, true]);
    for (const selection of [null, 7, "x", {}, { anchor: {}, head: {} }, { anchor: { item: { client: 1, clock: 99 } }, head: { tname: "other" } }]) {
      view.dispatch({ effects: showRoomPeers.of([{ key: "b", name: "Bea", color: "#06c", selection }]) });
      expect(carets(view)).toEqual([]);
    }
  });
});
