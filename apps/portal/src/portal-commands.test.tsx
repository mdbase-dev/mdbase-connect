import { fireEvent, render, screen } from "./test/render";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { usePortalCommandActivation, usePortalCommands } from "./portal-commands";

afterEach(() => vi.restoreAllMocks());
beforeEach(() => Object.defineProperty(HTMLElement.prototype, "scrollIntoView", { configurable: true, value: vi.fn() }));

describe("Portal keyboard scope", () => {
  const create = vi.fn();
  const navigate = vi.fn();
  it("opening the palette cancels an unfinished action reveal", async () => {
    render(<Host />);
    screen.getByRole("button", { name: "Create" }).remove();
    fireEvent.keyDown(document.body, { key: "c" });
    fireEvent.keyDown(document.body, { key: "k", ctrlKey: true });
    const target = document.createElement("button");
    const click = vi.fn();
    target.dataset.command = "create";
    target.addEventListener("click", click);
    document.querySelector(".connect-main")!.append(target);
    await Promise.resolve();
    expect(click).not.toHaveBeenCalled();
  });
  it("reopens a command-closed palette while its exit content is retained", () => {
    render(<Host />);
    const retained = document.createElement("dialog");
    retained.className = "mdbase-command-palette";
    retained.dataset.open = "false";
    retained.innerHTML = '<div role="listbox"></div>';
    document.body.append(retained);
    try {
      fireEvent.keyDown(document.body, { key: "k", ctrlKey: true });
      expect(screen.getByRole("dialog", { name: "Commands" })).toBeInTheDocument();
    } finally { retained.remove(); }
  });
  function Host({ enabled = true }: { enabled?: boolean }) {
    const activation = usePortalCommandActivation();
    const keyboard = usePortalCommands({ data: undefined, collections: [], applications: [], sessions: undefined, computerCollectionCounts: new Map(), selectedCollectionId: undefined, navigate, viewLabel: view => view, enabled, openEditor: undefined, reviewRequest: undefined, ...activation });
    return <><input aria-label="Filter" /><div contentEditable aria-label="Editor" />
      <main className="connect-main"><button data-command="create" onClick={create}>Create</button></main>
      {keyboard.open && <dialog open aria-label="Commands" />}
      {keyboard.helpOpen && <dialog open aria-label="Keyboard shortcuts" />}
    </>;
  }

  it("creates or navigates from the same registry and expires the navigation prefix", () => {
    const host = render(<Host />);
    const clock = vi.spyOn(Date, "now").mockReturnValue(100);
    fireEvent.keyDown(document.body, { key: "c" });
    expect(create).toHaveBeenCalledTimes(1);
    navigate.mockClear();
    fireEvent.keyDown(document.body, { key: "g" });
    host.rerender(<Host />);
    fireEvent.keyDown(document.body, { key: "c" });
    expect(navigate).toHaveBeenCalledTimes(1);
    fireEvent.keyDown(document.body, { key: "g" });
    clock.mockReturnValue(1200);
    fireEvent.keyDown(document.body, { key: "c" });
    expect(create).toHaveBeenCalledTimes(2);
  });

  it.each(["input", "editor", "dialog", "composition", "repeat", "alt"])("does not run commands during %s", kind => {
    create.mockClear();
    render(<Host />);
    const target = kind === "input" ? screen.getByRole("textbox", { name: "Filter" }) : kind === "editor" ? screen.getByLabelText("Editor") : document.body;
    if (kind === "dialog") document.body.appendChild(document.createElement("dialog")).setAttribute("open", "");
    fireEvent.keyDown(target, { key: "c", isComposing: kind === "composition", repeat: kind === "repeat", altKey: kind === "alt" });
    expect(create).not.toHaveBeenCalled();
    if (kind === "dialog") document.body.querySelector("dialog")?.remove();
  });

  it.each([{ key: "?" }, { key: "/", ctrlKey: true }])("opens help with $key", key => {
    render(<Host />);
    fireEvent.keyDown(document.body, key);
    expect(screen.getByRole("dialog", { name: "Keyboard shortcuts" })).toBeInTheDocument();
  });

  it("opens the palette with Mod+K from an input and binds no single key to sign out or revoke", () => {
    create.mockClear(); navigate.mockClear();
    render(<Host />);
    fireEvent.keyDown(document.body, { key: "s" });
    fireEvent.keyDown(document.body, { key: "r" });
    expect(create).not.toHaveBeenCalled(); expect(navigate).not.toHaveBeenCalled();
    fireEvent.keyDown(screen.getByRole("textbox", { name: "Filter" }), { key: "k", ctrlKey: true });
    expect(screen.getByRole("dialog", { name: "Commands" })).toBeInTheDocument();
  });

  it("stays disabled before the overview is available", () => {
    render(<Host enabled={false} />);
    fireEvent.keyDown(document.body, { key: "?" });
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it.each([["c", "collections"], ["a", "applications"], ["o", "computers"], ["u", "account"]])("uses G %s for %s", (key, view) => {
    navigate.mockClear();
    render(<Host />);
    fireEvent.keyDown(document.body, { key: "g" });
    fireEvent.keyDown(document.body, { key });
    expect(navigate).toHaveBeenCalledExactlyOnceWith(view, undefined);
  });

  it("reopens a retained palette instead of closing it again", () => {
    render(<Host />);
    const leaving = document.body.appendChild(document.createElement("dialog"));
    leaving.className = "mdbase-command-palette";
    leaving.open = true;
    leaving.dataset.open = "false";
    fireEvent.keyDown(document.body, { key: "k", ctrlKey: true });
    expect(screen.getByRole("dialog", { name: "Commands" })).toBeInTheDocument();
    leaving.remove();
  });

  it("takes shortcuts while the palette is leaving", () => {
    render(<Host />);
    const leaving = document.body.appendChild(document.createElement("dialog"));
    leaving.className = "mdbase-command-palette";
    leaving.open = true;
    leaving.dataset.open = "false";
    leaving.appendChild(document.createElement("div")).setAttribute("role", "listbox");
    fireEvent.keyDown(document.body, { key: "?" });
    expect(screen.getByRole("dialog", { name: "Keyboard shortcuts" })).toBeInTheDocument();
    leaving.remove();
  });

  it("registers Export as zip commands for owned native and local collections, and omits them for members", () => {
    let commandIds: string[] = [];
    function CollectionCommandsHost() {
      const activation = usePortalCommandActivation();
      const keyboard = usePortalCommands({
        data: undefined,
        collections: [
          {
            id: "col-cloud",
            name: "Cloud Notes",
            detail: "Cloud copy configured",
            kind: "native",
            source: { id: "col-cloud", display_name: "Cloud Notes", sync: "cloud_copy", access: { relationship: "owner", role: "owner", can_manage_members: true } }
          },
          {
            id: "col-member",
            name: "Shared Notes",
            detail: "Cloud copy configured",
            kind: "native",
            source: { id: "col-member", display_name: "Shared Notes", sync: "cloud_copy", access: { relationship: "member", role: "editor", can_manage_members: false } }
          },
          {
            id: "col-local",
            name: "Local Notes",
            detail: "Work Laptop",
            kind: "local"
          }
        ],
        applications: [],
        sessions: undefined,
        computerCollectionCounts: new Map(),
        selectedCollectionId: "col-cloud",
        navigate,
        viewLabel: view => view,
        enabled: true,
        openEditor: undefined,
        reviewRequest: undefined,
        ...activation
      });
      commandIds = keyboard.commands.map(command => command.id);
      return <main className="connect-main" />;
    }
    render(<CollectionCommandsHost />);
    expect(commandIds).toContain("export:col-cloud");
    expect(commandIds).toContain("export:col-local");
    expect(commandIds).not.toContain("export:col-member");
  });
});
