import { replaceDocumentFrontmatter } from "./record-source";
import { describe, expect, it } from "vitest";
import type { CollectionTypeDescriptor } from "./connect-types";
import {
  createdBody,
  editableNote,
  folderTree,
  frontmatterPatch,
  markdownPlainText,
  noteExcerpt,
  noteHeadings,
  noteTags,
  noteTitle,
  noteNeedsBodyTitle,
  noteWordCount,
  persistedBody,
  untitledPath,
  titlePatch,
  safeRenamePath,
  tags,
  types
} from "./note";
import { fieldReferencePatch } from "./field-reference";
import type { NoteDocument, NoteSummary } from "./model";

describe("note editing", () => {
  it("keeps a frontmatter title separate from the Markdown body", () => {
    const note = document({ title: "Field title" }, "Body only", ["note"]);
    expect(editableNote(note, [titleType])).toEqual({
      title: "Field title",
      body: "Body only",
      source: { kind: "frontmatter", field: "title" }
    });
  });

  it("uses and reconstructs the first Markdown heading", () => {
    const editable = editableNote(document({}, "# Heading title\n\nFirst paragraph.\n"));
    expect(editable).toEqual({ title: "Heading title", body: "First paragraph.\n", source: { kind: "heading" } });
    expect(persistedBody("Changed", editable.body, editable.source)).toBe("# Changed\n\nFirst paragraph.\n");
  });

  it("keeps the paragraph under an empty first heading when the note is retitled", () => {
    for (const body of ["# \n\nKeep this paragraph.\n\nTail", "#\t \r\n\r\nKeep this paragraph.\r\n\r\nTail"]) {
      const editable = editableNote({ ...document({}, body), path: "notes/plain.md" });
      expect(editable).toEqual({ title: "plain", body, source: { kind: "path", title: "plain" } });
      expect(persistedBody("Renamed", editable.body, editable.source)).toContain("Keep this paragraph.");
      expect(noteTitle({ ...document({}, body), path: "notes/plain.md" })).toBe("plain");
    }
  });

  it("shows the filename for a heading-less record without writing it unless retitled", () => {
    const editable = editableNote({ ...document({ title: "Owned by another app" }, ""), path: "tasks/20261012150909.md" });
    expect(editable.title).toBe("20261012150909");
    expect(persistedBody(editable.title, "Editor wrote this body", editable.source)).toBe("Editor wrote this body");
    expect(persistedBody("Named", "Editor wrote this body", editable.source)).toBe("# Named\n\nEditor wrote this body");
  });

  it("leaves the title empty while a note is on its placeholder file name", () => {
    expect(untitledPath("Untitled.md")).toBe(true);
    expect(untitledPath("Journal/untitled (12).md")).toBe(true);
    expect(untitledPath("Journal/Untitled thoughts.md")).toBe(false);
    expect(untitledPath("Untitled (2)/Plan.md")).toBe(false);

    const untitled = editableNote({ ...document({}, "Body before a title"), path: "Journal/Untitled (2).md" });
    expect(untitled).toEqual({ title: "", body: "Body before a title", source: { kind: "path", title: "" } });
    expect(persistedBody("", "More body", untitled.source)).toBe("More body");
    expect(persistedBody("Named", "More body", untitled.source)).toBe("# Named\n\nMore body");

    const typed = editableNote({ ...document({}, "Body", ["note"]), path: "Untitled.md" }, [titleType]);
    expect(typed).toEqual({ title: "", body: "Body", source: { kind: "frontmatter", field: "title" } });
    expect(titlePatch("", typed.source, {})).toEqual({});
    expect(titlePatch("Named", typed.source, {})).toEqual({ title: "Named" });
    expect(titlePatch("", typed.source, { title: "Named" })).toEqual({ title: "Untitled" });
  });

  it("writes a new note with a title heading only when it has a title and no title field", () => {
    expect(createdBody({ title: "Trip ideas", body: "Pack light." })).toBe("# Trip ideas\n\nPack light.");
    expect(createdBody({ title: " ", body: "Pack light." })).toBe("Pack light.");
    expect(createdBody({ title: "Ada", body: "Met in May.", titleField: "name" })).toBe("Met in May.");
  });

  it("names opaque UUID files from readable prose without writing the stand-in back", () => {
    const body = "> A recognisable passage.\n\nA separate comment.\n";
    const note = { ...document({}, body), path: "annotations/ann_45007168-741e-4bf3-abfd-5b2a831c15af.md" };
    const editable = editableNote(note);
    expect(noteTitle(note)).toBe("A recognisable passage.");
    expect(editable).toEqual({ title: "A recognisable passage.", body, source: { kind: "path", title: "A recognisable passage." } });
    expect(persistedBody(editable.title, `${body}\nMore notes.`, editable.source)).toBe(`${body}\nMore notes.`);
    expect(noteTitle({ ...note, body: "```\nNot prose\n```\n\n> Readable after code" })).toBe("Readable after code");
    expect(noteTitle({ ...note, body: "![[diagram.png]]" })).toBe("ann_45007168-741e-4bf3-abfd-5b2a831c15af");
    expect(noteTitle({ ...note, path: "Notes/Meaningful name.md" })).toBe("Meaningful name");
    expect(noteTitle({ ...note, body: "# Explicit heading\n\nQuote" })).toBe("Explicit heading");
    expect(noteTitle({ ...note, types: ["note"] }, [titleType])).toBe("ann_45007168-741e-4bf3-abfd-5b2a831c15af");
    const named = { ...note, types: ["note"], effectiveFrontmatter: { title: "Declared name" } };
    expect(noteTitle(named, [titleType])).toBe("Declared name");
    expect(noteNeedsBodyTitle({ ...note, body: undefined }, [])).toBe(true);
    expect(noteNeedsBodyTitle({ ...note, body: undefined, types: ["note"] }, [titleType])).toBe(false);
    expect(noteNeedsBodyTitle({ ...note, body: undefined, path: "Notes/Meaningful name.md" }, [])).toBe(false);
    expect(noteNeedsBodyTitle(note, [])).toBe(false);
  });

  it("reads and safely patches a nested declared display field", () => {
    const frontmatter = {
      profile: { display_name: "Ada Lovelace", timezone: "Europe/London" },
      category: "person"
    };
    const note = document(frontmatter, "Body only", ["contact"]);

    expect(editableNote(note, [contactType])).toEqual({
      title: "Ada Lovelace",
      body: "Body only",
      source: { kind: "frontmatter", field: "/profile/display_name" }
    });
    expect(fieldReferencePatch(frontmatter, "/profile/display_name", "Grace Hopper")).toEqual({
      profile: { display_name: "Grace Hopper", timezone: "Europe/London" }
    });
  });

  it("keeps a missing declared display field authoritative", () => {
    const note = document({}, "# Visible heading\n\nBody only", ["note"]);

    expect(editableNote(note, [titleType])).toEqual({
      title: "Visible heading",
      body: "# Visible heading\n\nBody only",
      source: { kind: "frontmatter", field: "title" }
    });
  });
});

