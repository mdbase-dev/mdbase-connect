import React, { useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import { AnchoredPopover } from "../dist/AnchoredPopover.js";
import { AppSwitcher } from "../dist/AppSwitcher.js";
import { CollectionGate, CollectionSwitcher } from "../dist/collections.js";
import { Dialog } from "../dist/Dialog.js";
import { Menu, useMenuTrigger } from "../dist/Menu.js";
import { ConfirmAction } from "../../ui/dist/confirm-action.js";

const params = new URLSearchParams(location.search);
const size = Number(params.get("size") ?? 8);
const state = params.get("state");
const collections = Array.from({ length: size }, (_, index) => ({
  collectionId: String(index),
  displayName: index % 5 === 0 ? "Shared notes" : `Collection ${index}`,
  role: "owner",
  ...(index % 11 === 2 && { kind: "private" }),
}));
const target = collections[0];
const snapshot = {
  phase: state === "setup"
    ? { kind: "needs_setup", collectionId: target.collectionId, collection: target }
    : { kind: "choosing", lastApproval: null },
  status: "unselected",
  collections,
  problem: null,
  selectedCollectionId: null,
  signIn: { state: "paired", accountEmail: "ada@example.com" },
  readiness: { checking: false, assessment: null, problem: null, facets: {} },
  selection: {
    state: "none", problem: null, usable: null,
    requested: { collectionId: target.collectionId, source: "none", displayName: target.displayName, approved: false },
  },
  links: { account: "#account", manageAccess: "#access" },
};

const app = { name: "Reader" };
const pending = () => new Promise(() => {});
const mdbase = {
  getSnapshot: () => snapshot,
  subscribe: () => () => {},
  assess: pending, select: pending, signIn: pending, addCollection: pending,
  setup: {
    plan: async () => ({
      status: "conflict", canApply: false, summary: "Review changes before applying", adoptable: {},
      changes: collections.map(({ collectionId }) => ({ kind: "add", target: `type/${collectionId}`, message: "Add a note type" })),
      conflicts: collections.map(({ collectionId }) => ({
        target: `_types/note-${collectionId}.md`,
        message: Number(collectionId) % 11 === 0
          ? "Your note type and the app type differ. Review the shared format before applying changes to this collection."
          : "Your note type and the app type differ.",
      })),
    }),
  },
};
const rowDetail = (row) => row.private ? "Private workspace detail" : null;

function Shell() {
  const menu = useMenuTrigger();
  const anchor = useRef(null);
  const dialogTrigger = useRef(null);
  const region = useRef(null);
  const [popover, setPopover] = useState(false);
  const [dialog, setDialog] = useState(false);
  const [late, setLate] = useState(false);
  const [busy, setBusy] = useState(false);
  window.setLate = setLate;
  window.setBusy = setBusy;
  return <nav aria-label="Workspace navigation" className="fixture-shell">
    <AppSwitcher current="reader" />
    <CollectionSwitcher app={app} mdbase={mdbase} rowDetail={rowDetail} allowDelete />
    <button className="mdbase-button" data-menu-trigger {...menu.triggerProps}>Open menu</button>
    <Menu open={menu.open} triggerRef={menu.trigger} id={menu.id} label="Example menu" onClose={menu.close}>
      <button className="mdbase-menu-item" role="menuitem" aria-disabled="true" tabIndex={-1}>Unavailable</button>
      <button className="mdbase-menu-item" role="menuitem" tabIndex={-1}>First action</button>
      <button className="mdbase-menu-item" role="menuitemradio" aria-checked="true" tabIndex={-1}>Selected action</button>
      <button className="mdbase-menu-item" role="menuitem" tabIndex={-1}>Last action</button>
    </Menu>
    <button className="mdbase-button" data-popover-trigger ref={anchor} onClick={() => setPopover(!popover)}
      aria-haspopup="dialog" aria-expanded={popover}>Open popover</button>
    {popover && <AnchoredPopover anchor={anchor} label="Example popover" onClose={() => setPopover(false)}>
      <label>Field <input className="mdbase-field" data-autofocus /></label>
      <button className="mdbase-button" type="button" data-close-popover onClick={() => {
        anchor.current?.focus();
        setPopover(false);
      }}>Done</button>
    </AnchoredPopover>}
    <button className="mdbase-button" data-dialog-trigger ref={dialogTrigger} onClick={() => setDialog(true)}>Open dialog</button>
    <Dialog open={dialog} onClose={() => setDialog(false)} closeDisabled={busy}
      title="Example dialog" initialFocusRef={region} returnFocusRef={{ current: dialogTrigger.current }}>
      <div ref={region}>
        <button type="button" hidden>Hidden control</button>
        <input type="hidden" />
        <span inert><button type="button">Inert control</button></span>
        <a href="#details" hidden={!late}>Details</a>
        <button type="button" className="mdbase-button" disabled={!late}>Next step</button>
      </div>
    </Dialog>
    <ConfirmAction className="mdbase-button is-tertiary fixture-confirm" label="Remove collection" question="Remove this collection?" confirmLabel="Remove"
      consequence="The collection will be removed from this list." onConfirm={pending} />
  </nav>;
}

function Fixture() {
  return <>
    {state !== "setup" && <Shell />}
    <CollectionGate app={app} mdbase={mdbase} autoStart={false} rowDetail={rowDetail} allowDelete>
      {() => <main><h1>Workspace</h1></main>}
    </CollectionGate>
  </>;
}

const root = document.getElementById("root");
const layout = () => root.offsetHeight;
const results = {};
window.results = results;
if (state === "setup") {
  const observer = new MutationObserver(() => {
    if (!root.querySelector(".mdbase-collections-setup-target")) return;
    layout();
    results.startup = performance.now() - window.startup;
    observer.disconnect();
  });
  observer.observe(root, { childList: true, subtree: true });
}
const start = performance.now();
flushSync(() => createRoot(root).render(<Fixture />));
layout();
results.mount = performance.now() - start;
if (state !== "setup") results.startup = performance.now() - window.startup;

window.measureOverlay = (trigger, surface) => {
  const button = document.querySelector(trigger);
  button.focus({ preventScroll: true });
  const startOpen = performance.now();
  flushSync(() => button.click());
  const overlay = document.querySelector(surface);
  if (!overlay) throw Error(`Missing overlay ${surface}`);
  void overlay.offsetHeight;
  const open = performance.now() - startOpen;
  const closeButton = overlay.querySelector(".mdbase-dialog-header button");
  const startClose = performance.now();
  flushSync(() => {
    if (closeButton) closeButton.click();
    else document.activeElement.dispatchEvent(new KeyboardEvent("keydown", {
      key: "Escape", bubbles: true, cancelable: true,
    }));
  });
  layout();
  if (overlay.matches(":modal, :popover-open")) throw Error(`Still open: ${trigger}`);
  return { open, close: performance.now() - startClose };
};
