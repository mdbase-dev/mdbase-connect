import { act, render, renderHook, screen, waitFor } from "./test/locale";
import type { CollectionTypeDescriptor } from "./connect-types";
import { describe, expect, it, vi } from "vitest";
import type { CollectionGateway, NoteSummary } from "./model";
import { NotePeekBody, NotePreviewCard, previewProperties, useNotePreview } from "./NotePreview";

describe("note previews", () => {
  it("reports a failed peek read and accepts subsequently indexed content", async () => {
    const gateway = { read: vi.fn().mockRejectedValue(new Error("Unavailable")) } as unknown as CollectionGateway;
    const view = render(<NotePeekBody path="note.md" title="Note" gateway={gateway} />);
    await screen.findByText("Preview unavailable.");
    expect(gateway.read).toHaveBeenCalledOnce();
    view.rerender(<NotePeekBody path="note.md" title="Note" source="Indexed [[Other|content]]" gateway={gateway} />);
    expect(screen.queryByText("Preview unavailable.")).not.toBeInTheDocument();
    expect(screen.getByRole("region")).toHaveTextContent("Indexed content");
  });
  it("sizes the peek to a failed read after an empty note", async () => {
    const gateway = { read: vi.fn().mockRejectedValue(new Error("Unavailable")) } as unknown as CollectionGateway;
    const view = render(<NotePeekBody path="empty.md" title="Empty" source="" gateway={gateway} />);
    const rect = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({ height: 40 } as DOMRect);
    view.rerender(<NotePeekBody path="missing.md" title="Missing" gateway={gateway} />);
    const message = await screen.findByText("Preview unavailable.");
    await waitFor(() => expect(message.closest<HTMLElement>(".note-peek-pages")?.style.height).toBe("40px"));
    rect.mockRestore();
  });

  it("renders the linked section as inert Markdown and switches sections of the same note", async () => {
    const note = {
      path: "Ada.md", frontmatter: {}, file: { path: "Ada.md" }, types: ["person"], effectiveFrontmatter: { title: "Ada" },
      body: "# Ada\n\nIntroduction\n\n## Work\n\n- [x] **Engine**\n- [ ] [[Notes/Math|Math]]\n\n> Quote\n\n## Life\n\nBiography"
    } as NoteSummary;
    const { result } = renderHook(() => useNotePreview({} as CollectionGateway, [note], [personType]));
    const anchor = { left: 200, top: 100, bottom: 120 };
    act(() => result.current.request(note.path, anchor, "Work"));
    await waitFor(() => expect(result.current.preview).toBeDefined());
    const card = render(<NotePreviewCard {...result.current} />);
    const preview = screen.getByRole("region", { name: "Preview of Ada" });
    expect(preview.querySelector("h2")).toHaveTextContent("Work");
    expect(preview.querySelector("li strong")).toHaveTextContent("Engine");
    expect(preview.querySelector("blockquote")).toHaveTextContent("Quote");
    expect(preview).toHaveTextContent("Math");
    expect(preview).not.toHaveTextContent(/Introduction|Biography/);
    expect(screen.getByRole("checkbox", { name: "Engine" })).toBeChecked();
    expect(screen.getByRole("checkbox", { name: "Math" })).not.toBeChecked();
    expect(preview.querySelector("a, img, input:enabled")).toBeNull();
    act(() => result.current.request(note.path, anchor, "Life"));
    await waitFor(() => expect(result.current.preview?.content).toEqual({ status: "ready", body: "## Life\n\nBiography" }));
    card.rerender(<NotePreviewCard {...result.current} />);
    const life = screen.getByRole("region", { name: "Preview of Ada" });
    expect(life).toHaveTextContent("Biography");
    expect(life).not.toHaveTextContent("Engine");
  });

  it("cancels a passing hover and ignores a late read after the link changes", async () => {
    vi.useFakeTimers();
    try {
      const note = {
        path: "Ada.md", frontmatter: {}, file: { path: "Ada.md" }, types: ["person"], effectiveFrontmatter: { title: "Ada" }
      } as NoteSummary;
      let resolveRead!: (note: NoteSummary) => void;
      const pending = new Promise<NoteSummary>((resolve) => { resolveRead = resolve; });
      const read = vi.fn().mockReturnValueOnce(pending).mockResolvedValue({ ...note, body: "Quote ^fact" });
      const { result } = renderHook(() => useNotePreview({ read } as unknown as CollectionGateway, [note], [personType]));
      const anchor = { left: 200, top: 100, bottom: 120 };
      act(() => {
        result.current.request(note.path, anchor);
        result.current.dismiss("leave");
        vi.advanceTimersByTime(500);
      });
      expect(read).not.toHaveBeenCalled();
      act(() => {
        result.current.request(note.path, anchor, "Life");
        vi.advanceTimersByTime(500);
      });
      expect(result.current.preview?.content.status).toBe("loading");
      await act(async () => {
        result.current.request(note.path, anchor, "^fact");
        await vi.advanceTimersByTimeAsync(500);
        resolveRead({ ...note, body: "## Life\nBiography" });
      });
      expect(result.current.preview?.content).toEqual({ status: "ready", body: "Quote" });
      act(() => {
        result.current.request(note.path, anchor, "Gone");
        vi.advanceTimersByTime(500);
      });
      expect(result.current.preview?.content.status).toBe("missing");
      expect(read).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps only compact, useful scalar properties", () => {
    expect(previewProperties({
      title: "A note",
      status: "draft",
      priority: 2,
      published: false,
      aliases: ["Draft"],
      nested: { ignored: true },
      extra: "not shown"
    })).toEqual([
      ["status", "draft"],
      ["priority", "2"],
      ["published", "false"]
    ]);
  });

  it("opens and dismisses a delayed preview intent", async () => {
    const note = {
      path: "Notes/Ada.md",
      body: "A useful preview.",
      frontmatter: {},
      effectiveFrontmatter: { title: "Ada" },
      types: ["person"],
      file: { path: "Notes/Ada.md" }
    } as NoteSummary;
    const { result } = renderHook(() => useNotePreview({} as CollectionGateway, [note], [personType]));

    act(() => result.current.request(
      note.path,
      { left: 1, top: 3, bottom: 4 }
    ));
    await waitFor(() => expect(result.current.preview?.path).toBe(note.path), { timeout: 1_000 });
    act(() => result.current.dismiss());
    expect(result.current.preview).toBeUndefined();
  });
});

const personType: CollectionTypeDescriptor = {
  name: "person",
  definition: {},
  collection: { display: { name_field: "title" } },
  schema: { type: "object", properties: { title: { type: "string" } } },
  extensions: {}
};