describe("collection helpers", () => {
  it("derives titles and top-level folder counts", () => {
    const notes: NoteSummary[] = [
      summary("Work/a.md", { title: "A" }, ["note"]),
      summary("Work/Deep/b.md", {}),
      summary("Personal/c.md", {})
    ];
    expect(noteTitle(notes[0], [titleType])).toBe("A");
    expect(folderTree(notes)).toEqual([
      { name: "Personal", path: "Personal", fileCount: 0, noteCount: 1, children: [] },
      {
        name: "Work",
        path: "Work",
        fileCount: 0,
        noteCount: 2,
        children: [
          { name: "Deep", path: "Work/Deep", fileCount: 0, noteCount: 1, children: [] }
        ]
      }
    ]);
  });

  it("keeps removals distinct from null in SDK field patches", () => {
    expect(frontmatterPatch({ keep: 1, remove: true }, { keep: 2, add: "yes" })).toEqual({
      keep: 2,
      remove: undefined,
      add: "yes"
    });
  });

  it("counts tags and only declared mdbase type facets", () => {
    const notes = [
      summary("Notes/one.md", { tags: ["ideas"] }, ["note"], ["ideas", "inline"]),
      summary("Notes/two.md", { tags: "#ideas" }, ["note", "journal"])
    ];
    expect(noteTags(notes[0])).toEqual(["ideas", "inline"]);
    expect(tags(notes)).toEqual([{ name: "ideas", count: 2 }, { name: "inline", count: 1 }]);
    expect(types(notes, ["note", "person"])).toEqual([
      { name: "note", count: 2 },
      { name: "person", count: 0 }
    ]);
  });

  it("normalizes paths without hiding traversal from the runtime", () => {
    expect(safeRenamePath(" /Folder\\Note.md ")).toBe("Folder/Note.md");
    expect(safeRenamePath("../outside.md")).toBe("../outside.md");
  });
});

function document(frontmatter: Record<string, unknown>, body: string, noteTypes: string[] = []): NoteDocument {
  return {
    path: "Notes/note.md",
    frontmatter,
    effectiveFrontmatter: structuredClone(frontmatter),
    body,
    document: replaceDocumentFrontmatter(body, frontmatter),
    types: noteTypes,
    revision: "rev-1",
    file: { name: "note.md", folder: "Notes", size: 0, mtime: "" }
  };
}

