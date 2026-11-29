import { describe, expect, it } from "vitest";
import type { CollectionTypeDescriptor } from "./connect-types";
import type { NoteSummary } from "./model";
import {
  linkMatches,
  linkSuggestions,
  unresolvedNoteTarget,
  wikilinkFor
} from "./links";

describe("collection links", () => {
  const types = [displayType("note"), displayType("person")];
  const notes = [
    note("Notes/alpha.md", "Alpha", ["Projects/project.md"]),
    note("Projects/project.md", "Launch project"),
    note("Projects/brief.md", "Brief", ["project"]),
    note("Archive/project.md", "Old project"),
    note("Notes/embed.md", "Embed", [], ["Projects/project"])
  ];

  it("creates readable, path-stable wikilinks", () => {
    const suggestions = linkSuggestions(notes, [], types);
    expect(wikilinkFor(suggestions.find((item) => item.path === "Projects/project.md")!)).toBe("Projects/project|Launch project");
    expect(wikilinkFor({ path: "Notes/alpha.md", title: "alpha" })).toBe("Notes/alpha");
  });

  it("builds mdbase-aware suggestions and finds aliases within a type", () => {
    const people = [
      {
        ...note("People/ada.md", "Ada Lovelace"),
        frontmatter: { title: "Ada Lovelace", aliases: ["Ada", "Countess of Lovelace"] },
        effectiveFrontmatter: { title: "Ada Lovelace", aliases: ["Ada", "Countess of Lovelace"] },
        types: ["person", "legacy"]
      },
      { ...note("Notes/ada.md", "Ada notes"), types: ["note"] }
    ];
    const suggestions = linkSuggestions(people, ["person", "note"], types);

    expect(suggestions[0].types).toEqual(["person"]);
    expect(suggestions[0].aliases).toEqual(["Ada", "Countess of Lovelace"]);
    expect(linkMatches(suggestions, "countess", "person")).toMatchObject([{
      label: "Countess of Lovelace",
      suggestion: { path: "People/ada.md" }
    }]);
    expect(linkMatches(suggestions, "ada", "person")).toHaveLength(1);
    expect(wikilinkFor(suggestions[0], "Countess of Lovelace")).toBe("People/ada|Countess of Lovelace");
  });

  it("ranks nearby and recently opened notes ahead of otherwise equal matches", () => {
    const suggestions = linkSuggestions([
      note("Notes/project.md", "Project"),
      note("Archive/project.md", "Project")
    ], [], types);

    expect(linkMatches(suggestions, "project", undefined, undefined, {
      currentPath: "Notes/source.md"
    })[0].suggestion.path).toBe("Notes/project.md");

    expect(linkMatches(suggestions, "project", undefined, undefined, {
      currentPath: "Notes/source.md",
      recentPaths: ["Archive/project.md"]
    })[0].suggestion.path).toBe("Archive/project.md");
  });

  it("finds subsequence matches without making short queries noisy", () => {
    const suggestions = linkSuggestions([
      note("People/ada-lovelace.md", "Ada Lovelace"),
      note("Notes/a-different-list.md", "A different list")
    ], [], types);

    expect(linkMatches(suggestions, "adlv")).toMatchObject([{
      suggestion: { path: "People/ada-lovelace.md" }
    }]);
  });

  it("keeps an exact title and prefers the first exact alias over a title prefix", () => {
    const exact = { path: "研究/Title.md", title: "CAFÉ 東京", aliases: ["café 東京"] };
    const prefix = { path: "研究/Team/Note.md", title: "Café 東京 plan", aliases: ["Café 東京", "CAFÉ 東京"] };
    expect(linkMatches([exact, prefix], "  café 東京  ", undefined, undefined, { recentPaths: [exact.path] })).toEqual([
      { suggestion: exact, label: exact.title, rank: 0 },
      { suggestion: prefix, label: "Café 東京", rank: 0 }
    ]);
    expect(linkMatches([prefix], "café")).toEqual([
      { suggestion: prefix, label: prefix.title, rank: 1 }
    ]);
  });

  it("lets a nested path promote a weak match without replacing its display label", () => {
    const suggestion = { path: "研究/Team/Café.md", title: "Summary", aliases: ["The café plan"] };
    expect(linkMatches([suggestion], "café")).toEqual([
      { suggestion, label: "The café plan", rank: 1 }
    ]);
    expect(linkMatches([suggestion], "研究/team/")).toEqual([
      { suggestion, label: "Summary", rank: 2 }
    ]);
  });

  it("finds fuzzy Unicode text across astral characters and keeps astral substring matches", () => {
    const fuzzy = { path: "Notes/Fuzzy.md", title: "研📚 究室" };
    const contiguous = { path: "Notes/Contiguous.md", title: "Memo 📚z" };
    const scattered = { path: "Notes/Scattered.md", title: "Memo 📚 and z" };
    expect(linkMatches([fuzzy], "研室")).toEqual([{ suggestion: fuzzy, label: fuzzy.title, rank: 4 }]);
    expect(linkMatches([contiguous, scattered], "📚z")).toEqual([
      { suggestion: contiguous, label: contiguous.title, rank: 2 }
    ]);
  });

  it("uses edited aliases from a replacement snapshot and ignores non-text frontmatter", () => {
    const original = {
      ...note("Projects/研究/Roadmap.md", "Roadmap"),
      effectiveFrontmatter: {
        title: "Roadmap",
        tags: ["work/研究"],
        aliases: [null, false, { invalid: "alias" }, "#work/研究"]
      }
    };
    const previous = linkSuggestions([original], [], types);
    expect(linkMatches(previous, "#work/研究").map(match => match.label)).toEqual(["#work/研究"]);
    expect(linkMatches(previous, "invalid")).toEqual([]);

    const edited = {
      ...original,
      effectiveFrontmatter: { title: "Roadmap", aliases: { invalid: "alias" }, alias: "計画, 更新" }
    };
    const next = linkSuggestions([edited], [], types);
    expect(linkMatches(next, "#work/研究")).toEqual([]);
    expect(linkMatches(next, "更新").map(match => match.label)).toEqual(["更新"]);
    expect(linkMatches(previous, "#work/研究").map(match => match.label)).toEqual(["#work/研究"]);
  });

  it("limits large pickers after applying type, exclusion, recency and folder preferences", () => {
    expect(linkMatches([], "")).toEqual([]);
    const suggestions = Array.from({ length: 10_000 }, (_, index) => ({
      path: `${index % 2 ? "研究/Team" : "Archive"}/Note-${String(index).padStart(5, "0")}.md`,
      title: "Project",
      types: index === 8 ? ["person"] : ["note"]
    }));
    const matches = linkMatches(suggestions, "project", undefined, 3, {
      currentPath: "研究/Team/Source.md",
      recentPaths: [suggestions[8].path, suggestions[9998].path],
      allowedTypes: ["NOTE"],
      excludedPaths: new Set([suggestions[1].path])
    });
    expect(matches.map(match => match.suggestion)).toEqual([suggestions[9998], suggestions[3], suggestions[5]]);
  });

  it("turns unresolved Markdown and wiki targets into nearby notes", () => {
    expect(unresolvedNoteTarget(
      "fresh-idea.md",
      "Fresh idea",
      "Notes/source.md",
      "markdown"
    )).toEqual({ path: "Notes/fresh-idea.md", title: "Fresh idea" });
    expect(unresolvedNoteTarget(
      "Projects/launch",
      undefined,
      "Notes/source.md",
      "wikilink"
    )).toEqual({ path: "Projects/launch.md", title: "launch" });
    expect(unresolvedNoteTarget(
      "../shared",
      undefined,
      "Notes/Drafts/source.md",
      "markdown"
    )).toEqual({ path: "Notes/shared.md", title: "shared" });
  });

  it("does not turn external, escaping, or non-Markdown targets into notes", () => {
    expect(unresolvedNoteTarget("https://example.com", "Example", "Notes/source.md", "markdown")).toBeUndefined();
    expect(unresolvedNoteTarget("../../outside", undefined, "Notes/source.md", "markdown")).toBeUndefined();
    expect(unresolvedNoteTarget("diagram.png", undefined, "Notes/source.md", "markdown")).toBeUndefined();
  });
});

function note(path: string, title: string, links: unknown[] = [], embeds: unknown[] = []): NoteSummary {
  return {
    path,
    frontmatter: { title },
    effectiveFrontmatter: { title },
    types: ["note"],
    file: { path, name: path.split("/").at(-1)!, folder: path.split("/").slice(0, -1).join("/"), size: 1, mtime: "", links, embeds }
  };
}

function displayType(name: string): CollectionTypeDescriptor {
  return {
    name,
    definition: {},
    collection: { display: { name_field: "title" } },
    schema: { type: "object", properties: { title: { type: "string" } } },
    extensions: {}
  };
}
