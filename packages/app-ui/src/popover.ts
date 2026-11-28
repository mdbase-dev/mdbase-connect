import { useEffect, useEffectEvent, useLayoutEffect, type KeyboardEvent, type RefObject } from "react";

interface Box {
  readonly top: number;
  readonly bottom: number;
  readonly left: number;
  readonly width: number;
}

interface Size {
  readonly width: number;
  readonly height: number;
}

/**
 * Where a popover opens beside its trigger: below when it fits, otherwise on whichever side
 * has more room, lined up with the trigger's start (or end) edge and kept inside the viewport.
 */
export function anchoredPlacement(
  trigger: Box,
  popover: Size,
  viewport: Size,
  { gap = 4, margin = 8, align = "start" }: { gap?: number; margin?: number; align?: "start" | "end" } = {}
): { readonly top: number; readonly left: number; readonly maxHeight: number } {
  const below = viewport.height - trigger.bottom - gap - margin;
  const above = trigger.top - gap - margin;
  const opensUp = popover.height > below && above > below;
  const room = Math.max(120, opensUp ? above : below);
  const height = Math.min(popover.height, room);
  const width = Math.max(popover.width, trigger.width);
  const start = align === "end" ? trigger.left + trigger.width - width : trigger.left;
  return {
    top: opensUp ? trigger.top - gap - height : trigger.bottom + gap,
    left: Math.max(margin, Math.min(start, viewport.width - width - margin)),
    maxHeight: room
  };
}

function place(
  trigger: HTMLElement,
  popover: HTMLElement,
  options: { gap?: number; align?: "start" | "end"; matchWidth: boolean }
): void {
  const box = trigger.getBoundingClientRect();
  if (options.matchWidth) popover.style.minWidth = `${box.width}px`;
  popover.style.maxHeight = "";
  const placement = anchoredPlacement(
    box,
    { width: popover.offsetWidth, height: popover.scrollHeight },
    { width: window.innerWidth, height: window.innerHeight },
    options
  );
  popover.style.top = `${placement.top}px`;
  popover.style.left = `${placement.left}px`;
  popover.style.maxHeight = `${placement.maxHeight}px`;
  // The popover grows from the corner it shares with its trigger (.mdbase-overlay).
  const vertical = placement.top < box.top ? "bottom" : "top";
  popover.style.setProperty("--overlay-origin", `${vertical} ${options.align === "end" ? "right" : "left"}`);
}

/**
 * Where a submenu opens: level with its row, after the parent menu's right edge when it fits,
 * else before its left edge. With room on neither side (a phone) it overlaps the parent just
 * below its row. It stays inside the viewport either way.
 */
export function submenuPlacement(
  row: Box,
  parent: Pick<Box, "left" | "width">,
  popover: Size,
  viewport: Size,
  { gap = 4, margin = 8, inset = 5 }: { gap?: number; margin?: number; inset?: number } = {}
): { readonly top: number; readonly left: number; readonly side: "after" | "before" | "below" } {
  const after = parent.left + parent.width + gap;
  const before = parent.left - gap - popover.width;
  const side = after + popover.width <= viewport.width - margin ? "after" : before >= margin ? "before" : "below";
  const left = side === "after" ? after : side === "before" ? before : row.left;
  const top = side === "below" ? row.bottom + gap : row.top - inset;
  return {
    side,
    left: Math.max(margin, Math.min(left, viewport.width - popover.width - margin)),
    top: Math.max(margin, Math.min(top, viewport.height - popover.height - margin))
  };
}

/** Shows `submenu` in the top layer beside `row`, the parent menu's item that opened it. */
export function placeSubmenu(row: HTMLElement, submenu: HTMLElement): void {
  showInTopLayer(submenu);
  const parent = row.closest<HTMLElement>('[role="menu"]') ?? row;
  const placement = submenuPlacement(
    row.getBoundingClientRect(),
    parent.getBoundingClientRect(),
    { width: submenu.offsetWidth, height: submenu.offsetHeight },
    { width: window.innerWidth, height: window.innerHeight }
  );
  submenu.style.top = `${placement.top}px`;
  submenu.style.left = `${placement.left}px`;
  submenu.style.setProperty("--overlay-origin", placement.side === "before" ? "top right" : "top left");
}

