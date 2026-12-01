// @vitest-environment jsdom
import "../../test/dialog.js";
import type { Mdbase, MdbasePhase, MdbaseSnapshot } from "@mdbase-dev/sdk";
import { describeError } from "@mdbase-dev/sdk/describe";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { act, StrictMode, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { accessibleName, visibleLabel } from "../../test/label-in-name.js";
import { CollectionGate, CollectionPanel, CollectionSwitcher, CollectionSaveWarning, DeleteCollectionDialog, useCollectionUi, type CollectionSection, type DeleteCollectionOutcome } from "../collections.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const A = "11111111-1111-4111-8111-111111111111";
const B = "22222222-2222-4222-8222-222222222222";
const C = "33333333-3333-4333-8333-333333333333";
const app = { name: "TaskNotes" };

it("Try again reopens the failed collection instead of repeating idempotent start", async () => {
  const problem = describeError("unavailable")!;
  const fixture = fakeMdbase({ kind: "problem", collectionId: A, problem }, { status: "blocked", selectedCollectionId: A });
  await act(async () => root.render(<CollectionGate mdbase={fixture.entry} app={app} autoStart={false}>{() => null}</CollectionGate>));
  await act(async () => button("Try again").click());
  expect(fixture.mdbase.select).toHaveBeenCalledWith(A, expect.objectContaining({ signal: expect.any(AbortSignal) }));
  expect(fixture.mdbase.start).not.toHaveBeenCalled();
});

function fakeMdbase(phase: MdbasePhase, extra: Partial<MdbaseSnapshot> = {}) {
  let value = {
    status: "unselected",
    signIn: { state: "paired", accountEmail: "ada@example.com" },
    collections: [
      { collectionId: A, displayName: "Alpha", role: "owner" },
      { collectionId: B, displayName: "Beta", role: "editor" },
      { collectionId: C, displayName: "Gamma", role: "viewer" },
    ],
    selectedCollectionId: null,
    problem: null,
    timing: null,
    readiness: { checking: false, assessment: null, problem: null, facets: {} },
    selection: { state: "none", problem: null, usable: null, requested: { collectionId: null, source: "none", displayName: null, approved: false } },
    phase,
    sync: null,
    links: { account: "https://connect.example/account", manageAccess: "https://connect.example/account/applications" },
    ...extra,
  } as unknown as MdbaseSnapshot;
  const listeners = new Set<() => void>();
  const pending = () => new Promise<MdbaseSnapshot>(() => {});
  const mdbase = {
    getSnapshot: () => value,
    subscribe: (listener: () => void) => { listeners.add(listener); return () => listeners.delete(listener); },
    signIn: vi.fn(pending),
    addCollection: vi.fn((_options?: { readonly signal?: AbortSignal }) => pending()),
    approve: vi.fn(pending),
    select: vi.fn(pending),
    chooseAnother: vi.fn(pending),
    signOut: vi.fn(pending),
    start: vi.fn(pending),
    assess: vi.fn(pending),
    forget: vi.fn(pending),
    deleteCollection: vi.fn(pending),
    setup: { plan: vi.fn(pending), apply: vi.fn((_plan: Parameters<Mdbase["setup"]["apply"]>[0]) => pending()) },
  };
  const set = (next: Partial<MdbaseSnapshot>) => { value = { ...value, ...next }; for (const listener of listeners) listener(); };
  return { mdbase, entry: mdbase as unknown as Mdbase, set };
}

let container: HTMLDivElement;
let root: Root;
beforeEach(() => {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

const render = (node: React.ReactNode) => act(() => root.render(node));
const button = (name: string | RegExp) => {
  const found = [...document.querySelectorAll<HTMLElement>("button, [role=radio]")].find((element) =>
    typeof name === "string" ? element.textContent?.trim() === name || element.getAttribute("aria-label") === name : name.test(element.textContent ?? ""));
  if (!found) throw new Error(`no button ${String(name)}`);
  return found;
};
const switcherTrigger = (collection: string) => {
  const found = [...document.querySelectorAll<HTMLElement>(".mdbase-collections-trigger")].find((element) =>
    element.querySelector(".mdbase-collections-trigger-name")?.textContent === collection);
  if (!found) throw new Error(`no collection trigger for ${collection}`);
  return found;
};
const key = (element: Element, value: string) => act(() => { element.dispatchEvent(new KeyboardEvent("keydown", { key: value, bubbles: true })); });

it("replaces Add with one quota notice and clears it when collection count changes", async () => {
  const { mdbase, entry, set } = fakeMdbase({ kind: "choosing", lastApproval: null });
  mdbase.addCollection.mockRejectedValue(Object.assign(new Error("quota"), { code: "account_collection_quota_exceeded" }));
  await act(async () => root.render(<CollectionGate mdbase={entry} app={app}>{() => null}</CollectionGate>));
  await act(async () => button("Add a collection…").click());
  expect(() => button("Add a collection…")).toThrow();
  expect(container.querySelectorAll(".mdbase-collections-notice")).toHaveLength(1);
  const notice = container.querySelector(".mdbase-collections-notice")!;
  expect(notice.closest(".mdbase-collections-actions")).not.toBeNull();
  act(() => set({ collections: entry.getSnapshot().collections.slice(1) }));
  expect(container.querySelector(".mdbase-collections-notice")).toBeNull();
  expect(button("Add a collection…")).toBeDefined();
});

it("does not clear unrelated action errors when collection count changes", async () => {
  const { mdbase, entry, set } = fakeMdbase({ kind: "choosing", lastApproval: null });
  mdbase.addCollection.mockRejectedValue(Object.assign(new Error("offline"), { code: "unavailable" }));
  await act(async () => root.render(<CollectionGate mdbase={entry} app={app}>{() => null}</CollectionGate>));
  await act(async () => button("Add a collection…").click());
  const text = container.querySelector(".mdbase-collections-notice")!.textContent;
  act(() => set({ collections: entry.getSnapshot().collections.slice(1) }));
  expect(container.querySelector(".mdbase-collections-notice")?.textContent).toBe(text);
});

it("clears only the quota action error after the approved collection count changes", async () => {
  const { mdbase, entry, set } = fakeMdbase({ kind: "choosing", lastApproval: null });
  mdbase.addCollection.mockRejectedValue(Object.assign(new Error("quota"), { code: "account_collection_quota_exceeded" }));
  let ui!: ReturnType<typeof useCollectionUi>;
  function Host() { ui = useCollectionUi({ mdbase: entry, app }); return null; }
  await act(async () => root.render(<Host />));
  await act(async () => ui.actions.addCollection());
  expect(ui.error?.key).toBe("account_collection_quota_exceeded");
  act(() => set({ collections: [...entry.getSnapshot().collections] }));
  expect(ui.error?.key).toBe("account_collection_quota_exceeded");
  act(() => set({ collections: entry.getSnapshot().collections.slice(1) }));
  expect(ui.error).toBeNull();
});

describe("opening presentation", () => {
  it.each(["signed_out", "starting"] as const)("owns exactly one page landmark while %s", (kind) => {
    const { entry } = fakeMdbase(kind === "signed_out" ? { kind, notice: null } : { kind });
    render(<CollectionGate mdbase={entry} app={app} autoStart={false}>{() => null}</CollectionGate>);
    expect(container.querySelectorAll("main")).toHaveLength(1);
    expect(container.querySelector("main")).toBe(container.firstElementChild);
    expect(container.querySelectorAll("main main")).toHaveLength(0);
  });

  it.each(["page", "panel"] as const)("preserves programmatic focus on visible and hidden %s headings", (layout) => {
    const { entry, set } = fakeMdbase({ kind: "starting" }, { status: "starting", signIn: null });
    render(<CollectionGate mdbase={entry} app={app} layout={layout}>{() => null}</CollectionGate>);
    act(() => set({ phase: { kind: "signed_out", notice: null } }));
    const heading = container.querySelector(layout === "page" ? "h1" : "h2")!;
    expect(heading.tabIndex).toBe(-1);
    expect(heading.className).toBe("mdbase-collections-heading");
    expect(document.activeElement).toBe(heading);
    act(() => set({ phase: { kind: "opening", collectionId: A, displayName: "Alpha", slow: false } }));
    expect(heading.className).toBe("mdbase-collections-visually-hidden");
    expect(heading.tabIndex).toBe(-1);
    expect(document.activeElement).toBe(heading);
  });

  it("uses the shared scanning opening screen for starting and keeps embedded landmarks valid", () => {
    const { entry } = fakeMdbase({ kind: "starting" }, { status: "starting", signIn: null });
    render(<main><CollectionGate mdbase={entry} app={app} layout="panel">{() => null}</CollectionGate></main>);
    expect(container.querySelectorAll("main")).toHaveLength(1);
    expect(container.querySelector('[data-loading-state="opening"] .mdbase-motion-scan')).not.toBeNull();
    expect(container.querySelector(".mdbase-collections-spinner")).toBeNull();
    expect(container.querySelector('[role="status"]')?.textContent).toContain("TaskNotes");
  });

  it("retains slow-opening copy, account actions and choose-another without a spinner", () => {
    const { entry, set } = fakeMdbase({ kind: "opening", collectionId: A, displayName: "Alpha", slow: false });
    render(<CollectionGate mdbase={entry} app={app}>{() => null}</CollectionGate>);
    expect(container.querySelector("main")?.textContent).toContain("Opening Alpha");
    act(() => set({ phase: { kind: "opening", collectionId: A, displayName: "Alpha", slow: true } }));
    expect(container.querySelector('[role="status"]')?.textContent).toContain("This is taking longer than usual.");
    expect(button("Choose a different collection")).toBeDefined();
    expect(button("Sign out")).toBeDefined();
    expect(container.querySelector(".mdbase-collections-spinner")).toBeNull();
  });
});

describe("appHero", () => {
  it("renders the app line and a visible heading and lead by default", () => {
    const { entry } = fakeMdbase({ kind: "signed_out", notice: null }, { signIn: null, collections: [] });
    render(<CollectionGate mdbase={entry} app={app} layout="panel" autoStart={false}>{() => null}</CollectionGate>);
    const gate = container.querySelector(".mdbase-collections-gate")!;
    expect(gate.hasAttribute("data-hero")).toBe(false);
    expect(gate.querySelector(".mdbase-collections-brand")?.textContent).toBe("TaskNotes");
    expect(gate.querySelector("h2")?.className).toBe("mdbase-collections-heading");
    expect(gate.querySelector(".mdbase-collections-lead")).not.toBeNull();
  });

  it("signed out, shows only the actions and keeps the heading and lead for assistive technology", () => {
    const { entry } = fakeMdbase({ kind: "signed_out", notice: null }, { signIn: null, collections: [] });
    render(<CollectionGate mdbase={entry} app={app} layout="panel" appHero autoStart={false} extraActions={<button type="button">Try it</button>}>{() => null}</CollectionGate>);
    const gate = container.querySelector(".mdbase-collections-gate")!;
    expect(gate.getAttribute("data-hero")).toBe("app");
    expect(gate.querySelector(".mdbase-collections-brand")).toBeNull();
    expect(gate.querySelector(".mdbase-collections-heading, .mdbase-collections-lead")).toBeNull();
    const [heading, lead] = [...gate.querySelectorAll(".mdbase-collections-gate-body > .mdbase-collections-visually-hidden")];
    expect(heading?.tagName).toBe("H2");
    expect(heading?.textContent).toBeTruthy();
    expect(lead?.tagName).toBe("P");
    expect(lead?.textContent).toBeTruthy();
    expect(button("Sign in")).toBeDefined();
    expect(button("Try it")).toBeDefined();
  });

  it("keeps the heading and lead visible on every other screen, still without the app line", () => {
    const { entry, set } = fakeMdbase({ kind: "signed_out", notice: null });
    render(<CollectionGate mdbase={entry} app={app} layout="panel" appHero autoStart={false}>{() => null}</CollectionGate>);
    act(() => set({ phase: { kind: "choosing", lastApproval: null } }));
    const gate = container.querySelector(".mdbase-collections-gate")!;
    expect(gate.getAttribute("data-phase")).toBe("choosing");
    expect(gate.querySelector(".mdbase-collections-brand")).toBeNull();
    const heading = gate.querySelector("h2")!;
    expect(heading.className).toBe("mdbase-collections-heading");
    expect(document.activeElement).toBe(heading);
  });

  it("centres the signed-out actions at their own width instead of stretching them on narrow screens", () => {
    const css = readFileSync(join(import.meta.dirname, "../../css/collections.css"), "utf8");
    expect(css).toMatch(/\.mdbase-collections-gate\[data-hero="app"\]\[data-phase="signed_out"\] \.mdbase-collections-actions \{\s*justify-content: center;/);
    expect(css).toMatch(/@media \(max-width: 479\.98px\) \{\s*\.mdbase-collections-gate:not\(\[data-hero="app"\]\[data-phase="signed_out"\]\) \.mdbase-collections-actions > \.mdbase-collections-button:not\(\.is-quiet\) \{\s*flex: 1 1 100%;/);
  });
});

describe("sign-out progress", () => {
  it("tells a signed-out person where to remove collection access that may remain", () => {
    const { entry, set } = fakeMdbase({ kind: "choosing", lastApproval: null });
    render(<CollectionGate mdbase={entry} app={app}>{() => null}</CollectionGate>);
    act(() => set({ status: "signed_out", phase: { kind: "signed_out", notice: null }, signIn: null, collections: [],
      signOutResult: { server: "incomplete", local: "erased", webPush: false } }));
    expect(container.textContent).toContain("You've signed out of TaskNotes on this device.");
    expect(container.textContent).toContain("This installation may still have collection access.");
    expect(container.textContent).toContain("Remove it under Apps in your mdbase account.");
  });

  it.each(["page", "panel"] as const)("explains a pending sign-out on the signed-out %s screen until the original action settles", async (layout) => {
    const { mdbase, entry, set } = fakeMdbase({ kind: "choosing", lastApproval: null });
    let finish!: (snapshot: MdbaseSnapshot) => void;
    mdbase.signOut.mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
    render(<CollectionGate mdbase={entry} app={app} layout={layout}>{() => null}</CollectionGate>);
    act(() => button("Sign out").click());
    expect(mdbase.signOut).toHaveBeenCalledOnce();
    expect(button("Signing out…").getAttribute("aria-disabled")).toBe("true");

    // The SDK publishes signed_out after installation erasure, before its
    // original terminal Worker close finishes. That snapshot is not permission
    // for the UI to pretend its outstanding signOut promise has completed.
    act(() => set({ status: "signed_out", phase: { kind: "signed_out", notice: null }, signIn: null, collections: [],
      signOutResult: { server: "revoked", local: "erased", webPush: false } }));
    expect(container.textContent).toContain("You've signed out of TaskNotes on this device.");
    expect(container.textContent).toContain("Signing out…");
    act(() => button("Signing out…").click());
    expect(mdbase.signIn).not.toHaveBeenCalled();
    expect(mdbase.signOut).toHaveBeenCalledOnce();

    await act(async () => { finish(entry.getSnapshot()); });
    expect(container.textContent).not.toContain("Signing out…");
    expect(button("Sign in").getAttribute("aria-disabled")).toBeNull();
    act(() => { button("Sign in").click(); expect(mdbase.signIn).toHaveBeenCalledOnce(); });
  });
});

describe("popup calls run inside the click", () => {
  it("calls signIn before the click handler returns", () => {
    const { mdbase, entry } = fakeMdbase({ kind: "signed_out", notice: null }, { signIn: null, collections: [] });
    render(<CollectionGate mdbase={entry} app={app}>{() => null}</CollectionGate>);
    // Asserted inside the same synchronous callback as the click: the SDK must already have been called.
    act(() => {
      button("Sign in").click();
      expect(mdbase.signIn).toHaveBeenCalledTimes(1);
    });
  });

  it("adds a collection in the click, or straight from the app's own confirm resolving", async () => {
    const { mdbase, entry } = fakeMdbase({ kind: "choosing", lastApproval: null });
    render(<CollectionGate mdbase={entry} app={app}>{() => null}</CollectionGate>);
    act(() => {
      button("Add a collection…").click();
      expect(mdbase.addCollection).toHaveBeenCalledTimes(1);
    });

    const second = fakeMdbase({ kind: "ready", collectionId: A, collection: { collectionId: A, displayName: "Alpha", role: "owner" }, connection: {} as never, rechecking: false, problem: null, unavailableTypes: [] },
      { status: "ready", selectedCollectionId: A });
    let confirm!: (ok: boolean) => void;
    const onBeforeLeave = vi.fn(() => new Promise<boolean>((resolve) => { confirm = resolve; }));
    render(<CollectionSwitcher mdbase={second.entry} app={app} onBeforeLeave={onBeforeLeave} />);
    act(() => switcherTrigger("Alpha").click());
    act(() => button(/Add a collection/).click());
    expect(onBeforeLeave).toHaveBeenCalledWith("add");
    expect(second.mdbase.addCollection).not.toHaveBeenCalled();
    await act(async () => {
      confirm(true);
      // The next microtask: no other await may come between the app's confirm and the Connect window.
      await Promise.resolve();
      expect(second.mdbase.addCollection).toHaveBeenCalledTimes(1);
    });
  });
});

describe("collection trigger name", () => {
  const ready = () => fakeMdbase({ kind: "ready", collectionId: A, collection: { collectionId: A, displayName: "Alpha", role: "owner" }, connection: {} as never, rechecking: false, problem: null, unavailableTypes: [] },
    { status: "ready", selectedCollectionId: A });

  it.each(["full", "compact"] as const)("contains the %s trigger's visible label", (variant) => {
    render(<CollectionSwitcher mdbase={ready().entry} app={app} variant={variant} icon="mark" />);
    const trigger = switcherTrigger("Alpha");

    expect(visibleLabel(trigger)).toMatch(/^Alpha\b/);
    expect(accessibleName(trigger)).toContain(visibleLabel(trigger));
  });

  it("names the icon-only trigger after the current collection", () => {
    render(<CollectionSwitcher mdbase={ready().entry} app={app} variant="icon" />);

    expect(visibleLabel(document.querySelector(".mdbase-collections-trigger")!)).toBe("");
    expect(accessibleName(document.querySelector(".mdbase-collections-trigger")!)).toBe("Switch collection, current: Alpha");
  });
});

describe("SDK storage and Private states", () => {
  it.each((["page", "panel", "switcher"] as const).flatMap((surface) =>
    [undefined, true, false].map((allowPrivate) => ({ surface, allowPrivate }))))("offers one canonical Add on $surface with legacy allowPrivate=$allowPrivate", ({ surface, allowPrivate }) => {
    const { mdbase, entry } = fakeMdbase({ kind: "choosing", lastApproval: null });
    if (surface === "switcher") {
      render(<CollectionSwitcher mdbase={entry} app={app} allowPrivate={allowPrivate} />);
      act(() => button("Choose a collection").click());
    } else render(<CollectionGate mdbase={entry} app={app} layout={surface} allowPrivate={allowPrivate}>{() => null}</CollectionGate>);
    const adds = [...document.querySelectorAll<HTMLButtonElement>("button")].filter((element) => element.textContent?.trim() === "Add a collection…");
    expect(adds).toHaveLength(1);
    expect(() => button("Add a Private collection")).toThrow();
    expect(mdbase.addCollection).not.toHaveBeenCalled();
    act(() => {
      adds[0]!.click();
      expect(mdbase.addCollection).toHaveBeenCalledExactlyOnceWith({ signal: expect.any(AbortSignal) });
    });
  });

  it("still aborts a legacy tracked private add without claiming it settled early", async () => {
    const { entry } = fakeMdbase({ kind: "choosing", lastApproval: null });
    let finish!: () => void;
    const pending = new Promise<void>((resolve) => { finish = resolve; });
    const abort = vi.spyOn(AbortController.prototype, "abort");
    function Host() {
      const ui = useCollectionUi({ mdbase: entry, app });
      return <><button onClick={() => { void ui.actions.track("add_private", () => pending); }}>Tracked add</button>
        <output>{ui.busy ?? "idle"}</output><button onClick={ui.actions.cancel}>Cancel add</button></>;
    }
    try {
      render(<Host />);
      act(() => button("Tracked add").click());
      act(() => button("Cancel add").click());
      expect(abort).toHaveBeenCalledOnce();
      expect((abort.mock.contexts[0] as AbortController).signal.aborted).toBe(true);
      expect(container.querySelector("output")?.textContent).toBe("add_private");
      await act(async () => { finish(); });
      expect(container.querySelector("output")?.textContent).toBe("idle");
    } finally { abort.mockRestore(); }
  });

  it("keeps the deprecated UI action as normal Add, including leave and cancellation guards", () => {
    const { mdbase, entry } = fakeMdbase({ kind: "ready", collectionId: A, collection: { collectionId: A, displayName: "Alpha", role: "owner" }, connection: {} as never, rechecking: false, problem: null, unavailableTypes: [] });
    const before = vi.fn(() => false);
    function Host() {
      const ui = useCollectionUi({ mdbase: entry, app, onBeforeLeave: before });
      expect(ui.actions.addPrivateCollection).toBe(ui.actions.addCollection);
      return <><button onClick={ui.actions.addPrivateCollection}>Legacy add</button><button onClick={ui.actions.cancel}>Cancel add</button></>;
    }
    render(<Host />);
    act(() => button("Legacy add").click());
    expect(before).toHaveBeenCalledWith("add");
    expect(mdbase.addCollection).not.toHaveBeenCalled();
    before.mockReturnValue(true);
    act(() => {
      button("Legacy add").click();
      expect(mdbase.addCollection).toHaveBeenCalledExactlyOnceWith({ signal: expect.any(AbortSignal) });
    });
    const signal = mdbase.addCollection.mock.calls[0]![0]!.signal!;
    expect(signal.aborted).toBe(false);
    act(() => button("Cancel add").click());
    expect(signal.aborted).toBe(true);
  });

  it("uses normal Add in the gesture and renders the SDK computer-approval state", async () => {
    const { mdbase, entry, set } = fakeMdbase({ kind: "choosing", lastApproval: null });
    render(<CollectionGate mdbase={entry} app={app}>{() => null}</CollectionGate>);
    act(() => {
      button("Add a collection…").click();
      expect(mdbase.addCollection).toHaveBeenCalledExactlyOnceWith({ signal: expect.any(AbortSignal) });
    });
    const problem = describeError("device_approval_required")!;
    act(() => set({ phase: { kind: "problem", collectionId: A, problem } }));
    expect(container.textContent).toContain(problem.title);
    expect(container.textContent).toContain(problem.message);
  });

  it("offers normal Add from the ready switcher and obeys the app leave guard", async () => {
    const { mdbase, entry } = fakeMdbase({ kind: "ready", collectionId: A, collection: { collectionId: A, displayName: "Alpha", role: "owner" }, connection: {} as never, rechecking: false, problem: null, unavailableTypes: [] });
    const before = vi.fn(() => false);
    render(<CollectionSwitcher mdbase={entry} app={app} onBeforeLeave={before} />);
    act(() => switcherTrigger("Alpha").click());
    act(() => button("Add a collection…").click());
    expect(before).toHaveBeenCalledWith("add");
    expect(mdbase.addCollection).not.toHaveBeenCalled();
    render(<CollectionSwitcher mdbase={entry} app={app} />);
    act(() => switcherTrigger("Alpha").click());
    act(() => button("Add a collection…").click());
    expect(mdbase.addCollection).toHaveBeenCalledExactlyOnceWith({ signal: expect.any(AbortSignal) });
  });

  it("shows only the SDK save warning and removes it on confirmation", () => {
    const { entry, set } = fakeMdbase({ kind: "ready", collectionId: A, collection: { collectionId: A, displayName: "Alpha", role: "owner" }, connection: {} as never, rechecking: false, problem: null, unavailableTypes: [] }, { sync: { attention: [] } as never });
    render(<CollectionGate mdbase={entry} app={app}>{() => <CollectionSaveWarning />}</CollectionGate>);
    expect(container.querySelector(".mdbase-collections-save-warning")).toBeNull();
    act(() => set({ sync: { attention: ["storage_may_be_evicted"] } as never }));
    expect(container.querySelector(".mdbase-collections-save-warning")?.textContent).toBe(describeError("storage_may_be_evicted")?.message);
    act(() => set({ sync: { attention: [] } as never }));
    expect(container.querySelector(".mdbase-collections-save-warning")).toBeNull();
  });

  it.each(["browser_unsupported", "application_storage_unavailable"])("renders SDK unavailable copy for %s", (code) => {
    const problem = describeError(code)!;
    const { entry } = fakeMdbase({ kind: "unavailable", problem }, { signIn: null });
    render(<CollectionGate mdbase={entry} app={app}>{() => null}</CollectionGate>);
    expect(container.textContent).toContain(problem.title);
    expect(container.textContent).toContain(problem.message);
  });

  it("clears the cancellation notice when the SDK reports a successful later add", () => {
    const { entry, set } = fakeMdbase({ kind: "choosing", lastApproval: { kind: "add", outcome: "closed", collectionId: null } });
    render(<CollectionGate mdbase={entry} app={app}>{() => null}</CollectionGate>);
    expect(container.textContent).toContain("No collection was added.");
    act(() => set({ phase: { kind: "choosing", lastApproval: { kind: "add", outcome: "added", collectionId: A } } }));
    expect(container.textContent).not.toContain("No collection was added.");
  });
});

describe("setup review", () => {
  it.each(["page", "panel"] as const)("uses consecutive %s setup headings without repeating the lead", async (layout) => {
    const { mdbase, entry } = fakeMdbase({ kind: "needs_setup", collectionId: A, collection: { collectionId: A, displayName: "Alpha", role: "owner" } } as MdbasePhase);
    mdbase.setup.plan.mockResolvedValue({ status: "setup", canApply: true, digest: "d", summary: "One readable setup summary.",
      changes: [{ kind: "create", target: "_types/task.md", message: "Add the task type." }],
      conflicts: [{ target: "_types/note.md", message: "Review the note type." }], adoptable: {}, packs: [], staged: [], records: [] } as never);
    await act(async () => root.render(<CollectionGate mdbase={entry} app={app} layout={layout}>{() => null}</CollectionGate>));
    expect(container.querySelector(".mdbase-collections-lead")).toBeNull();
    expect([...container.querySelectorAll(".mdbase-collections-setup-section > :first-child")].map(heading => heading.tagName))
      .toEqual(layout === "page" ? ["H2", "H2"] : ["H3", "H3"]);
    expect(container.querySelector(".mdbase-collections-setup-summary")?.textContent).toBe("One readable setup summary.");
  });

  it("groups repeated identical setup change lines into one bullet with a count", async () => {
    const { mdbase, entry } = fakeMdbase({ kind: "needs_setup", collectionId: A, collection: { collectionId: A, displayName: "Alpha", role: "owner" } } as MdbasePhase);
    mdbase.setup.plan.mockResolvedValue({ status: "setup", canApply: true, digest: "d", summary: "This app will make 5 changes to this collection.",
      changes: [
        { kind: "create", target: "_contracts/a.md", message: "Add the shared format for this app's notes, so other apps can work with them." },
        { kind: "create", target: "_contracts/b.md", message: "Add the shared format for this app's notes, so other apps can work with them." },
        { kind: "create", target: "_contracts/c.md", message: "Add the shared format for this app's notes, so other apps can work with them." },
        { kind: "create", target: "_contracts/d.md", message: "Add the shared format for this app's notes, so other apps can work with them." },
        { kind: "create", target: "_types/task.md", message: "Add the note type for this app." },
      ],
      conflicts: [], adoptable: {}, packs: [], staged: [], records: [] } as never);
    await act(async () => root.render(<CollectionGate mdbase={entry} app={app}>{() => null}</CollectionGate>));
    expect([...container.querySelectorAll(".mdbase-collections-setup-list > li")].map((li) => li.textContent)).toEqual([
      "Add the shared format for this app's notes, so other apps can work with them. (×4)",
      "Add the note type for this app.",
    ]);
  });

  it("plans again by itself while setup is busy elsewhere, instead of stopping at Try again", async () => {
    vi.useFakeTimers();
    try {
      const { mdbase, entry } = fakeMdbase({ kind: "needs_setup", collectionId: A, collection: { collectionId: A, displayName: "Alpha", role: "owner" } } as MdbasePhase, { status: "setup_required", selectedCollectionId: A });
      const plan = { status: "setup", canApply: true, digest: "d", summary: "This app will make 1 change to this collection.", changes: [{ kind: "create", target: "_types/task.md", message: "Add the task type." }],
        conflicts: [], adoptable: {}, packs: [], staged: [], records: [] };
      // Another tab is finishing setup: the SDK reports a transient busy first.
      mdbase.setup.plan.mockRejectedValueOnce(Object.assign(new Error("busy"), { code: "unavailable", reason: "configuration_busy" })).mockResolvedValue(plan as never);
      render(<CollectionGate mdbase={entry} app={app}>{() => null}</CollectionGate>);
      await act(async () => { await Promise.resolve(); });
      expect(() => button("Try again")).toThrow();
      await act(async () => { await vi.advanceTimersByTimeAsync(600); });
      expect(mdbase.setup.plan).toHaveBeenCalledTimes(2);
      expect(container.textContent).toContain("Add the task type.");
      expect(() => button("Try again")).toThrow();
    } finally { vi.useRealTimers(); }
  });

  it("plans again after a failed apply, so the next click never reuses the spent plan", async () => {
    const { mdbase, entry } = fakeMdbase({ kind: "needs_setup", collectionId: A, collection: { collectionId: A, displayName: "Alpha", role: "owner" } } as MdbasePhase, { status: "setup_required", selectedCollectionId: A });
    const plan = (digest: string) => ({ status: "setup", canApply: true, digest, summary: "This app will make 1 change to this collection.", changes: [{ kind: "create", target: "_types/task.md", message: "Add the task type." }],
      conflicts: [], adoptable: {}, packs: [], staged: [], records: [] });
    const first = plan("first"), second = plan("second");
    mdbase.setup.plan.mockResolvedValueOnce(first as never).mockResolvedValueOnce(second as never);
    mdbase.setup.apply.mockRejectedValueOnce(Object.assign(new Error("offline"), { code: "unavailable" })).mockResolvedValueOnce({ outcome: "applied" } as never);
    render(<CollectionGate mdbase={entry} app={app}>{() => null}</CollectionGate>);
    await act(async () => { for (let i = 0; i < 4; i++) await Promise.resolve(); });
    await act(async () => { button("Set up").click(); for (let i = 0; i < 6; i++) await Promise.resolve(); });
    expect(mdbase.setup.plan).toHaveBeenCalledTimes(2);
    // The review and its notice stay on screen while the fresh plan replaces the spent one.
    expect(container.querySelector(".mdbase-collections-spinner")).toBeNull();
    expect(container.querySelector(".mdbase-collections-notice")).not.toBeNull();
    await act(async () => { button("Set up").click(); await Promise.resolve(); });
    expect(mdbase.setup.apply.mock.calls.map(([p]) => p.digest)).toEqual(["first", "second"]);
  });
});

describe("setup review without a way forward", () => {
  const needsSetup = { kind: "needs_setup", collectionId: A, collection: { collectionId: A, displayName: "Alpha", role: "owner" } } as MdbasePhase;
  const base = { digest: "d", changes: [], conflicts: [], adoptable: {}, packs: [], staged: [], records: [] };
  const flush = () => act(async () => { for (let i = 0; i < 4; i++) await Promise.resolve(); });

  it("offers Try again when setup has nothing to apply, re-checking and then planning again", async () => {
    const { mdbase, entry } = fakeMdbase(needsSetup, { status: "setup_required", selectedCollectionId: A });
    mdbase.setup.plan.mockResolvedValue({ ...base, status: "current", canApply: false, summary: "Everything this app needs is already set up." } as never);
    mdbase.assess.mockResolvedValue({} as never);
    render(<CollectionGate mdbase={entry} app={app}>{() => null}</CollectionGate>);
    await flush();
    expect(() => button("Set up")).toThrow();
    expect(() => button("Continue")).toThrow();
    act(() => button("Try again").click());
    await flush();
    expect(mdbase.assess).toHaveBeenCalledTimes(1);
    expect(mdbase.setup.plan).toHaveBeenCalledTimes(2);
  });

  it("shows manual-update copy and a leave-setup exit when no conflict is adoptable", async () => {
    const { mdbase, entry } = fakeMdbase(needsSetup, { status: "setup_required", selectedCollectionId: A });
    mdbase.setup.plan.mockResolvedValue({ ...base, status: "conflict", canApply: false, summary: "Some items can't be set up automatically.",
      conflicts: [{ target: "_contracts/org.example.task/1.0.0.md", message: "The shared format for this app's notes was changed after this app set it up, so it can't be updated automatically." }],
      refusal: { code: "setup_conflict", message: "Some items can't be set up automatically." } } as never);
    render(<CollectionGate mdbase={entry} app={app}>{() => null}</CollectionGate>);
    await flush();
    expect(container.textContent).toContain("Can't update automatically");
    expect(container.textContent).toContain("Needs manual update");
    expect(container.textContent).not.toContain("Setup needs your decision");
    expect(container.textContent).not.toContain("Needs a decision");
    expect(container.textContent).toContain("The shared format for this app's notes was changed after this app set it up");
    expect(container.querySelector(".mdbase-collections-setup-target")?.textContent).toBe("_contracts/org.example.task/1.0.0.md");
    expect(button("Try again")).toBeTruthy();
    expect(button("Keep my files and leave setup")).toBeTruthy();
    expect(button("Choose a different collection")).toBeTruthy();
  });

  it("offers the app's version for a starter note type no upgrade applies to, showing the target path and never only Try again", async () => {
    const { mdbase, entry } = fakeMdbase(needsSetup, { status: "setup_required", selectedCollectionId: A });
    const live = `sha256:${"ab".repeat(32)}`;
    const message = "One item differs from what this app needs. Choose whether to use this app's version to continue.";
    mdbase.setup.plan.mockResolvedValueOnce({ ...base, status: "conflict", canApply: false, summary: message, adoptable: { "_types/task.md": live },
      conflicts: [{ target: "_types/task.md", adoptable: { digest: live },
        message: "Your note type for this app has changes that can't be combined with the version this app needs. You can replace it with this app's version." }],
      refusal: { code: "setup_conflict", message } } as never).mockResolvedValueOnce({ ...base, status: "setup", canApply: true,
      summary: "This app will make 1 change to this collection.", staged: [{ path: "_types/task.md", document: "app's" }],
      changes: [{ kind: "adopt", target: "_types/task.md", message: "Replace the note type for this app with this app's version." }] } as never);
    render(<CollectionGate mdbase={entry} app={app}>{() => null}</CollectionGate>);
    await flush();
    expect(container.textContent).toContain("can't be combined with the version this app needs");
    expect(container.querySelector(".mdbase-collections-setup-target")?.textContent).toBe("_types/task.md");
    expect(() => button("Try again")).toThrow();
    expect(() => button("Set up")).toThrow();
    act(() => button("Use TaskNotes's version").click());
    await flush();
    expect(mdbase.setup.plan).toHaveBeenLastCalledWith(expect.objectContaining({ adopt: { "_types/task.md": live } }));
    expect(container.textContent).toContain("Replace the note type");
    expect(button("Set up")).toBeTruthy();
  });

  it("keeps the files and exits setup without adopting or applying", async () => {
    const { mdbase, entry } = fakeMdbase(needsSetup, { status: "setup_required", selectedCollectionId: A });
    mdbase.setup.plan.mockResolvedValue({ ...base, status: "conflict", canApply: false, summary: "Review setup.",
      conflicts: [{ target: "_types/task.md", message: "Review this type." }], adoptable: { "_types/task.md": "digest" },
      refusal: { code: "setup_conflict", message: "Review setup." } } as never);
    render(<CollectionGate mdbase={entry} app={app}>{() => null}</CollectionGate>);
    await flush();
    act(() => button("Keep my files and leave setup").click());
    await flush();
    expect(mdbase.chooseAnother).toHaveBeenCalledOnce();
    expect(mdbase.setup.apply).not.toHaveBeenCalled();
    expect(mdbase.setup.plan).toHaveBeenCalledTimes(1);
  });

  it("handles mixed adoptable and non-adoptable setup conflicts, showing each target path", async () => {
    const { mdbase, entry } = fakeMdbase(needsSetup, { status: "setup_required", selectedCollectionId: A });
    const live = `sha256:${"cd".repeat(32)}`;
    const message = "Some items can't be set up automatically. Resolve them, then try again.";
    mdbase.setup.plan.mockResolvedValueOnce({ ...base, status: "conflict", canApply: false, summary: message, adoptable: { "_types/task.md": live },
      conflicts: [
        { target: "_types/task.md", adoptable: { digest: live }, message: "This collection already has a note type for this app that differs from the one this app needs. You can replace it with this app's version." },
        { target: "_contracts/org.example.task/1.0.0.md", message: "The shared format for this app's notes was changed after this app set it up, so it can't be updated automatically." },
      ],
      refusal: { code: "setup_conflict", message } } as never).mockResolvedValueOnce({ ...base, status: "conflict", canApply: false, summary: message, adoptable: {},
      changes: [{ kind: "adopt", target: "_types/task.md", message: "Replace the note type for this app with this app's version." }],
      conflicts: [
        { target: "_contracts/org.example.task/1.0.0.md", message: "The shared format for this app's notes was changed after this app set it up, so it can't be updated automatically." },
      ],
      refusal: { code: "setup_conflict", message } } as never);
    render(<CollectionGate mdbase={entry} app={app}>{() => null}</CollectionGate>);
    await flush();
    expect([...container.querySelectorAll(".mdbase-collections-setup-target")].map((el) => el.textContent))
      .toEqual(["_types/task.md", "_contracts/org.example.task/1.0.0.md"]);
    act(() => button("Use TaskNotes's version").click());
    await flush();
    expect(mdbase.setup.plan).toHaveBeenLastCalledWith(expect.objectContaining({ adopt: { "_types/task.md": live } }));
    expect([...container.querySelectorAll(".mdbase-collections-setup-target")].map((el) => el.textContent))
      .toEqual(["_contracts/org.example.task/1.0.0.md"]);
    expect(button("Try again")).toBeTruthy();
  });

  it("plans again quietly when readiness settles after a change, keeping the review on screen", async () => {
    const { mdbase, entry, set } = fakeMdbase(needsSetup, { status: "setup_required", selectedCollectionId: A });
    const stuck = { ...base, status: "current", canApply: false, summary: "Everything this app needs is already set up." };
    const upgrade = { ...base, status: "setup", canApply: true, summary: "This app will make 1 change to this collection.",
      changes: [{ kind: "update", target: "_types/task.md", message: "Update the note type for this app." }] };
    let resolve: (plan: unknown) => void = () => {};
    mdbase.setup.plan.mockResolvedValueOnce(stuck as never).mockImplementationOnce(() => new Promise((r) => { resolve = r; }) as never);
    render(<CollectionGate mdbase={entry} app={app}>{() => null}</CollectionGate>);
    await flush();
    const readiness = mdbase.getSnapshot().readiness;
    act(() => set({ readiness: { ...readiness, checking: true } }));
    act(() => set({ readiness: { ...readiness, checking: false } }));
    await flush();
    expect(mdbase.setup.plan).toHaveBeenCalledTimes(2);
    // The earlier review stays while the new plan is read.
    expect(container.querySelector(".mdbase-collections-spinner")).toBeNull();
    expect(button("Try again")).toBeTruthy();
    await act(async () => { resolve(upgrade); await Promise.resolve(); });
    expect(container.textContent).toContain("Update the note type for this app.");
    expect(button("Set up")).toBeTruthy();
  });
});

describe("blocked screen", () => {
  it("shows the problem with its fix inside, collections never as actions, and navigation in the footer", () => {
    const { mdbase, entry } = fakeMdbase({
      kind: "problem", collectionId: A,
      problem: { key: "access_removed", title: "You no longer have access", message: "You were removed from this collection.", action: "approve", actionLabel: "Approve", retryAfterMs: null, updateUrl: null, severity: "warning", transient: false, code: "forbidden", developerMessage: "internal detail" },
    }, { status: "blocked", selectedCollectionId: A, collections: [{ collectionId: A, displayName: "[test] A collection with a long name", role: "owner" }] });
    render(<CollectionGate mdbase={entry} app={app}>{() => null}</CollectionGate>);

    expect(container.querySelector("h1")?.textContent).toBe("Can't open [test] A collection with a long name");
    const alert = container.querySelector("[role=alert]")!;
    expect(alert.textContent).toContain("You no longer have access");
    expect(alert.querySelector("button")?.textContent).toBe("Approve");
    expect(container.textContent).not.toMatch(/Welcome back|Other collections|internal detail/);
    expect(container.querySelector(".mdbase-collections-list")).toBeNull();
    const footer = container.querySelector("footer")!;
    expect(alert.compareDocumentPosition(footer) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(footer.textContent).toContain("Choose a different collection");
    expect(footer.textContent).toContain("Signed in as ada@example.com");

    act(() => alert.querySelector("button")!.click());
    expect(mdbase.approve).toHaveBeenCalledWith(A, expect.anything());
  });
});

describe("switcher signed-out extra", () => {
  it("shows the app's signed-out extra under Sign in, and not once signed in", () => {
    const extra = <a href="https://self-hosted.example">Connect to your own server</a>;
    const { entry } = fakeMdbase({ kind: "signed_out", notice: null }, { signIn: null, collections: [] });
    render(<CollectionSwitcher mdbase={entry} app={app} signedOutExtra={extra} />);
    act(() => document.querySelector<HTMLElement>(".mdbase-collections-trigger")!.click());
    const dialog = document.querySelector("[role=dialog]")!;
    const link = [...dialog.querySelectorAll("a")].find((a) => a.textContent === "Connect to your own server");
    expect(link?.getAttribute("href")).toBe("https://self-hosted.example");
    expect(button("Sign in").compareDocumentPosition(link!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    render(null);

    const signedIn = fakeMdbase({ kind: "ready", collectionId: B, collection: { collectionId: B, displayName: "Beta", role: "editor" }, connection: {} as never, rechecking: false, problem: null, unavailableTypes: [] },
      { status: "ready", selectedCollectionId: B });
    render(<CollectionSwitcher mdbase={signedIn.entry} app={app} signedOutExtra={extra} />);
    act(() => switcherTrigger("Beta").click());
    expect(document.querySelector("[role=dialog]")!.textContent).not.toContain("Connect to your own server");
  });
});

describe("switcher keyboard", () => {
  it("keeps arrow and End navigation inside an open collection row menu", () => {
    const { entry } = fakeMdbase({ kind: "choosing", lastApproval: null });
    render(<CollectionSwitcher mdbase={entry} app={app} allowDelete />);
    act(() => button("Choose a collection").click());
    const row = document.querySelector<HTMLElement>("[role=radio]")!;
    key(row, "ArrowRight");
    const more = document.activeElement as HTMLButtonElement;
    expect(more.className).toBe("mdbase-collections-more");
    act(() => more.click());
    const items = [...document.querySelectorAll<HTMLElement>("[role=menuitem]")];
    expect(document.activeElement).toBe(items[0]);
    key(items[0]!, "ArrowDown");
    expect(document.activeElement).toBe(items[1]);
    key(items[1]!, "Home");
    expect(document.activeElement).toBe(items[0]);
    key(items[0]!, "End");
    expect(document.activeElement).toBe(items[1]);
  });

  it("opens on the current collection, moves with arrows, switches on Enter-click and closes on Escape", () => {
    const { mdbase, entry } = fakeMdbase({ kind: "ready", collectionId: B, collection: { collectionId: B, displayName: "Beta", role: "editor" }, connection: {} as never, rechecking: false, problem: null, unavailableTypes: [] },
      { status: "ready", selectedCollectionId: B });
    render(<CollectionSwitcher mdbase={entry} app={app} />);
    const trigger = switcherTrigger("Beta");
    expect(trigger.getAttribute("aria-haspopup")).toBe("dialog");

    act(() => trigger.click());
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    expect(document.getElementById(document.querySelector("[role=dialog]")!.getAttribute("aria-labelledby")!)?.textContent).toBe("Collections");
    const radios = [...document.querySelectorAll<HTMLElement>("[role=radio]")];
    expect(radios.map((radio) => radio.getAttribute("aria-checked"))).toEqual(["true", "false", "false"]);
    expect(document.activeElement).toBe(radios[0]);
    expect(radios.map((radio) => radio.tabIndex)).toEqual([0, -1, -1]);

    key(radios[0]!, "ArrowDown");
    expect(document.activeElement).toBe(radios[1]);
    key(radios[1]!, "End");
    expect(document.activeElement).toBe(radios[2]);
    key(radios[2]!, "ArrowDown");
    expect(document.activeElement).toBe(radios[0]);

    key(document.activeElement!, "Escape");
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    expect(document.activeElement).toBe(trigger);

    act(() => trigger.click());
    act(() => button(/Gamma/).click());
    expect(mdbase.select).toHaveBeenCalledWith(C, expect.anything());
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
  });
});

describe("controlled switcher", () => {
  const ready = () => fakeMdbase({ kind: "ready", collectionId: B, collection: { collectionId: B, displayName: "Beta", role: "editor" }, connection: {} as never, rechecking: false, problem: null, unavailableTypes: [] },
    { status: "ready", selectedCollectionId: B });

  it("renders the panel while open, and asks to close on Escape and after switching", () => {
    const { mdbase, entry } = ready();
    const onOpenChange = vi.fn();
    render(<CollectionSwitcher mdbase={entry} app={app} open onOpenChange={onOpenChange} />);
    const trigger = switcherTrigger("Beta");
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    expect(document.getElementById(document.querySelector("[role=dialog]")!.getAttribute("aria-labelledby")!)?.textContent).toBe("Collections");

    key(document.activeElement!, "Escape");
    expect(onOpenChange).toHaveBeenLastCalledWith(false);
    // Still open: the app owns the state.
    expect(document.querySelector("[role=dialog]")).not.toBeNull();

    onOpenChange.mockClear();
    act(() => button(/Gamma/).click());
    expect(mdbase.select).toHaveBeenCalledWith(C, expect.anything());
    expect(onOpenChange).toHaveBeenCalledExactlyOnceWith(false);

    render(<CollectionSwitcher mdbase={entry} app={app} open={false} onOpenChange={onOpenChange} />);
    expect(document.querySelector("[role=dialog]")).toBeNull();
    onOpenChange.mockClear();
    act(() => trigger.click());
    expect(onOpenChange).toHaveBeenCalledExactlyOnceWith(true);
    expect(document.querySelector("[role=dialog]")).toBeNull();
  });

  it("keeps its own state when uncontrolled, and reports each change", () => {
    const { entry } = ready();
    const onOpenChange = vi.fn();
    render(<CollectionSwitcher mdbase={entry} app={app} onOpenChange={onOpenChange} />);
    const trigger = switcherTrigger("Beta");
    act(() => trigger.click());
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    expect(onOpenChange).toHaveBeenLastCalledWith(true);
    act(() => trigger.click());
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    expect(onOpenChange).toHaveBeenLastCalledWith(false);
    expect(onOpenChange).toHaveBeenCalledTimes(2);
  });

  it("has no trigger with variant none, and returns focus to the app's anchor", () => {
    const { entry } = ready();
    const anchorRef = { current: null as HTMLButtonElement | null };
    function Host() {
      const [open, setOpen] = useState(false);
      return <>
        <button ref={anchorRef} type="button" onClick={() => setOpen(true)}>More</button>
        <CollectionSwitcher mdbase={entry} app={app} variant="none" anchorRef={anchorRef} open={open} onOpenChange={setOpen} />
      </>;
    }
    render(<Host />);
    expect(container.querySelector(".mdbase-collections-trigger")).toBeNull();

    act(() => anchorRef.current!.click());
    expect(document.querySelector("[role=dialog]")).not.toBeNull();
    expect(document.activeElement?.getAttribute("role")).toBe("radio");
    // The anchor counts as inside the popover, so the app's own focus handling doesn't close it.
    act(() => { anchorRef.current!.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true })); });
    expect(document.querySelector("[role=dialog]")).not.toBeNull();

    key(document.activeElement!, "Escape");
    expect(document.querySelector("[role=dialog]")).toBeNull();
    expect(document.activeElement).toBe(anchorRef.current);
  });

  it("opens the shared modal on narrow screens with variant none, and closes back to the anchor", () => {
    const { entry } = ready();
    vi.stubGlobal("matchMedia", (query: string) => ({ matches: true, media: query, addEventListener: () => {}, removeEventListener: () => {} }));
    try {
      const anchor = document.createElement("button");
      document.body.append(anchor);
      const onOpenChange = vi.fn();
      render(<CollectionSwitcher mdbase={entry} app={app} variant="none" anchorRef={{ current: anchor }} open onOpenChange={onOpenChange} />);
      const sheet = document.querySelector("dialog.mdbase-collections-switcher-dialog");
      expect(sheet).not.toBeNull();
      expect(document.activeElement?.getAttribute("aria-checked")).toBe("true");
      act(() => button("Close").click());
      expect(onOpenChange).toHaveBeenCalledExactlyOnceWith(false);
      expect(document.activeElement).toBe(anchor);
      anchor.remove();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("returns focus to the anchor after a row dialog opened from a trigger-less switcher", () => {
    const { entry } = ready();
    const anchor = document.createElement("button");
    document.body.append(anchor);
    const anchorRef = { current: anchor };
    const section: CollectionSection = {
      id: "private", title: "Private collections", onSelect: vi.fn(),
      items: [{ id: "p1", name: "Journal", actions: [
        { id: "delete", label: "Delete collection…", danger: true, onSelect: (_item, { confirmDelete }) => confirmDelete() },
      ] }],
    };
    const onOpenChange = vi.fn();
    render(<CollectionSwitcher mdbase={entry} app={app} variant="none" anchorRef={anchorRef} open onOpenChange={onOpenChange} sections={[section]} />);
    act(() => button("More for Journal").click());
    act(() => button("Delete collection…").click());
    expect(onOpenChange).toHaveBeenLastCalledWith(false);
    render(<CollectionSwitcher mdbase={entry} app={app} variant="none" anchorRef={anchorRef} open={false} onOpenChange={onOpenChange} sections={[section]} />);
    const dialog = document.querySelector("dialog")!;
    expect(dialog.textContent).toContain("Delete Journal?");
    act(() => button("Cancel").click());
    expect(document.querySelector("dialog")).toBeNull();
    expect(document.activeElement).toBe(anchor);
    anchor.remove();
  });
});

describe("Private collections", () => {
  it("marks a Private row, visibly and in its accessible name, in the switcher and the chooser", () => {
    const P = "44444444-4444-4444-8444-444444444444";
    const collections = [
      { collectionId: A, displayName: "Alpha", role: "owner" },
      { collectionId: P, displayName: "Home notes", role: "owner", kind: "private" },
    ];
    const ready = { kind: "ready", collectionId: P, collection: collections[1], connection: {} as never, rechecking: false, problem: null, unavailableTypes: [] } as unknown as MdbasePhase;
    const { entry } = fakeMdbase(ready, { status: "ready", selectedCollectionId: P, collections } as unknown as Partial<MdbaseSnapshot>);
    render(<CollectionSwitcher mdbase={entry} app={app} />);
    act(() => switcherTrigger("Home notes").click());
    const [privateRow, hostedRow] = [...document.querySelectorAll<HTMLElement>("[role=radio]")];
    // The word is text in the radio (its accessible name), not hidden and not colour alone.
    expect(privateRow!.querySelector(".mdbase-collections-row-name")?.textContent).toBe("Home notes Private");
    expect(privateRow!.querySelector(".mdbase-collections-private")?.closest("[aria-hidden]")).toBeNull();
    expect(privateRow!.querySelector(".mdbase-collections-private svg")?.getAttribute("aria-hidden")).toBe("true");
    expect(hostedRow!.querySelector(".mdbase-collections-row-name")?.textContent).toBe("Alpha");
    expect(hostedRow!.textContent).not.toContain("Private");
    expect(document.querySelector(".mdbase-collections-switcher-current")?.textContent).toContain("Private");

    act(() => root.unmount());
    root = createRoot(container);
    const choosing = fakeMdbase({ kind: "choosing", lastApproval: null } as unknown as MdbasePhase, { collections } as unknown as Partial<MdbaseSnapshot>);
    render(<CollectionGate mdbase={choosing.entry} app={app}>{() => null}</CollectionGate>);
    expect(button(/Home notes/).textContent).toContain("Private");
    expect(button(/Alpha/).textContent).not.toContain("Private");
  });
});

describe("sign out", () => {
  it("asks before losing unsaved changes, with the SDK's copy", async () => {
    const { mdbase, entry } = fakeMdbase({ kind: "choosing", lastApproval: null });
    mdbase.signOut.mockImplementationOnce(() => Promise.reject(Object.assign(new Error("pending"), { code: "conflict", reason: "sign_out_pending_writes" })));
    render(<CollectionGate mdbase={entry} app={app}>{() => null}</CollectionGate>);
    await act(async () => { button("Sign out").click(); });
    const dialog = document.querySelector("dialog")!;
    expect(dialog.textContent).toContain("Changes are still saving");
    await act(async () => button("Sign out anyway").click());
    expect(mdbase.signOut).toHaveBeenLastCalledWith(expect.objectContaining({ discard: true }));
  });
});

describe("auto start", () => {
  it("starts a front door that hasn't started, once across gates, and not when off or already started", () => {
    const { mdbase, entry } = fakeMdbase({ kind: "starting" }, { status: "not_started", signIn: null });
    render(<StrictMode>
      <CollectionGate mdbase={entry} app={app}>{() => null}</CollectionGate>
      <CollectionGate mdbase={entry} app={app}>{() => null}</CollectionGate>
    </StrictMode>);
    expect(mdbase.start).toHaveBeenCalledTimes(1);

    const off = fakeMdbase({ kind: "starting" }, { status: "not_started", signIn: null });
    render(<CollectionGate mdbase={off.entry} app={app} autoStart={false}>{() => null}</CollectionGate>);
    const started = fakeMdbase({ kind: "choosing", lastApproval: null });
    render(<CollectionGate mdbase={started.entry} app={app}>{() => null}</CollectionGate>);
    expect(off.mdbase.start).not.toHaveBeenCalled();
    expect(started.mdbase.start).not.toHaveBeenCalled();
  });
});

describe("delete outcome", () => {
  it("directs relay collection owners to the owning computer and keeps deletion available for installation collections", () => {
    const { mdbase, entry } = fakeMdbase({ kind: "choosing", lastApproval: null }, {
      collections: [
        { collectionId: A, displayName: "Relay notes", role: "owner", kind: "private" },
        { collectionId: B, displayName: "Shared relay notes", role: "editor", kind: "private" },
        { collectionId: C, displayName: "Cloud notes", role: "owner" },
      ],
    });
    render(<CollectionGate mdbase={entry} app={app} allowDelete>{() => null}</CollectionGate>);
    act(() => button("More for Relay notes").click());
    act(() => button("Delete collection…").click());
    const guidance = document.querySelector("dialog")!;
    expect(guidance.textContent).toContain("To delete this Private collection, use the mdbase CLI on the computer that holds it.");
    expect(guidance.querySelector("input")).toBeNull();
    expect(mdbase.deleteCollection).not.toHaveBeenCalled();
    act(() => button("Close").click());
    act(() => button("More for Shared relay notes").click());
    expect(document.querySelector('[role="menuitem"].is-danger')).toBeNull();
    expect(document.querySelector('[role="menu"]')?.textContent).not.toContain("Delete collection");
    key(document.activeElement!, "Escape");
    act(() => button("More for Cloud notes").click());
    act(() => button("Delete collection…").click());
    expect(document.querySelector("dialog")?.textContent).toContain("Delete Cloud notes?");
    expect(document.querySelector("dialog input")).not.toBeNull();
  });

  function Host({ entry, onClose }: { entry: Mdbase; onClose: (outcome: DeleteCollectionOutcome) => void }) {
    const ui = useCollectionUi({ mdbase: entry, app });
    return <DeleteCollectionDialog ui={ui} collection={{ id: A, name: "Alpha" }} onClose={onClose} />;
  }
  const typeName = () => act(() => {
    const input = document.querySelector<HTMLInputElement>("dialog input")!;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "Alpha");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });

  it("reports failed after a refused delete, and deleted after one that worked", async () => {
    const { mdbase, entry } = fakeMdbase({ kind: "choosing", lastApproval: null });
    const onClose = vi.fn();
    mdbase.deleteCollection.mockImplementationOnce(() => Promise.reject(Object.assign(new Error("no"), { code: "forbidden" })));
    render(<Host entry={entry} onClose={onClose} />);
    expect(document.activeElement).toBe(document.querySelector("dialog input"));
    expect((button("Delete collection") as HTMLButtonElement).disabled).toBe(true);
    typeName();
    await act(async () => { button("Delete collection").click(); });
    act(() => button("Cancel").click());
    expect(onClose).toHaveBeenLastCalledWith("failed");

    mdbase.deleteCollection.mockImplementationOnce(() => Promise.resolve(entry.getSnapshot()));
    render(<Host key="again" entry={entry} onClose={onClose} />);
    typeName();
    await act(async () => { button("Delete collection").click(); });
    expect(onClose).toHaveBeenLastCalledWith("deleted");
  });
});

describe("app slots", () => {
  const privateSection = (onSelect = vi.fn(), onClose = vi.fn(), current = false): CollectionSection => ({
    id: "private", title: "Private collections", onSelect, onClose,
    items: [{ id: "p1", name: "Journal", detail: "On this device", current }],
  });

  it("puts app actions in the footer on every screen but signed out, and lists app sections", () => {
    const { entry } = fakeMdbase({ kind: "choosing", lastApproval: null });
    const onSelect = vi.fn();
    render(<CollectionGate mdbase={entry} app={app} extraActions={(view) => <a href="#help">Help for {view.kind}</a>} sections={[privateSection(onSelect)]}>{() => null}</CollectionGate>);
    expect(container.querySelector("footer")?.textContent).toContain("Help for choosing");
    const section = container.querySelector("[data-section=private]")!;
    expect(section.querySelector("h2")?.textContent).toBe("Private collections");
    expect(section.textContent).toContain("On this device");
    act(() => button(/Journal/).click());
    expect(onSelect).toHaveBeenCalledWith(expect.objectContaining({ id: "p1" }));
  });

  it("renders an open app collection in place of the gate, with a way back to the list", () => {
    const { mdbase, entry } = fakeMdbase({ kind: "choosing", lastApproval: null });
    const onClose = vi.fn();
    let back!: () => void;
    render(<CollectionGate mdbase={entry} app={app} sections={[privateSection(vi.fn(), onClose, true)]}
      renderAppCollection={(item, context) => { back = context.chooseAnother; return <p id="app">{item.name} open</p>; }}>{() => null}</CollectionGate>);
    expect(container.querySelector("#app")?.textContent).toBe("Journal open");
    expect(container.querySelector(".mdbase-collections-gate")).toBeNull();
    act(() => back());
    expect(onClose).toHaveBeenCalledWith(expect.objectContaining({ id: "p1" }));
    expect(mdbase.chooseAnother).not.toHaveBeenCalled();
  });

  it("shows app sections, row details and the collection's mark in the switcher", () => {
    const { mdbase, entry } = fakeMdbase({ kind: "ready", collectionId: B, collection: { collectionId: B, displayName: "Beta", role: "editor" }, connection: {} as never, rechecking: false, problem: null, unavailableTypes: [] },
      { status: "ready", selectedCollectionId: B });
    const onSelect = vi.fn();
    render(<CollectionSwitcher mdbase={entry} app={app} icon="mark" sections={[privateSection(onSelect)]} rowDetail={(row) => `Detail ${row.entry.collectionId.slice(0, 2)}`} />);
    const trigger = switcherTrigger("Beta");
    expect(trigger.querySelector(".mdbase-collections-mark")?.textContent).toBe("B");
    act(() => trigger.click());
    expect(document.querySelector("[role=dialog]")?.textContent).toContain("Detail 22");
    const groups = [...document.querySelectorAll("[role=radiogroup]")];
    expect(groups.map((group) => group.getAttribute("aria-labelledby") && document.getElementById(group.getAttribute("aria-labelledby")!)?.textContent))
      .toEqual(["Your collections", "Private collections"]);
    act(() => button(/Journal/).click());
    expect(onSelect).toHaveBeenCalledTimes(1);
    expect(mdbase.select).not.toHaveBeenCalled();
  });
});

describe("section item actions", () => {
  const withActions = (rename = vi.fn(), onDeleted = vi.fn()): CollectionSection => ({
    id: "private", title: "Private collections", onSelect: vi.fn(),
    items: [{ id: "p1", name: "Journal", actions: [
      { id: "rename", label: "Rename…", onSelect: rename },
      { id: "archive", label: "Archive", onSelect: vi.fn(), disabled: true },
      { id: "delete", label: "Delete collection…", danger: true, onSelect: (_item, { confirmDelete }) => confirmDelete(onDeleted) },
    ] }],
  });

  it("shows the row menu with roles, moves by keyboard and returns focus on Escape", () => {
    const { entry } = fakeMdbase({ kind: "choosing", lastApproval: null });
    const rename = vi.fn();
    render(<CollectionGate mdbase={entry} app={app} sections={[withActions(rename)]}>{() => null}</CollectionGate>);
    const more = button("More for Journal");
    expect(more.getAttribute("aria-haspopup")).toBe("menu");
    act(() => more.click());
    expect(more.getAttribute("aria-expanded")).toBe("true");
    const items = [...document.querySelectorAll<HTMLButtonElement>("[role=menu] [role=menuitem]")];
    expect(items.map((item) => item.textContent)).toEqual(["Rename…", "Archive", "Delete collection…"]);
    expect(items.map((item) => item.classList.contains("is-danger"))).toEqual([false, false, true]);
    expect(items[1]!.disabled).toBe(true);
    expect(document.activeElement).toBe(items[0]);
    key(items[0]!, "ArrowDown");
    expect(document.activeElement).toBe(items[2]);
    key(document.activeElement!, "Escape");
    expect(more.getAttribute("aria-expanded")).toBe("false");
    expect(document.activeElement).toBe(more);

    act(() => more.click());
    act(() => button("Rename…").click());
    expect(rename).toHaveBeenCalledWith(expect.objectContaining({ id: "p1" }), expect.anything());
    expect(document.activeElement).toBe(more);
  });

  it("reaches the menu from a switcher row with ArrowRight, and a danger action asks before deleting", async () => {
    const { mdbase, entry } = fakeMdbase({ kind: "ready", collectionId: B, collection: { collectionId: B, displayName: "Beta", role: "editor" }, connection: {} as never, rechecking: false, problem: null, unavailableTypes: [] },
      { status: "ready", selectedCollectionId: B });
    const onDeleted = vi.fn();
    render(<CollectionSwitcher mdbase={entry} app={app} sections={[withActions(vi.fn(), onDeleted)]} />);
    act(() => switcherTrigger("Beta").click());
    const row = button(/Journal/);
    key(row, "ArrowRight");
    expect(document.activeElement).toBe(button("More for Journal"));
    act(() => button("More for Journal").click());
    act(() => button("Delete collection…").click());

    expect(mdbase.deleteCollection).not.toHaveBeenCalled();
    const dialog = document.querySelector("dialog")!;
    expect(dialog.textContent).toContain("Delete Journal?");
    mdbase.deleteCollection.mockImplementationOnce(() => Promise.resolve(entry.getSnapshot()));
    act(() => {
      const input = dialog.querySelector<HTMLInputElement>("input")!;
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "Journal");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => { button("Delete collection").click(); });
    expect(mdbase.deleteCollection).toHaveBeenCalledWith("p1", { confirmName: "Journal" });
    expect(onDeleted).toHaveBeenCalledWith("deleted");
    expect(document.querySelector("dialog")).toBeNull();
    expect(document.activeElement).toBe(switcherTrigger("Beta"));
  });
});

describe("styles", () => {
  it("suppresses only noninteractive heading outlines and retains control focus-visible rings", () => {
    const css = readFileSync(join(import.meta.dirname, "../../css/collections.css"), "utf8");
    expect(css).toContain('@import "./tokens.css";');
    expect(css).toContain('@import "./controls.css";');
    expect(css).toMatch(/:is\(h1, h2\)\.mdbase-collections-heading\[tabindex="-1"\]:focus,\s*:is\(h1, h2\)\.mdbase-collections-visually-hidden\[tabindex="-1"\]:focus\s*\{\s*outline: none;/);
    expect(css).not.toMatch(/\.mdbase-collections-heading:focus-visible/);
    expect(css).toMatch(/\.mdbase-collections-button:focus-visible,[\s\S]*?\.mdbase-collections-field:focus-visible\s*\{\s*outline: var\(--focus-ring\);/);
  });

  it("defines every collections class the components use", () => {
    const css = readFileSync(join(import.meta.dirname, "../../css/collections.css"), "utf8");
    const used = new Set<string>();
    for (const file of readdirSync(import.meta.dirname).filter((name) => name.endsWith(".tsx") && !name.endsWith(".test.tsx"))) {
      for (const match of readFileSync(join(import.meta.dirname, file), "utf8").matchAll(/mdbase-collections-[a-z-]+/g)) used.add(match[0]);
    }
    const missing = [...used].filter((name) => name !== "mdbase-collections-hue" && !css.includes(`.${name}`));
    expect(missing).toEqual([]);
  });
});

describe("waiting for the mdbase window", () => {
  const authorizing = (purpose: "sign_in" | "add") => fakeMdbase({ kind: "authorizing", purpose, collectionId: null } as MdbasePhase,
    { status: "authorizing", ...(purpose === "sign_in" ? { signIn: null } : {}) } as Partial<MdbaseSnapshot>);

  it("always offers Cancel, which asks the SDK to stop waiting even when this page did not start the sign-in", async () => {
    const fixture = authorizing("add"), cancelAuthorization = vi.fn((_options?: { readonly signal?: AbortSignal }) => new Promise<MdbaseSnapshot>(() => {}));
    Object.assign(fixture.mdbase, { cancelAuthorization });
    await act(async () => root.render(<CollectionGate mdbase={fixture.entry} app={app} autoStart={false}>{() => null}</CollectionGate>));
    await act(async () => button("Cancel").click());
    expect(cancelAuthorization).toHaveBeenCalledExactlyOnceWith({ signal: expect.any(AbortSignal) });
    expect(button("Cancel").getAttribute("aria-disabled")).toBe("true");
  });

  it("offers Continue without connecting when signing in from work before connecting", async () => {
    const fixture = authorizing("sign_in"), cancelAuthorization = vi.fn((_options?: { readonly signal?: AbortSignal }) => new Promise<MdbaseSnapshot>(() => {}));
    const pending = () => new Promise<never>(() => {});
    Object.assign(fixture.mdbase, { cancelAuthorization, unsynced: { open: pending, planTransfer: pending, transfer: pending, discard: pending } });
    await act(async () => root.render(<CollectionGate mdbase={fixture.entry} app={app} unsynced autoStart={false}>{() => null}</CollectionGate>));
    expect(() => button("Cancel")).toThrow();
    await act(async () => button("Continue without connecting").click());
    expect(cancelAuthorization).toHaveBeenCalledOnce();
  });

  it("on an SDK without cancelAuthorization, offers Cancel only while its own call runs", async () => {
    const fixture = authorizing("sign_in");
    await act(async () => root.render(<CollectionGate mdbase={fixture.entry} app={app} autoStart={false}>{() => null}</CollectionGate>));
    expect(() => button("Cancel")).toThrow();
    await act(async () => button("Open the mdbase window again").click());
    expect(fixture.mdbase.signIn).toHaveBeenCalledOnce();
    await act(async () => button("Cancel").click());
    expect((fixture.mdbase.signIn.mock.calls[0] as unknown[])[0]).toMatchObject({ signal: { aborted: true } });
  });
});

it("retires row confirmations and replaces notices as the connection changes", () => {
  const choosing = { kind: "choosing", lastApproval: null } as const;
  const { entry, set, mdbase } = fakeMdbase(choosing);
  render(<CollectionGate mdbase={entry} app={app} autoStart={false}>{() => <article>Open collection</article>}</CollectionGate>);
  const more = button("More for Alpha");
  key(more, "ArrowDown");
  expect(more.getAttribute("aria-expanded")).toBe("true");
  const remove = document.querySelector<HTMLButtonElement>('[role="menuitem"]')!;
  expect(remove.textContent).toBe("Remove from this list");
  act(() => remove.click());
  expect(document.querySelector("dialog[open]")).not.toBeNull();

  const ready = { kind: "ready", collectionId: A, collection: { collectionId: A, displayName: "Alpha", role: "owner" },
    connection: {} as never, rechecking: false, problem: null, unavailableTypes: [] } as const;
  const offline = describeError({ state: "unavailable", reason: "device_offline" })!;
  const phases: MdbasePhase[] = [
    { kind: "opening", collectionId: A, displayName: "Alpha", slow: false },
    ready, { ...ready, problem: offline },
    { kind: "needs_approval", collectionId: A, displayName: "Alpha", declined: false },
    ...["access_removed", "unavailable", "device_approval_required"].map(code => ({
      kind: "problem" as const, collectionId: A, problem: describeError(code)!,
    })),
    choosing,
  ];
  // Each seeded pass visits every phase on the same mounted gate.
  let seed = 37;
  for (let pass = 0; pass < 3; pass++) {
    const order = phases.map(phase => ({ phase, rank: seed = (seed * 48271) % 2147483647 }));
    for (const { phase } of order.sort((a, b) => a.rank - b.rank)) {
      act(() => set({ phase }));
      expect(document.querySelector("dialog[open]")).toBeNull();
      expect(container.querySelector("main")?.dataset.phase).toBe(phase.kind === "ready" ? undefined : phase.kind);
      expect(Boolean(container.querySelector("article"))).toBe(phase.kind === "ready");
      const problem = phase.kind === "ready" || phase.kind === "problem" ? phase.problem : null;
      const notices = container.querySelectorAll(".mdbase-collections-notice");
      expect(notices).toHaveLength(problem ? 1 : 0);
      if (problem) {
        expect(notices[0]?.textContent).toContain(problem.title);
        expect(notices[0]?.getAttribute("role")).toBe(problem.transient || problem.severity === "info" ? "status" : "alert");
      }
    }
  }
  expect(mdbase.forget).not.toHaveBeenCalled();
});

it("does not reopen the ready panel's confirmation after reconnecting", () => {
  const ready: MdbasePhase = { kind: "ready", collectionId: A, collection: { collectionId: A, displayName: "Alpha", role: "owner" },
    connection: {} as never, rechecking: false, problem: null, unavailableTypes: [] };
  const { entry, set } = fakeMdbase(ready, { selectedCollectionId: A, status: "ready" });
  render(<CollectionPanel mdbase={entry} app={app} autoStart={false} />);
  act(() => button("More for Beta").click());
  act(() => button("Remove from this list").click());
  expect(document.querySelector("dialog[open]")).not.toBeNull();
  act(() => set({ phase: { kind: "opening", collectionId: A, displayName: "Alpha", slow: false } }));
  act(() => set({ phase: ready }));
  expect(document.querySelector("dialog[open]")).toBeNull();
  expect(button("More for Beta").getAttribute("aria-expanded")).toBe("false");
});
