import "fake-indexeddb/auto";
import "@testing-library/jest-dom/vitest";
// Non-React presentation helpers also use the real, synchronously loaded English catalogue.
import "./i18n/runtime";
import { cleanup, configure } from "@testing-library/react";
import { afterEach, beforeEach, vi } from "vitest";

configure({ asyncUtilTimeout: 5_000 });
HTMLElement.prototype.checkVisibility = function () { return !this.closest("[hidden]"); };
HTMLElement.prototype.scrollIntoView ??= vi.fn();
// jsdom has no Web Animations; shared overlays wait for exit animations before unmounting.
HTMLElement.prototype.getAnimations ??= function () { return []; };

// jsdom does not implement native modal dialogs or their top-layer behavior.
if (typeof HTMLDialogElement.prototype.showModal !== "function") {
  HTMLDialogElement.prototype.showModal = function () { this.setAttribute("open", ""); };
  HTMLDialogElement.prototype.close = function () { this.removeAttribute("open"); };
}

// jsdom hides [popover] elements but has no Popover API. Menus and select lists from
// @mdbase-dev/ui open with showPopover, so stand in for it: an open popover is displayed.
if (typeof HTMLElement.prototype.showPopover !== "function") {
  const matches = Element.prototype.matches;
  Element.prototype.matches = function (this: Element, selectors: string) {
    return selectors === ":popover-open" ? this.hasAttribute("data-popover-open") : matches.call(this, selectors);
  } as typeof matches;
  HTMLElement.prototype.showPopover = function (this: HTMLElement) {
    this.setAttribute("data-popover-open", "");
    this.style.setProperty("display", "block");
  };
  HTMLElement.prototype.hidePopover = function (this: HTMLElement) {
    this.removeAttribute("data-popover-open");
    this.style.removeProperty("display");
  };
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});
beforeEach(() => {
  localStorage.clear();
  vi.stubGlobal("matchMedia", vi.fn((media: string) => ({ matches: false, media, onchange: null, addListener: vi.fn(), removeListener: vi.fn(), addEventListener: vi.fn(), removeEventListener: vi.fn(), dispatchEvent: vi.fn() })));
  vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({
    catalog_version: 1,
    id: "mdbase.contracts",
    name: "mdbase contracts",
    description: "Published contract packs for mdbase collections.",
    homepage: "https://mdbase.dev/contracts/",
    publisher: {
      name: "mdbase",
      url: "https://mdbase.dev/"
    },
    contracts: [],
    packs: []
  }), {
    status: 200,
    headers: { "Content-Type": "application/json" }
  })));
});

class ResizeObserverStub implements ResizeObserver {
  disconnect() {}
  observe() {}
  unobserve() {}
}

globalThis.ResizeObserver = ResizeObserverStub;

// jsdom lays nothing out. The panel workspace measures itself to place its panes and to show their
// tab strips, so it alone is given a size.
for (const [name, size] of [["clientWidth", 1200], ["clientHeight", 800]] as const) {
  Object.defineProperty(HTMLElement.prototype, name, {
    configurable: true,
    get(this: HTMLElement) { return this.classList.contains("mp-workspace") ? size : 0; }
  });
}

class IntersectionObserverStub implements IntersectionObserver {
  readonly root = null;
  readonly rootMargin = "0px";
  readonly scrollMargin = "0px";
  readonly thresholds = [0];
  disconnect() {}
  observe() {}
  takeRecords() { return []; }
  unobserve() {}
}
globalThis.IntersectionObserver = IntersectionObserverStub;

const emptyRect = (): DOMRect => ({
  x: 0,
  y: 0,
  width: 0,
  height: 0,
  top: 0,
  right: 0,
  bottom: 0,
  left: 0,
  toJSON: () => ({})
} as DOMRect);

Range.prototype.getClientRects = () => [] as unknown as DOMRectList;
Range.prototype.getBoundingClientRect = emptyRect;