/**
 * The topmost open modal `<dialog>`, if one is showing. A modal dialog makes everything outside
 * its subtree inert—even a top-layer popover—so a popover opened while one is open mounts inside it.
 */
export function activeModalDialog(): HTMLDialogElement | null {
  if (typeof document === "undefined") return null;
  try {
    const modal = document.querySelectorAll<HTMLDialogElement>("dialog:modal");
    if (modal.length) return modal[modal.length - 1]!;
  } catch {
    // Fall through when :modal is unsupported.
  }
  const open = document.querySelectorAll<HTMLDialogElement>('dialog[open][aria-modal="true"]');
  return open.length ? open[open.length - 1]! : null;
}

// Browsers without the Popover API (and jsdom) keep the element in place instead.
function showInTopLayer(element: HTMLElement): void {
  if (typeof element.showPopover === "function") element.showPopover();
}

function onScreen(element: HTMLElement): boolean {
  const box = element.getBoundingClientRect();
  return box.width > 0 && box.bottom > 0 && box.top < window.innerHeight
    && box.right > 0 && box.left < window.innerWidth;
}

/**
 * Shows a select's list in the top layer beside its trigger, focuses it, and dismisses it when
 * the pointer lands elsewhere or the page scrolls or resizes underneath it. A list driven from
 * a text field (`focusList: false`) leaves the focus where the typing is, and is placed again
 * whenever `contentKey` changes, since its rows follow the text.
 */
export function useSelectPopover(
  open: boolean,
  triggerRef: RefObject<HTMLElement | null>,
  listRef: RefObject<HTMLElement | null>,
  onDismiss: () => void,
  { focusList = true, contentKey }: { readonly focusList?: boolean; readonly contentKey?: string } = {}
): void {
  const dismiss = useEffectEvent(onDismiss);
  useLayoutEffect(() => {
    const list = listRef.current;
    const trigger = triggerRef.current;
    if (!open || !list || !trigger) return undefined;
    showInTopLayer(list);
    place(trigger, list, { matchWidth: true });
    if (focusList) list.focus({ preventScroll: true });
  }, [open, triggerRef, listRef, focusList, contentKey]);
  useEffect(() => {
    const list = listRef.current;
    const trigger = triggerRef.current;
    if (!open || !list || !trigger) return undefined;
    const outside = (event: Event): void => {
      const target = event.target as Node | null;
      if (target && !list.contains(target) && !trigger.contains(target)) dismiss();
    };
    // Content under the list can move (a panel scrolls, a list re-renders): the list follows
    // its trigger, and closes only once the trigger has left the screen.
    const follow = (event: Event): void => {
      if (list.contains(event.target as Node | null)) return;
      if (onScreen(trigger)) place(trigger, list, { matchWidth: true });
      else dismiss();
    };
    const onResize = (): void => dismiss();
    document.addEventListener("pointerdown", outside, true);
    document.addEventListener("scroll", follow, true);
    window.addEventListener("resize", onResize);
    return () => {
      document.removeEventListener("pointerdown", outside, true);
      document.removeEventListener("scroll", follow, true);
      window.removeEventListener("resize", onResize);
    };
  }, [open, triggerRef, listRef]);
}

export interface MenuPopoverOptions {
  readonly point?: { readonly left: number; readonly top: number } | undefined;
  readonly open?: boolean;
  /** Preferred width; narrow viewports shrink it. Omit it to leave the width to CSS. */
  readonly width?: number | undefined;
  /** Which edge of the trigger the menu lines up with. */
  readonly align?: "start" | "end" | undefined;
  /** Element focused when the menu opens; the menu itself when nothing matches. */
  readonly focus?: string | undefined;
  /** While true, outside presses, Escape and Tab leave the menu open (an action is running). */
  readonly busy?: boolean | undefined;
}