const titleType: CollectionTypeDescriptor = {
  name: "note",
  definition: {},
  collection: { display: { name_field: "title" } },
  schema: { type: "object", properties: { title: { type: "string" } } },
  extensions: {}
};

const contactType: CollectionTypeDescriptor = {
  name: "contact",
  definition: {},
  collection: { display: { name_field: "/profile/display_name" } },
  schema: {
    type: "object",
    properties: {
      profile: {
        type: "object",
        properties: {
          display_name: { type: "string" },
          timezone: { type: "string" }
        }
      }
    }
  },
  extensions: {}
};

function summary(path: string, frontmatter: Record<string, unknown>, noteTypes: string[] = [], fileTags: string[] = []): NoteSummary {
  return {
    path,
    frontmatter,
    effectiveFrontmatter: structuredClone(frontmatter),
    types: noteTypes,
    file: { path, name: path.split("/").at(-1)!, folder: "", size: 0, mtime: "", tags: fileTags }
  };
}

describe("noteHeadings", () => {
  it("extracts headings with levels and 1-based line numbers", () => {
    const body = "Intro\n\n## Second\n\n### Third level\nText\n# Top level\n";
    expect(noteHeadings(body)).toEqual([
      { level: 2, text: "Second", line: 3 },
      { level: 3, text: "Third level", line: 5 },
      { level: 1, text: "Top level", line: 7 }
    ]);
  });

  it("ignores headings inside fenced code and trims closing hashes", () => {
    const body = "```\n# not a heading\n~~~\n# also not\n```\n## Real #\n";
    expect(noteHeadings(body)).toEqual([{ level: 2, text: "Real", line: 6 }]);
  });

  it.each(["`", "~"])("requires a matching fence at least as long as the %s opener", (marker) => {
    const other = marker === "~" ? "`" : "~";
    const body = [
      "# Start", marker.repeat(4) + "markdown", marker.repeat(3), "# Hidden",
      other.repeat(5), "# Still hidden", marker.repeat(4) + " text",
      marker.repeat(5) + "  ", "## End"
    ].join("\r\n");
    expect(noteHeadings(body)).toEqual([
      { level: 1, text: "Start", line: 1 }, { level: 2, text: "End", line: 9 }
    ]);
    expect(markdownPlainText(body)).toBe("Start End");
    expect(noteWordCount(body)).toBe(2);
  });

  it("returns nothing for heading-less bodies", () => {
    expect(noteHeadings("")).toEqual([]);
    expect(noteHeadings("Just text.\nMore text.")).toEqual([]);
  });

  it("preserves Unicode whitespace, heading text, and CRLF line numbers", () => {
    const body = [
      "---",
      "tags: [work/研究",
      "---",
      "\u00a0\t # Café [[Projects/研究/Plan]] #work/研究 ##",
      "    ## Indented code",
      "#Missing space",
      "####### Extra hash",
      "\ufeff###### 🗂️ Final"
    ].join("\r\n");
    expect(noteHeadings(body)).toEqual([
      { level: 1, text: "Café [[Projects/研究/Plan]] #work/研究", line: 4 },
      { level: 6, text: "🗂️ Final", line: 8 }
    ]);
  });

  it("tracks the fence marker and reflects edits to the closing fence", () => {
    const lines = [
      "    ~~~ Indented code",
      "# First",
      "\u2003~~~md",
      "# Hidden",
      "```",
      "~~~ text is not a closer",
      "# Also hidden",
      "    ~~~",
      "~~",
      "\t~~~\u00a0",
      "## Final"
    ];
    const first = { level: 1, text: "First", line: 2 };
    expect(noteHeadings(lines.join("\n"))).toEqual([first, { level: 2, text: "Final", line: 11 }]);
    lines[9] = "`~`";
    expect(noteHeadings(lines.join("\n"))).toEqual([first]);
  });

  it("keeps line numbers after long fenced and prose sections", () => {
    const section = Array.from({ length: 10_000 }, (_, index) => index % 2 ? "# Fenced heading" : "Prose with #work/研究");
    const body = ["```md", ...section, "```", ...section.map(() => "Prose"), "### End"].join("\n");
    expect(noteHeadings(body)).toEqual([{ level: 3, text: "End", line: 20_003 }]);
  });

  it("does not close a fence on an embedded Unicode line separator", () => {
    expect(noteHeadings("```\n```\u2028\n# Hidden\n```\r\n## End"))
      .toEqual([{ level: 2, text: "End", line: 5 }]);
  });

  it("preserves heading text with trailing hash groups and empty labels", () => {
    expect(noteHeadings("# Café # #\n## Title###\n###  "))
      .toEqual([
        { level: 1, text: "Café", line: 1 },
        { level: 2, text: "Title", line: 2 },
        { level: 3, text: "", line: 3 }
      ]);
  });
});

describe("noteWordCount", () => {
  it("counts words while ignoring code, link URLs, and markdown marks", () => {
    const body = [
      "## Heading",
      "",
      "Two words here, and one hyphen-joined word.",
      "",
      "```",
      "ignored code words",
      "```",
      "",
      "A [link label](https://example.com/ignored) and `inline code`.",
      "",
      "- bullet word",
      "> quote word"
    ].join("\n");
    // Heading(1) + Two words here and one hyphen-joined word(7) + A link label and(4)
    // + inline code is skipped + bullet word(2) + quote word(2)
    expect(noteWordCount(body)).toBe(16);
  });

  it("returns zero for empty or whitespace-only bodies", () => {
    expect(noteWordCount("")).toBe(0);
    expect(noteWordCount("  \n \n")).toBe(0);
  });
});

describe("noteExcerpt", () => {
  const excerpt = (body: string, title?: string) => noteExcerpt({ ...summary("Notes/n.md", {}), body: title ? `# ${title}\n\n${body}` : body });

  it("reads the opening prose without Markdown syntax or the title heading", () => {
    expect(excerpt("![[Assets/cover.png]]\n\n- [ ] Plant **tomatoes** near [[Notes/the-fence|the fence]] and [the shed](https://example.com)\n", "Garden notes")).toBe("Plant tomatoes near the fence and the shed");
  });

  it("skips fenced code and rules, and shortens long text on a word boundary", () => {
    expect(excerpt("```js\nconst x = 1;\n```\n---\nAfter the code.")).toBe("After the code.");
    const long = excerpt("word ".repeat(80));
    expect(long.endsWith("…")).toBe(true);
    expect(long.length).toBeLessThanOrEqual(161);
    expect(long).not.toMatch(/wor…$/);
  });

  it("is empty for a body with no prose", () => {
    expect(excerpt("", "Only a title")).toBe("");
  });

  it("derives excerpts for a 10,000-note vault and reads replacement notes and types", () => {
    const noteType = {
      ...titleType,
      collection: { display: { name_field: "title", description_field: "/summary/text" } }
    };
    const descriptors = [noteType];
    const tail = "\nThis section comes after the excerpt.".repeat(600);
    const notes = Array.from({ length: 10_000 }, (_, index) => ({
      ...summary(`研究/Notes/Note ${index}.md`, { title: index, summary: { text: [] }, tags: ["#work/研究"] }, ["note"]),
      body: `# Note ${index}\r\n\r\n> Café 📓 at [[研究/Notes|the lab]].\r\n\r\n`
        + "This sentence adds detailed context for the next release. ".repeat(4) + (index % 50 === 0 ? tail : "")
    }));
    const expected = "Café 📓 at the lab. This sentence adds detailed context for the next release. "
      + "This sentence adds detailed context for the next release. This sentence adds…";
    expect(notes.map(note => noteExcerpt(note, descriptors))).toEqual(Array(10_000).fill(expected));

    const changed = {
      ...notes[0],
      body: "# New title\r\n\r\n- [x] Résumé updated.",
      effectiveFrontmatter: { ...notes[0].effectiveFrontmatter, summary: { text: "New description" } }
    };
    expect(noteExcerpt(changed, descriptors)).toBe("New description");
    expect(noteExcerpt(changed, [titleType])).toBe("Résumé updated.");
    expect(noteExcerpt(notes[0], descriptors)).toBe(expected);
  });
});

describe("markdownPlainText", () => {
  it("preserves line ending and fence handling for bounded and unbounded text", () => {
    const body = "# CAFÉ\r\n\r\n~~~md\n# hidden\r\n~~~\r\n"
      + "----\n| a table |\r\n![[cover.jpg]]\n"
      + "  > **世界** 📓\n- [x] [[Notes/Ångström]]\r\nfinal\r";
    expect(markdownPlainText(body, "café")).toBe("世界 📓 Ångström final");
    expect(markdownPlainText(body, "café", Infinity, 1)).toBe("世界 📓");
    expect(markdownPlainText(body, "café", 17)).toBe("世界 📓 Ångström…");
  });

  it("returns an empty string for empty bodies and bodies with no visible prose", () => {
    expect(markdownPlainText("")).toBe("");
    expect(markdownPlainText("\r\n![[photo.jpg]]\n---\n```\n# Hidden\n", "", 160)).toBe("");
  });

  it("keeps plain punctuation and strips Markdown markers in mixed prose", () => {
    expect(markdownPlainText("Café (open at 9.30).\n  12) Checklist\n+ List item\n<b>HTML</b> and _emphasis_"))
      .toBe("Café (open at 9.30). Checklist List item HTML and emphasis");
  });
});