const MENU_ITEM = '[role^="menuitem"]:not(:disabled):not([aria-disabled="true"])';

/**
 * Keeps a mounted menu in the top layer beside its trigger. It closes on an outside press,
 * Escape, Tab or a resize. Tab continues from the trigger in the page's tab order.
 */
export function useMenuPopover(
  menuRef: RefObject<HTMLElement | null>,
  triggerRef: RefObject<HTMLElement | null>,
  onClose: (refocus: boolean) => void,
  { open = true, width, align = "start", focus, busy = false, point }: MenuPopoverOptions
): void {
  const close = useEffectEvent(onClose);
  const locked = useEffectEvent(() => busy);
  useLayoutEffect(() => {
    const menu = menuRef.current;
    const trigger = triggerRef.current;
    if (!menu || !trigger || !open) return undefined;
    showInTopLayer(menu);
    if (width !== undefined) menu.style.width = `${Math.min(width, window.innerWidth - 16)}px`;
    if (point) {
      const bounds = menu.getBoundingClientRect();
      menu.style.left = `${Math.max(8, Math.min(point.left, window.innerWidth - bounds.width - 8))}px`;
      menu.style.top = `${Math.max(8, Math.min(point.top, window.innerHeight - bounds.height - 8))}px`;
      menu.style.setProperty("--overlay-origin", "top left");
    } else place(trigger, menu, { gap: 6, align, matchWidth: false });
    const target = focus === undefined
      ? menu.querySelector<HTMLElement>(`${MENU_ITEM}[aria-checked="true"]`) ?? menu.querySelector<HTMLElement>(MENU_ITEM)
      : menu.querySelector<HTMLElement>(focus);
    (target ?? menu).focus({ preventScroll: true });
  }, [menuRef, triggerRef, width, align, focus, open, point]);
  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent): void => {
      const target = event.target as Node | null;
      if (target && !locked() && !menuRef.current?.contains(target) && !triggerRef.current?.contains(target)) {
        close(false);
      }
    };
    const onKeyDown = (event: globalThis.KeyboardEvent): void => {
      if ((event.key === "Escape" || event.key === "Tab") && !locked() && menuRef.current?.contains(event.target as Node)) {
        if (event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
        }
        close(true);
      }
    };
    const onResize = (): void => close(false);
    const onScroll = (event: Event): void => { if (point && !menuRef.current?.contains(event.target as Node)) close(false); };
    document.addEventListener("pointerdown", onPointerDown, true);
    document.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("resize", onResize);
    document.addEventListener("scroll", onScroll, true);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      document.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("resize", onResize);
      document.removeEventListener("scroll", onScroll, true);
    };
  }, [menuRef, triggerRef, open, point]);
}

/**
 * Arrow keys, Home and End move between a menu's enabled items, not those of a submenu inside
 * it. From a text field inside the menu (a filter), Home and End stay in the field and the
 * arrows enter the list.
 */
export function moveMenuFocus(event: KeyboardEvent, menu: HTMLElement | null): void {
  if (!menu || !["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
  const items = [...menu.querySelectorAll<HTMLElement>(MENU_ITEM)]
    .filter((item) => {
      const owner = item.parentElement?.closest('[role="menu"]');
      return !owner || owner === menu || !menu.contains(owner);
    });
  const inField = document.activeElement instanceof HTMLInputElement && menu.contains(document.activeElement);
  if (inField && (event.key === "Home" || event.key === "End")) return;
  event.preventDefault();
  const current = items.indexOf(document.activeElement as HTMLElement);
  const next = event.key === "Home"
    ? 0
    : event.key === "End"
      ? items.length - 1
      : current === -1
        ? event.key === "ArrowUp" && !inField ? items.length - 1 : 0
        : (current + (event.key === "ArrowDown" ? 1 : -1) + items.length) % items.length;
  items[next]?.focus({ preventScroll: true });
  items[next]?.scrollIntoView?.({ block: "nearest" });
}
